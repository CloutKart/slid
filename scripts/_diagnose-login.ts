/**
 * TEMPORARY. Diagnoses an "error=Configuration" sign-in failure by running the
 * exact work the login callback does, as the app role, against your real
 * database. Every write happens inside a transaction that is ROLLED BACK, so
 * nothing is changed.
 *
 * Usage: npx tsx scripts/_diagnose-login.ts
 */
import { Client } from "pg";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

let bad = 0;
function check(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "  ✓" : "  ✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) bad++;
}

async function main() {
  console.log("env the auth callback depends on (LOCAL values — Vercel's may differ):");
  for (const k of ["NEXTAUTH_SECRET", "AUTH_SECRET", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "DATABASE_URL"]) {
    const v = process.env[k];
    console.log(`    ${k.padEnd(22)} ${v ? `set (${v.length} chars)` : "MISSING"}`);
  }
  console.log(`    ${"NEXTAUTH_URL".padEnd(22)} ${process.env.NEXTAUTH_URL ?? "unset"}`);
  console.log(`    ${"TEAM_GATING".padEnd(22)} ${process.env.TEAM_GATING ?? "unset"}`);
  console.log(`    ${"ORG_READ_ACROSS".padEnd(22)} ${process.env.ORG_READ_ACROSS ?? "unset"}`);

  const appUrl = process.env.DATABASE_URL;
  if (!appUrl) {
    console.log("\nDATABASE_URL missing — cannot test the DB half.");
    process.exit(1);
  }

  console.log("\nconnecting AS THE APP ROLE (what the running app uses):");
  const c = new Client({ connectionString: appUrl, ssl: { rejectUnauthorized: false } });
  await c.connect();
  const who = await c.query<{ u: string }>(`SELECT current_user AS u`);
  console.log(`    connected as ${who.rows[0].u}`);

  console.log("\nprivileges the login path needs:");
  const priv = async (t: string, p: string) =>
    (await c.query<{ ok: boolean }>(`SELECT has_table_privilege($1, $2) AS ok`, [t, p])).rows[0].ok;
  check("app_user INSERT", await priv("app_user", "INSERT"));
  check("app_user UPDATE", await priv("app_user", "UPDATE"));
  const orgExists =
    (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_tables WHERE tablename='org'`)).rows[0].n === 1;
  check("org table exists", orgExists);
  if (orgExists) {
    check("org INSERT", await priv("org", "INSERT"));
    check("org UPDATE", await priv("org", "UPDATE"));
  }
  const fn = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_proc WHERE proname='app_can_read_peer'`);
  check("app_can_read_peer() exists", fn.rows[0].n === 1);
  if (fn.rows[0].n === 1) {
    const ex = await c.query<{ ok: boolean }>(
      `SELECT has_function_privilege('app_can_read_peer(uuid)', 'EXECUTE') AS ok`,
    );
    check("app_can_read_peer() EXECUTE", ex.rows[0].ok);
  }
  check("app_user.org column exists",
    (await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='app_user' AND column_name='org'`,
    )).rows[0].n === 1);

  console.log("\nreplaying the exact login writes (rolled back — nothing persists):");
  const email = "diagnostic-probe@tryonepatch.com";
  const org = "tryonepatch.com";
  await c.query("BEGIN");
  try {
    await c.query(
      `INSERT INTO org (domain, read_across) VALUES ($1, $2)
       ON CONFLICT (domain) DO UPDATE SET read_across = EXCLUDED.read_across`,
      [org, true],
    );
    check("INSERT INTO org succeeded", true);
    const r = await c.query<{ id: string; role: string }>(
      `INSERT INTO app_user (email, name, role, org)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO UPDATE
         SET name = COALESCE(EXCLUDED.name, app_user.name),
             role = CASE WHEN EXCLUDED.role = 'founder' THEN 'founder' ELSE app_user.role END,
             org  = EXCLUDED.org
       RETURNING id, role`,
      [email, "Probe", "member", org],
    );
    check("INSERT INTO app_user succeeded", r.rowCount === 1, `id=${r.rows[0]?.id}`);
  } catch (e) {
    check("login writes succeeded", false, (e as Error).message);
  } finally {
    await c.query("ROLLBACK");
    console.log("    (rolled back)");
  }

  await c.end();
  console.log(
    bad === 0
      ? "\n✓ the database half of login is fine — the failure is in env/config, check Vercel logs"
      : `\n✗ ${bad} problem(s) above — that is very likely your Configuration error`,
  );
}

main().catch((e) => {
  console.error("\ndiagnose failed to run:", e.message);
  process.exit(1);
});
