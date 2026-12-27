import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const file = parseEnv(readFileSync(new URL("./.env.staging", import.meta.url), "utf8"));
process.env = {
  APP_ENV: "staging",
  DATABASE_URL: file.DATABASE_URL,
  CORS_ORIGIN: "http://127.0.0.1:5173",
  SQUARE_ENV: file.SQUARE_ENV ?? "sandbox",
  JWT_SECRET: file.JWT_SECRET || randomBytes(32).toString("hex"),
};
if (file.STAGING_SQUARE_MODE === "sandbox_cards" && !file.JWT_SECRET?.trim()) {
  throw new Error("Sandbox card storage requires a stable staging signing secret.");
}
if (file.STAGING_SQUARE_MODE && file.APP_ENV === "staging" && file.SQUARE_ENV === "sandbox" &&
    !file.SQUARE_ACCESS_TOKEN && !file.SQUARE_APPLICATION_ID && !file.SQUARE_LOCATION_ID) {
  for (const key of ["STAGING_SQUARE_MODE", "SQUARE_SANDBOX_APPLICATION_ID",
    "SQUARE_SANDBOX_LOCATION_ID", "SQUARE_SANDBOX_ACCESS_TOKEN"]) {
    if (file[key]) process.env[key] = file[key];
  }
}

await import("#utils/staging");
if (!file.JWT_SECRET) console.warn("Using a temporary local signing key for this run.");
await import("./server.js");
