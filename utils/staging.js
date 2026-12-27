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

const env = process.env;
const databaseChecks = {
  pooledStagingHost: database?.hostname === stagingHost,
  databaseProtocol: ["postgres:", "postgresql:"].includes(database?.protocol),
  databasePort: database?.port === "" || database?.port === "5432",
  databaseOptions: Boolean(database && [...database.searchParams.keys()].every(
    key => ["sslmode", "channel_binding"].includes(key),
  )),
};
const vercelChecks = {
  VERCEL_ENV: env.VERCEL_ENV === "production",
  VERCEL_GIT_COMMIT_REF: env.VERCEL_GIT_COMMIT_REF === "staging",
  VERCEL_PROJECT_PRODUCTION_URL: env.VERCEL_PROJECT_PRODUCTION_URL === "marte-backend-staging.vercel.app",
};
const checks = {
  isStaging,
  ...databaseChecks,
  databaseName: database?.pathname === "/neondb",
  APP_ENV: env.APP_ENV === "staging",
  SQUARE_ENV: env.SQUARE_ENV === "sandbox",
  STAGING_SQUARE_MODE: env.STAGING_SQUARE_MODE === "sandbox_cards",
  vercelGate: !env.VERCEL || Object.values(vercelChecks).every(Boolean),
  SQUARE_APPLICATION_ID_absent: !env.SQUARE_APPLICATION_ID,
  SQUARE_LOCATION_ID_absent: !env.SQUARE_LOCATION_ID,
  SQUARE_ACCESS_TOKEN_absent: !env.SQUARE_ACCESS_TOKEN,
  SQUARE_SANDBOX_APPLICATION_ID_format: /^sandbox-sq0idb-[\w-]+$/.test(env.SQUARE_SANDBOX_APPLICATION_ID ?? ""),
  SQUARE_SANDBOX_LOCATION_ID_format: /^[A-Z0-9]+$/.test(env.SQUARE_SANDBOX_LOCATION_ID ?? ""),
  SQUARE_SANDBOX_ACCESS_TOKEN_format: /^\S+$/.test(env.SQUARE_SANDBOX_ACCESS_TOKEN ?? ""),
  JWT_SECRET_configured: Boolean(env.JWT_SECRET?.trim()),
};
export const sandboxCards = Object.values(checks).every(Boolean);

export const productionHost = "ep-tiny-moon-bm1e3r19-pooler.c-18.us-east-1.aws.neon.tech";
const backend = URL.parse(env.BACKEND_URL);
const frontend = URL.parse(env.FRONTEND_URL);
function liveOrigin(url, value) {
  return url?.protocol === "https:" && url.origin === value &&
    ![stagingOrigin, "https://marte-backend-staging.vercel.app"].includes(value);
}

export const productionReady = !isStaging && env.APP_ENV === "production" &&
  env.VERCEL === "1" && env.NODE_ENV === "production" && env.VERCEL_ENV === "production" &&
  env.VERCEL_GIT_COMMIT_REF === "main" &&
  Boolean(env.PRODUCTION_PROJECT_HOST) && env.VERCEL_PROJECT_PRODUCTION_URL === env.PRODUCTION_PROJECT_HOST &&
  liveOrigin(backend, env.BACKEND_URL) && liveOrigin(frontend, env.FRONTEND_URL) &&
  env.FRONTEND_URL !== env.BACKEND_URL && env.CORS_ORIGIN === env.FRONTEND_URL &&
  database?.hostname === productionHost && checks.databaseName && databaseChecks.databaseProtocol &&
  databaseChecks.databasePort && databaseChecks.databaseOptions &&
  !env.PGOPTIONS && env.NODE_TLS_REJECT_UNAUTHORIZED !== "0" &&
  (env.JWT_SECRET?.trim().length ?? 0) >= 32 && !env.STAGING_SQUARE_MODE &&
  !env.SQUARE_SANDBOX_APPLICATION_ID && !env.SQUARE_SANDBOX_LOCATION_ID && !env.SQUARE_SANDBOX_ACCESS_TOKEN;

export const productionCards = productionReady && env.PRODUCTION_CARDS_ENABLED === "true" &&
  env.SQUARE_ENV === "production" && /^sq0idp-[\w-]+$/.test(env.SQUARE_APPLICATION_ID ?? "") &&
  /^[A-Z0-9]+$/.test(env.SQUARE_LOCATION_ID ?? "") && /^\S+$/.test(env.SQUARE_ACCESS_TOKEN ?? "");
export const cardsEnabled = sandboxCards || productionCards;
export const acceptanceTable = isStaging ? "sandbox_card_acceptance" : "card_acceptance";

if (isStaging) {
  const diagnostics = { ...checks, VERCEL_present: Boolean(env.VERCEL), ...vercelChecks, sandboxCards };
  console.info("[staging] Square Sandbox activation", Object.fromEntries(
    Object.entries(diagnostics).map(([name, passed]) => [name, passed ? "PASS" : "FAIL"]),
  ));
  if (!Object.values(databaseChecks).every(Boolean) || env.APP_ENV === "production" ||
      env.PRODUCTION_CARDS_ENABLED === "true") {
    throw new Error("Expected the pooled Neon staging database. Startup cancelled.");
  }
}
