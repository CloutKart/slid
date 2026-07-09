/**
 * Apply schema.sql -> roles.sql -> seed.sql to the database as the OWNER.
 *
 * Usage: npm run db:apply   (reads DATABASE_OWNER_URL + DATABASE_URL from .env.local)
 *
 * - schema/roles/seed run as DATABASE_OWNER_URL (Supabase `postgres`).
 * - The outreach_app role's password is set from DATABASE_URL, so no secret
 *   lives in roles.sql.
 */
import { readFileSync } from "node:fs";
import { Client } from "pg";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* no .env.local — fall back to process.env (e.g. inline vars in CI) */
}

const ownerUrl = process.env.DATABASE_OWNER_URL;
const appUrl = process.env.DATABASE_URL;
if (!ownerUrl) throw new Error("DATABASE_OWNER_URL is not set (owner role, for migrations).");
if (!appUrl) throw new Error("DATABASE_URL is not set (app role connection string).");

function sql(file: string): string {
  return readFileSync(new URL(`../db/${file}`, import.meta.url), "utf8");
}

async function main() {
  const client = new Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    console.log("→ applying schema.sql");
    await client.query(sql("schema.sql"));

    console.log("→ applying roles.sql");
    await client.query(sql("roles.sql"));

    const appPassword = decodeURIComponent(new URL(appUrl!).password);
    if (appPassword) {
      const escaped = appPassword.replace(/'/g, "''");
      await client.query(`ALTER ROLE outreach_app WITH LOGIN PASSWORD '${escaped}'`);
      console.log("→ set outreach_app password from DATABASE_URL");
    } else {
      console.warn("! DATABASE_URL has no password; skipping ALTER ROLE password.");
    }

    console.log("→ applying seed.sql");
    await client.query(sql("seed.sql"));

    console.log("✓ done");
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error("✗ apply-schema failed:", err);
  process.exit(1);
});
