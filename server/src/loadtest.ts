import { WebSocket } from "ws";
import type { WsServerMessage } from "@krikbuzz/shared";

const targetWs = process.env.WS_URL ?? "ws://127.0.0.1:4000/ws?matchId=demo";
const targetApi = process.env.API_URL ?? "http://127.0.0.1:4000";
const adminEmail = process.env.ADMIN_EMAIL;
const adminPassword = process.env.ADMIN_PASSWORD;
const clientsCount = Number(process.env.CLIENTS ?? 50);
const readOnly = process.env.READ_ONLY === "true";
const targetBalls = Number(process.env.BALLS ?? 3);
const forceIpv4 = process.env.FORCE_IPV4 !== "false";
const batchSize = Number(process.env.BATCH_SIZE ?? (readOnly ? 10 : 5));
const batchDelayMs = Number(process.env.BATCH_DELAY_MS ?? (readOnly ? 150 : 400));

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

async function main() {
  let token: string | undefined;

  if (!readOnly) {
    if (!adminEmail || !adminPassword) {
      throw new Error(
        "Set ADMIN_EMAIL and ADMIN_PASSWORD (or set READ_ONLY=true for viewer-only mode)."
      );
    }
    console.log(`Logging in to ${targetApi} ...`);
    const loginRes = await fetch(`${targetApi}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    });
    if (!loginRes.ok) {
      throw new Error(`Admin login failed: ${loginRes.status}`);
    }
    const body = (await loginRes.json()) as { token: string };
    token = body.token;
    console.log("Login ok.");
  } else {
    console.log(
      `Read-only mode: watching ${targetBalls} automatic live balls (no admin login).`
    );
  }

  console.log(
    `Opening ${clientsCount} WebSocket connections to ${targetWs} (family=${forceIpv4 ? 4 : "auto"}, batchSize=${batchSize}) ...`
  );

  let openCount = 0;
  const sockets: WebSocket[] = [];
  const connectTimesMs: number[] = [];
  const connectStart = performance.now();

  async function openOne(index: number): Promise<WebSocket> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const oneStart = performance.now();
      try {
        const ws = await new Promise<WebSocket>((resolve, reject) => {
          const s = new WebSocket(targetWs, {
            handshakeTimeout: 20_000,
            ...(forceIpv4 ? { family: 4 } : {}),
          });
          s.once("open", () => resolve(s));
          s.once("unexpected-response", (_req, res) => {
            s.terminate();
            reject(new Error(`HTTP ${res.statusCode} ${res.statusMessage ?? ""}`));
          });
          s.once("error", (err) => {
            s.terminate();
            reject(err);
          });
        });
        connectTimesMs.push(performance.now() - oneStart);
        openCount += 1;
        if (openCount % Math.max(1, batchSize) === 0 || openCount === clientsCount) {
          console.log(
            `  connected ${openCount}/${clientsCount} (elapsed ${Math.round(
              performance.now() - connectStart
            )} ms)`
          );
        }
        return ws;
      } catch (err) {
        if (attempt === 2) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`WS #${index + 1} failed after 2 attempts: ${msg}`);
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    throw new Error(`WS #${index + 1} failed`);
  }

  for (let start = 0; start < clientsCount; start += batchSize) {
    const count = Math.min(batchSize, clientsCount - start);
    const batch = await Promise.all(
      Array.from({ length: count }, (_, offset) => openOne(start + offset))
    );
    sockets.push(...batch);
    if (start + batchSize < clientsCount && batchDelayMs > 0) {
      await new Promise((r) => setTimeout(r, batchDelayMs));
    }
  }

  const totalConnectMs = performance.now() - connectStart;
  const sortedConnect = [...connectTimesMs].sort((a, b) => a - b);
  console.log(
    `All ${sockets.length}/${clientsCount} connected in ${Math.round(totalConnectMs)} ms ` +
      `(min ${sortedConnect[0].toFixed(0)} ms, p50 ${percentile(sortedConnect, 0.5).toFixed(0)} ms, ` +
      `max ${sortedConnect[sortedConnect.length - 1].toFixed(0)} ms).`
  );

  // Track arrivals per seq across all clients
  const arrivalTimes = new Map<number, number[]>();
  const completedSeqs: number[] = [];

  if (readOnly) {
    const seenAtStart = new Set<number>();
    await new Promise<void>((resolve, reject) => {
      const waitMs = Math.max(25_000, targetBalls * 10_000);
      const timer = setTimeout(() => {
        console.log(
          `Timed out after ${waitMs} ms with ${completedSeqs.length}/${targetBalls} complete balls.`
        );
        reject(
          new Error(
            `Only ${completedSeqs.length}/${targetBalls} balls reached all ${clientsCount} clients.`
          )
        );
      }, waitMs);

      for (const ws of sockets) {
        ws.on("message", (raw) => {
          const msg = JSON.parse(String(raw)) as WsServerMessage;
          if (msg.type !== "ball") return;
          if (!arrivalTimes.has(msg.seq)) {
            arrivalTimes.set(msg.seq, []);
          }
          const arr = arrivalTimes.get(msg.seq)!;
          arr.push(performance.now());

          if (arr.length === clientsCount && !seenAtStart.has(msg.seq)) {
            seenAtStart.add(msg.seq);
            completedSeqs.push(msg.seq);
            const sorted = [...arr].sort((a, b) => a - b);
            const spread = sorted[sorted.length - 1] - sorted[0];
            console.log(
              `  ball seq=${msg.seq}: delivered=${arr.length}/${clientsCount}, spread=${spread.toFixed(1)} ms`
            );
            if (completedSeqs.length >= targetBalls) {
              clearTimeout(timer);
              resolve();
            }
          }
        });
      }
    });

    const spreads = completedSeqs.map((seq) => {
      const arr = [...(arrivalTimes.get(seq) ?? [])].sort((a, b) => a - b);
      return arr[arr.length - 1] - arr[0];
    });
    const maxSpread = Math.max(...spreads);
    console.log(
      `PASS: ${clientsCount}/${clientsCount} clients received all ${completedSeqs.length} live balls (max spread ${maxSpread.toFixed(1)} ms).`
    );
  } else {
    let received = 0;
    let targetSeq = 0;
    let triggerTime = 0;
    let resolveDone!: () => void;

    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      const timer = setTimeout(
        () =>
          reject(
            new Error(`Timeout: only ${received}/${clientsCount} received seq=${targetSeq}`)
          ),
        20_000
      );
      const origResolve = resolveDone;
      resolveDone = () => {
        clearTimeout(timer);
        origResolve();
      };
    });

    function checkDone() {
      if (targetSeq === 0) return;
      const list = arrivalTimes.get(targetSeq) ?? [];
      received = list.length;
      if (received >= clientsCount) {
        resolveDone();
      }
    }

    for (const ws of sockets) {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as WsServerMessage;
        if (msg.type === "ball") {
          const list = arrivalTimes.get(msg.seq) ?? [];
          list.push(performance.now());
          arrivalTimes.set(msg.seq, list);
          checkDone();
        }
      });
    }

    await new Promise((r) => setTimeout(r, 250));
    console.log("Triggering POST /api/matches/demo/simulate ...");
    triggerTime = performance.now();
    const simRes = await fetch(`${targetApi}/api/matches/demo/simulate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!simRes.ok) throw new Error(`Simulate failed: ${simRes.status}`);
    const simBody = (await simRes.json()) as { ball: { seq: number } };
    targetSeq = simBody.ball.seq;
    console.log(
      `Simulated seq=${targetSeq} (HTTP POST took ${(performance.now() - triggerTime).toFixed(0)} ms)`
    );
    checkDone();

    await done;
    const times = (arrivalTimes.get(targetSeq) ?? []).sort((a, b) => a - b);
    const latencies = times.map((t) => t - triggerTime);
    const spread = times[times.length - 1] - times[0];
    console.log(`50-client fan-out for seq=${targetSeq}:`);
    console.log(`  delivered: ${received}/${clientsCount}`);
    console.log(`  p50: ${percentile(latencies, 0.5).toFixed(1)} ms`);
    console.log(`  p95: ${percentile(latencies, 0.95).toFixed(1)} ms`);
    console.log(`  max: ${latencies[latencies.length - 1].toFixed(1)} ms`);
    console.log(`  spread (first→last client): ${spread.toFixed(1)} ms`);
  }

  for (const ws of sockets) ws.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
