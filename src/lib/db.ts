import { Pool, type PoolClient } from "pg";

// Single connection pool for the whole app, connecting as the NON-owner
// `outreach_app` role (see db/roles.sql). Because that role lacks BYPASSRLS,
// every query is subject to the policies in db/schema.sql.
let _pool: Pool | null = null;
export function pool(): Pool {
  if (!_pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is not set");
    _pool = new Pool({ connectionString, max: 10 });
  }
  return _pool;
}

export type Identity = { userId: string; role: "founder" | "member" | "observer" };

/**
 * Run `fn` inside a transaction whose identity GUCs are set from `id`.
 *
 * This is the ONLY sanctioned way to touch user data. The two set_config calls
 * use is_local = true (transaction-local): injection-safe (values are bound
 * params, never string-interpolated) and pool-safe (the identity cannot leak to
 * the next borrower of this pooled connection). A query run without an identity
 * set returns zero rows — that is the intended failure mode, not a bug.
 */
export async function withUser<T>(
  id: Identity,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.user_id', $1, true)", [id.userId]);
    await client.query("SELECT set_config('app.role', $1, true)", [id.role]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Upsert the caller into app_user at login time.
 *
 * app_user is intentionally NOT RLS-scoped (names must resolve for the founder
 * read-across + owner selector), so this runs on the plain pool with no
 * withUser identity. The DB stays the source of truth for `role` after first
 * login: an existing member is never silently downgraded, and we only ever
 * PROMOTE to founder when the email matches FOUNDER_EMAIL.
 */
export async function getOrCreateUser(
  email: string,
  name: string | null,
): Promise<{ id: string; role: "founder" | "member"; org: string; readAcross: boolean }> {
  const founderEmail = (process.env.FOUNDER_EMAIL || "").toLowerCase();
  const normalized = email.toLowerCase();
  const desiredRole = normalized === founderEmail ? "founder" : "member";
  const org = normalized.slice(normalized.lastIndexOf("@") + 1);

  // ORG_READ_ACROSS is the source of truth for which domains see each other, but
  // RLS can't read env vars — so login mirrors the flag into the org table, where
  // app_can_read_peer() enforces it. Domains not listed stay isolated.
  const readAcross = orgReadAcrossDomains().includes(org);
  await pool().query(
    `INSERT INTO org (domain, read_across) VALUES ($1, $2)
     ON CONFLICT (domain) DO UPDATE SET read_across = EXCLUDED.read_across`,
    [org, readAcross],
  );

  const res = await pool().query<{ id: string; role: "founder" | "member" }>(
    `INSERT INTO app_user (email, name, role, org)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (email) DO UPDATE
       SET name = COALESCE(EXCLUDED.name, app_user.name),
           role = CASE WHEN EXCLUDED.role = 'founder' THEN 'founder' ELSE app_user.role END,
           org  = EXCLUDED.org
     RETURNING id, role`,
    [normalized, name, desiredRole, org],
  );
  return { ...res.rows[0], org, readAcross };
}

/** Domains whose members may read each other's boards (comma-separated env). */
export function orgReadAcrossDomains(): string[] {
  return [
    ...new Set(
      (process.env.ORG_READ_ACROSS || "")
        .split(",")
        .map((s) => s.trim().toLowerCase().replace(/^@/, ""))
        .filter(Boolean),
    ),
  ];
}
