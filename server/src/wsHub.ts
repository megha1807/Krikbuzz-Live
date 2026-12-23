import type { IncomingMessage, Server as HttpServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { computeScorecard, type WsServerMessage } from "@krikbuzz/shared";
import type { AppDatabase } from "./db.js";

interface ClientState {
  ws: WebSocket;
  matchId: string;
  replaying: boolean;
  lastSentSeq: number;
  buffer: WsServerMessage[];
  alive: boolean;
}

/**
 * Pluggable Pub/Sub hook so Redis pub/sub (G1) can fan out broadcasts
 * across multiple server instances without changing the WS hub.
 */
export interface PubSubAdapter {
  publish(matchId: string, message: WsServerMessage): void;
  subscribe(handler: (matchId: string, message: WsServerMessage) => void): void;
}

export class LocalPubSubAdapter implements PubSubAdapter {
  private handler?: (matchId: string, message: WsServerMessage) => void;

  publish(matchId: string, message: WsServerMessage): void {
    this.handler?.(matchId, message);
  }

  subscribe(handler: (matchId: string, message: WsServerMessage) => void): void {
    this.handler = handler;
  }
}

export class MatchWsHub {
  private readonly wss: WebSocketServer;
  private readonly rooms = new Map<string, Set<ClientState>>();
  private readonly heartbeatTimer: NodeJS.Timeout;

  constructor(
    httpServer: HttpServer,
    private readonly db: AppDatabase,
    private readonly pubSub: PubSubAdapter = new LocalPubSubAdapter()
  ) {
    this.wss = new WebSocketServer({ server: httpServer, path: "/ws" });
    this.pubSub.subscribe((matchId, message) => this.fanOutLocal(matchId, message));

    this.wss.on("connection", (ws, req) => this.handleConnection(ws, req));

    this.heartbeatTimer = setInterval(() => {
      for (const clients of this.rooms.values()) {
        for (const client of clients) {
          if (!client.alive) {
            client.ws.terminate();
            clients.delete(client);
            continue;
          }
          client.alive = false;
          if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.ping();
          }
        }
      }
    }, 30_000);
    this.heartbeatTimer.unref?.();
  }

  private safeSend(ws: WebSocket, payload: WsServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    const url = new URL(req.url ?? "/ws", "http://localhost");
    const matchId = url.searchParams.get("matchId") ?? "demo";
    const sinceParam = url.searchParams.get("since");
    const hasSince = sinceParam !== null && sinceParam !== "";
    const sinceSeq = hasSince ? Math.max(0, Number.parseInt(sinceParam, 10) || 0) : 0;

    const match = this.db.getMatch(matchId);
    if (!match) {
      this.safeSend(ws, { type: "error", message: `Unknown matchId: ${matchId}` });
      ws.close(1008, "Match not found");
      return;
    }

    // STEP 1: Subscribe FIRST and buffer live events so nothing is lost during replay.
    const client: ClientState = {
      ws,
      matchId,
      replaying: true,
      lastSentSeq: sinceSeq,
      buffer: [],
      alive: true,
    };

    let room = this.rooms.get(matchId);
    if (!room) {
      room = new Set();
      this.rooms.set(matchId, room);
    }
    room.add(client);

    ws.on("pong", () => {
      client.alive = true;
    });

    ws.on("message", (raw) => {
      try {
        const parsed = JSON.parse(String(raw)) as { type?: string };
        if (parsed.type === "ping") {
          this.safeSend(ws, { type: "pong", ts: Date.now() });
        }
      } catch {
        // Ignore malformed client frames
      }
    });

    ws.on("close", () => {
      const r = this.rooms.get(matchId);
      r?.delete(client);
      if (r && r.size === 0) {
        this.rooms.delete(matchId);
      }
    });

    const latestSeq = this.db.getLatestSeq(matchId);
    this.safeSend(ws, {
      type: "connected",
      matchId,
      latestSeq,
      replaying: hasSince && sinceSeq < latestSeq,
    });

    // STEP 2: Replay missed balls in ascending seq order from persistent storage.
    let replayedCount = 0;
    if (hasSince && sinceSeq < latestSeq) {
      const missedBalls = this.db.getBallsSince(matchId, sinceSeq, 1000);
      // Cache game balls by gameNo for fast scorecard snapshots during replay
      const gameBallCache = new Map<number, typeof missedBalls>();

      for (const ball of missedBalls) {
        if (ball.seq <= client.lastSentSeq) continue;

        let gBalls = gameBallCache.get(ball.gameNo);
        if (!gBalls) {
          gBalls = this.db.getGameBalls(matchId, ball.gameNo).filter((b) => b.seq <= ball.seq);
          gameBallCache.set(ball.gameNo, gBalls);
        } else if (gBalls[gBalls.length - 1]?.seq !== ball.seq) {
          gBalls.push(ball);
        }

        const scorecard = computeScorecard(matchId, gBalls, {
          oversPerInnings: match.oversPerInnings,
          defaultBattingTeam: match.teamA,
          defaultBowlingTeam: match.teamB,
          gameNo: ball.gameNo,
        });

        this.safeSend(ws, {
          type: "ball",
          seq: ball.seq,
          ball,
          scorecard,
        });
        client.lastSentSeq = ball.seq;
        replayedCount += 1;
      }
    }

    // STEP 3: Flush buffered live messages, skipping any seq already sent.
    const buffered = client.buffer;
    client.buffer = [];
    client.replaying = false;

    for (const msg of buffered) {
      if (msg.type === "ball") {
        if (msg.seq <= client.lastSentSeq) continue;
        client.lastSentSeq = msg.seq;
      }
      this.safeSend(ws, msg);
    }

    this.safeSend(ws, {
      type: "replay_complete",
      matchId,
      replayedCount,
      latestSeq: Math.max(latestSeq, client.lastSentSeq),
    });
  }

  broadcast(matchId: string, message: WsServerMessage): void {
    this.pubSub.publish(matchId, message);
  }

  private fanOutLocal(matchId: string, message: WsServerMessage): void {
    const room = this.rooms.get(matchId);
    if (!room || room.size === 0) return;

    const encoded = JSON.stringify(message);
    for (const client of room) {
      if (client.ws.readyState !== WebSocket.OPEN) {
        room.delete(client);
        continue;
      }
      if (client.replaying) {
        client.buffer.push(message);
        continue;
      }
      if (message.type === "ball") {
        if (message.seq <= client.lastSentSeq) continue;
        client.lastSentSeq = message.seq;
      }
      client.ws.send(encoded);
    }
  }

  getClientCount(matchId?: string): number {
    if (matchId) return this.rooms.get(matchId)?.size ?? 0;
    let total = 0;
    for (const set of this.rooms.values()) total += set.size;
    return total;
  }

  close(): void {
    clearInterval(this.heartbeatTimer);
    this.wss.close();
  }
}
