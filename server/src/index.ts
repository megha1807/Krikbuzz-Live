import http from "node:http";
import { assertRequiredEnv, env } from "./env.js";
import { AppDatabase } from "./db.js";
import { LocalPubSubAdapter, MatchWsHub, type PubSubAdapter } from "./wsHub.js";
import { RedisPubSubAdapter } from "./redisPubSub.js";
import { BallSimulator } from "./simulator.js";
import { createApp } from "./app.js";

assertRequiredEnv();

const db = new AppDatabase(env.databasePath);
db.seedDefaults(env.adminEmail, env.adminPassword);

const server = http.createServer();
let redisAdapter: RedisPubSubAdapter | undefined;
let pubSub: PubSubAdapter;
if (env.redisUrl) {
  redisAdapter = new RedisPubSubAdapter(env.redisUrl, env.redisChannel);
  pubSub = redisAdapter;
  console.log(`[krikbuzz-server] Redis pub/sub enabled on channel "${env.redisChannel}"`);
} else {
  pubSub = new LocalPubSubAdapter();
}

const wsHub = new MatchWsHub(server, db, pubSub);
const simulator = new BallSimulator(db, wsHub);
const app = createApp({ db, wsHub, simulator });

server.on("request", app);

server.listen(env.port, () => {
  console.log(`[krikbuzz-server] listening on http://localhost:${env.port}`);
  console.log(`[krikbuzz-server] websocket hub at ws://localhost:${env.port}/ws`);
  if (env.simulatorEnabled) {
    simulator.start("demo", env.simulatorIntervalMs);
    console.log(
      `[krikbuzz-server] demo simulator running every ${env.simulatorIntervalMs}ms`
    );
  } else {
    console.log("[krikbuzz-server] simulator disabled on this instance (relay mode)");
  }
});

function shutdown(): void {
  console.log("[krikbuzz-server] shutting down...");
  simulator.stopAll();
  wsHub.close();
  void redisAdapter?.close().finally(() => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
  if (!redisAdapter) {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  }
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
