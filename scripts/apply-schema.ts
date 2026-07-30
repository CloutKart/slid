/**
 * Apply schema.sql -> roles.sql (-> seed.sql) to the database as the OWNER.
 *
 *   npm run db:migrate   schema + roles only — SAFE against a real database
 *   npm run db:apply     the above PLUS the dev seed (fake users + demo boards)
 *
 * The seed is opt-in because seed.sql inserts demo people (Alice, Bob, Carol…)
 * and their pretend pipelines. That is exactly what you want on a scratch
 * database and exactly what you do not want on the one your team uses — and the
 * two only differ by which connection string is in .env.local, which is far too
 * easy to get wrong. Pass --seed (or SEED=true) to opt in.
 *
 * - Everything runs as DATABASE_OWNER_URL (Supabase `postgres`).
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

const withSeed = process.argv.includes("--seed") || process.env.SEED === "true";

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

    if (withSeed) {
      console.log("→ applying seed.sql (demo users + boards)");
      await client.query(sql("seed.sql"));
    } else {
      console.log("→ skipping seed.sql (pass --seed to load demo data)");
    }

    console.log("✓ done");
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error("✗ apply-schema failed:", err);
  process.exit(1);
});
