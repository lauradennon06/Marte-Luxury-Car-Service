import db from "#db/client";
import { createUser } from "#db/queries/users";

try {
  await seed();
} catch {
  console.error("Database seeding failed.");
  process.exitCode = 1;
} finally {
  try {
    await db.end();
  } catch {
    console.error("Database pool shutdown failed.");
    process.exitCode = 1;
  }
}
if (!process.exitCode) console.log("🌱 Database seeded.");

async function seed() {
  if (!process.env.SEED_ADMIN_PASSWORD) {
    console.error("SEED_ADMIN_PASSWORD is required for seeding.");
    process.exitCode = 1;
    return;
  }
  // Create admin user
  await createUser("admin", process.env.SEED_ADMIN_PASSWORD, {
    email: "admin@martecarservice.com",
    phone_number: "+1-555-0100",
    account_type: "individual",
    role: "admin",
    company_name: null,
  });

}
