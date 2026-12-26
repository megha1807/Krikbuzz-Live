import { Redis } from "ioredis";
import type { WsServerMessage } from "@krikbuzz/shared";
import type { PubSubAdapter } from "./wsHub.js";

interface RedisEnvelope {
  matchId: string;
  message: WsServerMessage;
}

/**
 * Redis pub/sub adapter for scaling MatchWsHub across multiple server instances (G1).
 * Only instantiated when REDIS_URL is configured; without it, LocalPubSubAdapter is used.
 */
export class RedisPubSubAdapter implements PubSubAdapter {
  private readonly pub: Redis;
  private readonly sub: Redis;
  private readonly channel: string;
  private handler?: (matchId: string, message: WsServerMessage) => void;

  constructor(redisUrl: string, channel = "krikbuzz:events") {
    this.channel = channel;
    this.pub = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    this.sub = new Redis(redisUrl, { maxRetriesPerRequest: 3 });

    this.pub.on("error", (err: Error) => {
      console.error("[redis:pub] error:", err.message);
    });
    this.sub.on("error", (err: Error) => {
      console.error("[redis:sub] error:", err.message);
    });

    this.sub.subscribe(this.channel).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[redis:sub] failed to subscribe to ${this.channel}:`, msg);
    });

    this.sub.on("message", (ch: string, raw: string) => {
      if (ch !== this.channel) return;
      try {
        const parsed = JSON.parse(raw) as RedisEnvelope;
        if (parsed && typeof parsed.matchId === "string" && parsed.message) {
          this.handler?.(parsed.matchId, parsed.message);
        }
      } catch {
        console.warn("[redis:sub] ignored malformed pub/sub message");
      }
    });
  }

  publish(matchId: string, message: WsServerMessage): void {
    const payload = JSON.stringify({ matchId, message } satisfies RedisEnvelope);
    this.pub.publish(this.channel, payload).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[redis:pub] publish failed:", msg);
    });
  }

  subscribe(handler: (matchId: string, message: WsServerMessage) => void): void {
    this.handler = handler;
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.pub.quit(), this.sub.quit()]);
  }
}
