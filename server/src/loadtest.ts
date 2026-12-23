import { WebSocket } from "ws";
import type { WsServerMessage } from "@krikbuzz/shared";

const targetWs = process.env.WS_URL ?? "ws://127.0.0.1:4000/ws?matchId=demo";
const targetApi = process.env.API_URL ?? "http://127.0.0.1:4000";
const adminEmail = process.env.ADMIN_EMAIL;
const adminPassword = process.env.ADMIN_PASSWORD;
const clientsCount = Number(process.env.CLIENTS ?? 50);

async function main() {
  if (!adminEmail || !adminPassword) {
    throw new Error("Set ADMIN_EMAIL and ADMIN_PASSWORD environment variables before running the load test.");
  }
  const loginRes = await fetch(`${targetApi}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: adminEmail, password: adminPassword }),
  });
  if (!loginRes.ok) {
    throw new Error(`Admin login failed: ${loginRes.status}`);
  }
  const { token } = (await loginRes.json()) as { token: string };

  const sockets: WebSocket[] = [];
  const connected = await Promise.all(
    Array.from({ length: clientsCount }, () => {
      return new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(targetWs);
        ws.once("open", () => resolve(ws));
        ws.once("error", reject);
      });
    })
  );
  sockets.push(...connected);

  // Trigger a fresh ball and measure fan-out latency to all 50 clients
  let received = 0;
  let targetSeq = 0;
  const arrivalTimes = new Map<number, number[]>();
  let triggerTime = 0;
  let resolveDone!: () => void;

  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    const timer = setTimeout(
      () => reject(new Error(`Timeout: only ${received}/${clientsCount} received seq=${targetSeq}`)),
      5000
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

  // Small settle delay so all sockets finish initial handshake
  await new Promise((r) => setTimeout(r, 150));

  triggerTime = performance.now();
  const simRes = await fetch(`${targetApi}/api/matches/demo/simulate`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!simRes.ok) throw new Error(`Simulate failed: ${simRes.status}`);
  const simBody = (await simRes.json()) as { ball: { seq: number } };
  targetSeq = simBody.ball.seq;
  checkDone();

  await done;
  const latencies = (arrivalTimes.get(targetSeq) ?? [])
    .map((t) => t - triggerTime)
    .sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)];
  const p95 = latencies[Math.floor(latencies.length * 0.95)];
  const max = latencies[latencies.length - 1];

  console.log(`50-client fan-out for seq=${targetSeq}:`);
  console.log(`  delivered: ${received}/${clientsCount}`);
  console.log(`  p50: ${p50.toFixed(1)} ms`);
  console.log(`  p95: ${p95.toFixed(1)} ms`);
  console.log(`  max: ${max.toFixed(1)} ms`);

  for (const ws of sockets) ws.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
