import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const file = parseEnv(readFileSync(new URL("./.env.staging", import.meta.url), "utf8"));
process.env = {
  APP_ENV: "staging",
  DATABASE_URL: file.DATABASE_URL,
  CORS_ORIGIN: "http://127.0.0.1:5173",
  SQUARE_ENV: "sandbox",
  JWT_SECRET: file.JWT_SECRET || randomBytes(32).toString("hex"),
};

await import("#utils/staging");
if (!file.JWT_SECRET) console.warn("Using a temporary local signing key for this run.");
await import("./server.js");
