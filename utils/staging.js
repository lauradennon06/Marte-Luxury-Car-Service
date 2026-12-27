export const stagingHost =
  "ep-sparkling-darkness-bm2x8qhb-pooler.c-18.us-east-1.aws.neon.tech";
export const stagingOrigin = "https://marte-luxury-frontend-staging.vercel.app";

const database = URL.parse(process.env.DATABASE_URL);
export const isStaging =
  process.env.STAGING_SQUARE_MODE === "sandbox_cards" ||
  process.env.APP_ENV === "staging" ||
  process.env.VERCEL_GIT_COMMIT_REF === "staging" ||
  process.env.VERCEL_PROJECT_PRODUCTION_URL === "marte-backend-staging.vercel.app" ||
  database?.hostname === stagingHost ||
  database?.hostname === stagingHost.replace("-pooler.", ".");

if (isStaging && (
  database?.hostname !== stagingHost ||
  !["postgres:", "postgresql:"].includes(database.protocol) ||
  (database.port && database.port !== "5432") ||
  [...database.searchParams.keys()].some(key => !["sslmode", "channel_binding"].includes(key))
)) {
  throw new Error("Expected the pooled Neon staging database. Startup cancelled.");
}

const env = process.env;
export const sandboxCards = isStaging && database.pathname === "/neondb" &&
  env.APP_ENV === "staging" && env.SQUARE_ENV === "sandbox" &&
  env.STAGING_SQUARE_MODE === "sandbox_cards" &&
  (!env.VERCEL || (env.VERCEL_ENV === "production" &&
    env.VERCEL_GIT_COMMIT_REF === "staging" &&
    env.VERCEL_PROJECT_PRODUCTION_URL === "marte-backend-staging.vercel.app")) &&
  !env.SQUARE_APPLICATION_ID && !env.SQUARE_LOCATION_ID && !env.SQUARE_ACCESS_TOKEN &&
  /^sandbox-sq0idb-[\w-]+$/.test(env.SQUARE_SANDBOX_APPLICATION_ID ?? "") &&
  /^[A-Z0-9]+$/.test(env.SQUARE_SANDBOX_LOCATION_ID ?? "") &&
  /^\S+$/.test(env.SQUARE_SANDBOX_ACCESS_TOKEN ?? "") &&
  Boolean(env.JWT_SECRET?.trim());
