/**
 * Prove the RLS isolation model end-to-end, connecting as the app role
 * (DATABASE_URL, NON-owner, no BYPASSRLS). This is the brief §14 acceptance test.
 *
 * Usage: npm run db:rls-test   (run AFTER npm run db:apply)
 *
 * Asserts:
 *  - a member sees only their own contacts/journal, and no email_account but theirs
 *  - a founder reads every member's board, but NO email_account but their own
 *  - writes are own-only (a member can't move another's card; nor can a founder)
 *  - with no identity set, every table returns zero rows
 */
import { Client, type QueryResultRow } from "pg";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* no .env.local — fall back to process.env (e.g. inline vars in CI) */
}

const appUrl = process.env.DATABASE_URL;
if (!appUrl) throw new Error("DATABASE_URL is not set.");

const FOUNDER = "00000000-0000-0000-0000-000000000001";
const ALICE = "00000000-0000-0000-0000-00000000000a";
const BOB = "00000000-0000-0000-0000-00000000000b";

let failures = 0;
function check(label: string, ok: boolean) {
  console.log(`${ok ? "  ✓" : "  ✗"} ${label}`);
  if (!ok) failures++;
}

async function asUser<T>(
  client: Client,
  userId: string | null,
  role: string | null,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    if (userId !== null) await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    if (role !== null) await client.query("SELECT set_config('app.role', $1, true)", [role]);
    return await fn();
  } finally {
    await client.query("COMMIT");
  }
}

async function rows<T extends QueryResultRow>(
  client: Client,
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const r = await client.query<T>(text, params);
  return r.rows;
}

async function main() {
  const client = new Client({ connectionString: appUrl });
  await client.connect();
  try {
    console.log("member isolation (Alice):");
    await asUser(client, ALICE, "member", async () => {
      const mine = await rows<{ owner_id: string }>(client, "SELECT owner_id FROM contact");
      check("sees own contacts", mine.length > 0 && mine.every((r) => r.owner_id === ALICE));
      const bob = await rows(client, "SELECT id FROM contact WHERE owner_id = $1", [BOB]);
      check("cannot see Bob's contacts", bob.length === 0);
      const mail = await rows<{ owner_id: string }>(client, "SELECT owner_id FROM email_account");
      check("sees only own email_account", mail.every((r) => r.owner_id === ALICE));
      const bobMail = await rows(client, "SELECT id FROM email_account WHERE owner_id = $1", [BOB]);
      check("cannot see Bob's email_account", bobMail.length === 0);
    });

    console.log("member write isolation (Alice → Bob):");
    await asUser(client, ALICE, "member", async () => {
      const r = await client.query("UPDATE contact SET stage = 'won' WHERE owner_id = $1", [BOB]);
      check("cannot update Bob's cards", r.rowCount === 0);
    });

    console.log("founder read-across (Priya):");
    await asUser(client, FOUNDER, "founder", async () => {
      const all = await rows<{ owner_id: string }>(client, "SELECT owner_id FROM contact");
      check("sees Alice's board", all.some((r) => r.owner_id === ALICE));
      check("sees Bob's board", all.some((r) => r.owner_id === BOB));
      const mail = await rows(client, "SELECT id FROM email_account WHERE owner_id IN ($1, $2)", [ALICE, BOB]);
      check("CANNOT see members' email_account (no founder override)", mail.length === 0);
    });

    console.log("founder write isolation (Priya → Bob):");
    await asUser(client, FOUNDER, "founder", async () => {
      const r = await client.query("UPDATE contact SET stage = 'won' WHERE owner_id = $1", [BOB]);
      check("cannot update Bob's cards", r.rowCount === 0);
    });

    console.log("AI tables (task, contact_ai):");
    await asUser(client, ALICE, "member", async () => {
      const t = await rows(client, "SELECT id FROM task");
      const a = await rows(client, "SELECT contact_id FROM contact_ai");
      check("Alice sees her seeded task + contact_ai", t.length > 0 && a.length > 0);
    });
    await asUser(client, BOB, "member", async () => {
      const t = await rows(client, "SELECT id FROM task WHERE owner_id = $1", [ALICE]);
      const a = await rows(client, "SELECT contact_id FROM contact_ai WHERE owner_id = $1", [ALICE]);
      check("Bob cannot see Alice's task / contact_ai", t.length === 0 && a.length === 0);
    });
    await asUser(client, FOUNDER, "founder", async () => {
      const t = await rows(client, "SELECT id FROM task WHERE owner_id = $1", [ALICE]);
      const a = await rows(client, "SELECT contact_id FROM contact_ai WHERE owner_id = $1", [ALICE]);
      check("founder reads members' task / contact_ai (pipeline read-across)", t.length > 0 && a.length > 0);
    });

    console.log("no identity set:");
    await asUser(client, null, null, async () => {
      const c = await rows(client, "SELECT id FROM contact");
      const m = await rows(client, "SELECT id FROM email_account");
      const t = await rows(client, "SELECT id FROM task");
      const a = await rows(client, "SELECT contact_id FROM contact_ai");
      check("contact returns zero rows", c.length === 0);
      check("email_account returns zero rows", m.length === 0);
      check("task + contact_ai return zero rows", t.length === 0 && a.length === 0);
    });
  } finally {
    await client.end();
  }

  console.log(failures === 0 ? "\n✓ all RLS checks passed" : `\n✗ ${failures} RLS check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("✗ rls-test failed to run:", err);
  process.exit(1);
});
