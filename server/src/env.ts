import dotenv from "dotenv";
import path from "node:path";

dotenv.config({ path: path.resolve(process.cwd(), ".env") });
dotenv.config({ path: path.resolve(process.cwd(), "..", ".env") });

export const env = {
  port: Number(process.env.PORT ?? 4000),
  jwtSecret: process.env.JWT_SECRET ?? "",
  corsOrigin: process.env.CORS_ORIGIN ?? "*",
  databasePath: process.env.DATABASE_PATH ?? "./data/krikbuzz.db",
  adminEmail: process.env.ADMIN_EMAIL ?? "",
  adminPassword: process.env.ADMIN_PASSWORD ?? "",
  simulatorIntervalMs: Number(process.env.SIMULATOR_INTERVAL_MS ?? 3000),
  simulatorEnabled: (process.env.SIMULATOR_ENABLED ?? "true") !== "false",
  geminiApiKey: process.env.GEMINI_API_KEY ?? "",
  geminiModel: process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite",
  redisUrl: process.env.REDIS_URL ?? "",
  redisChannel: process.env.REDIS_CHANNEL ?? "krikbuzz:events",
};

export function assertRequiredEnv(): void {
  if (!env.jwtSecret || env.jwtSecret.length < 16) {
    throw new Error(
      "Missing or weak JWT_SECRET environment variable (minimum 16 characters required)."
    );
  }
}
