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
 *  - push_subscription + attachment are own-only for everyone, founder included,
 *    and are actually WRITEABLE by their owner (i.e. roles.sql granted them)
 *  - org read-across: members of a read_across org read each other's pipelines
 *    but never another org's, never a peer's mailbox, and never gain writes;
 *    revoking the flag takes effect immediately
 *  - observer mode: a PIN-gated identity that owns nothing reads its own org's
 *    boards, reads nothing of another org, cannot write ANY table, never sees a
 *    mailbox, and cannot be impersonated by claiming the role in a GUC
 *  - the AI log inherits the pipeline's boundary exactly, and nobody can forge
 *    an entry onto someone else's board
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
// tryonepatch.com — a second org, with read_across enabled.
const CAROL = "00000000-0000-0000-0000-00000000000c";
const DEV = "00000000-0000-0000-0000-00000000000d";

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

    // push_subscription + attachment are own-only with NO founder override, the
    // same posture as email_account. Writing (not just reading) is the point of
    // these cases: a missing table-level GRANT in roles.sql is invisible to a
    // SELECT that RLS would empty anyway, but an INSERT fails loudly.
    console.log("own-only tables (push_subscription, attachment):");
    const alicesCard = (
      await asUser(client, ALICE, "member", () =>
        rows<{ id: string }>(client, "SELECT id FROM contact WHERE owner_id = $1 LIMIT 1", [ALICE]),
      )
    )[0]?.id;
    check("Alice has a seeded contact to attach to", !!alicesCard);

    await asUser(client, ALICE, "member", async () => {
      const p = await client.query(
        `INSERT INTO push_subscription (owner_id, endpoint, p256dh, auth)
         VALUES ($1, 'https://example.test/rls-test', 'p', 'a')
         ON CONFLICT (endpoint) DO UPDATE SET p256dh = 'p' RETURNING id`,
        [ALICE],
      );
      check("Alice can write her own push_subscription (grant present)", p.rowCount === 1);
      const a = await client.query(
        `INSERT INTO attachment (owner_id, contact_id, filename, storage_path)
         VALUES ($1, $2, 'rls-test.txt', $3) RETURNING id`,
        [ALICE, alicesCard, `${ALICE}/rls-test/rls-test.txt`],
      );
      check("Alice can write her own attachment (grant present)", a.rowCount === 1);
    });

    await asUser(client, BOB, "member", async () => {
      const p = await rows(client, "SELECT id FROM push_subscription WHERE owner_id = $1", [ALICE]);
      const a = await rows(client, "SELECT id FROM attachment WHERE owner_id = $1", [ALICE]);
      check("Bob cannot see Alice's push_subscription / attachment", p.length === 0 && a.length === 0);
    });

    await asUser(client, FOUNDER, "founder", async () => {
      const p = await rows(client, "SELECT id FROM push_subscription WHERE owner_id = $1", [ALICE]);
      const a = await rows(client, "SELECT id FROM attachment WHERE owner_id = $1", [ALICE]);
      check("founder CANNOT see members' push_subscription / attachment", p.length === 0 && a.length === 0);
    });

    // Idempotent: leave nothing behind so repeated runs stay clean.
    await asUser(client, ALICE, "member", async () => {
      await client.query("DELETE FROM push_subscription WHERE endpoint = 'https://example.test/rls-test'");
      await client.query("DELETE FROM attachment WHERE filename = 'rls-test.txt'");
    });

    // Org read-across: tryonepatch.com members see each other's pipelines; the
    // two companies must be mutually invisible; and it stays READ-only.
    console.log("org read-across (tryonepatch.com, read_across = true):");
    await asUser(client, DEV, "member", async () => {
      const peer = await rows(client, "SELECT id FROM contact WHERE owner_id = $1", [CAROL]);
      check("Dev reads Carol's board (same org)", peer.length > 0);
      const j = await rows(client, "SELECT id FROM journal_event WHERE owner_id = $1", [CAROL]);
      check("Dev reads Carol's journal", j.length > 0);
      const cross = await rows(client, "SELECT id FROM contact WHERE owner_id = $1", [ALICE]);
      check("Dev CANNOT read cloutkart's boards", cross.length === 0);
      const mail = await rows(client, "SELECT id FROM email_account WHERE owner_id = $1", [CAROL]);
      check("Dev CANNOT read a peer's email_account", mail.length === 0);
      const w = await client.query("UPDATE contact SET stage = 'won' WHERE owner_id = $1", [CAROL]);
      check("Dev CANNOT write a peer's card (read-across is read-only)", w.rowCount === 0);
    });

    console.log("org isolation, the other direction:");
    await asUser(client, ALICE, "member", async () => {
      const cross = await rows(client, "SELECT id FROM contact WHERE owner_id = $1", [CAROL]);
      check("Alice (cloutkart) CANNOT read tryonepatch boards", cross.length === 0);
    });
    await asUser(client, BOB, "member", async () => {
      const peer = await rows(client, "SELECT id FROM contact WHERE owner_id = $1", [ALICE]);
      check("cloutkart has NO read-across — Bob still can't read Alice", peer.length === 0);
    });
    await asUser(client, FOUNDER, "founder", async () => {
      const all = await rows(client, "SELECT id FROM contact WHERE owner_id = $1", [CAROL]);
      check("founder still reads every org", all.length > 0);
    });

    // Turning the flag off must revoke access immediately, with no re-login.
    console.log("revoking read_across takes effect at once:");
    await client.query("UPDATE org SET read_across = false WHERE domain = 'tryonepatch.com'");
    await asUser(client, DEV, "member", async () => {
      const peer = await rows(client, "SELECT id FROM contact WHERE owner_id = $1", [CAROL]);
      check("Dev loses access the moment the flag flips", peer.length === 0);
    });
    await client.query("UPDATE org SET read_across = true WHERE domain = 'tryonepatch.com'");
    await asUser(client, DEV, "member", async () => {
      const peer = await rows(client, "SELECT id FROM contact WHERE owner_id = $1", [CAROL]);
      check("and regains it when re-enabled", peer.length > 0);
    });

    console.log("observer mode (cloutkart observer):");
    // Created here rather than in seed.sql so this file proves the whole model
    // from a plain seeded database, and so the row's defining property — it owns
    // nothing — is visible right where it is relied on.
    const obs = await client.query<{ id: string }>(
      `INSERT INTO app_user (email, name, role, org)
       VALUES ('observer@cloutkart.com', 'cloutkart observer', 'observer', 'cloutkart.com')
       ON CONFLICT (email) DO UPDATE SET role = 'observer', org = 'cloutkart.com'
       RETURNING id`,
    );
    const OBSERVER = obs.rows[0].id;

    await asUser(client, OBSERVER, "observer", async () => {
      const alice = await rows(client, "SELECT id FROM contact WHERE owner_id = $1", [ALICE]);
      check("reads its own org's contacts", alice.length > 0);
      const j = await rows(client, "SELECT id FROM journal_event WHERE owner_id = $1", [ALICE]);
      check("reads their journal", j.length > 0);
      const t = await rows(client, "SELECT id FROM task WHERE owner_id = $1", [ALICE]);
      const ai = await rows(client, "SELECT contact_id FROM contact_ai WHERE owner_id = $1", [ALICE]);
      check("reads their tasks and ai rows", t.length > 0 && ai.length > 0);

      // The other org. cloutkart's PIN must not open onepatch's pipeline.
      const carol = await rows(client, "SELECT id FROM contact WHERE owner_id = $1", [CAROL]);
      check("reads NOTHING of the other org", carol.length === 0);

      // Mailboxes hold encrypted Gmail refresh tokens. No side door, ever.
      const mail = await rows(client, "SELECT id FROM email_account");
      check("sees no email_account at all", mail.length === 0);
    });

    console.log("observer cannot write anything:");
    await asUser(client, OBSERVER, "observer", async () => {
      const u = await client.query("UPDATE contact SET stage = 'won' WHERE owner_id = $1", [ALICE]);
      check("cannot update a member's card", u.rowCount === 0);
      const d = await client.query("DELETE FROM contact WHERE owner_id = $1", [ALICE]);
      check("cannot delete a member's card", d.rowCount === 0);
      const ju = await client.query("UPDATE journal_event SET body = 'x' WHERE owner_id = $1", [ALICE]);
      check("cannot rewrite their journal", ju.rowCount === 0);
      const tu = await client.query("UPDATE task SET done = true WHERE owner_id = $1", [ALICE]);
      check("cannot tick their tasks", tu.rowCount === 0);

      // An INSERT is refused by WITH CHECK, which raises rather than returning
      // zero rows — either outcome is a pass, a successful insert is not.
      let inserted = false;
      try {
        await client.query(
          "INSERT INTO contact (owner_id, name, channel, stage) VALUES ($1, 'x', 'email', 'queued')",
          [ALICE],
        );
        inserted = true;
      } catch {
        /* refused, as intended */
      }
      check("cannot insert a card onto a member's board", !inserted);

      // Nor onto its own id: an observer owns nothing, and must keep owning
      // nothing — a card of its own would be a foothold for everything above.
      let self = false;
      try {
        await client.query(
          "INSERT INTO contact (owner_id, name, channel, stage) VALUES ($1, 'x', 'email', 'queued')",
          [OBSERVER],
        );
        self = true;
      } catch {
        /* refused */
      }
      if (self) await client.query("DELETE FROM contact WHERE owner_id = $1", [OBSERVER]);
      check("owns nothing, and gains nothing by inserting for itself", !self);
    });

    console.log("the role cannot be forged:");
    // The whole point of app_can_observe reading me.role from the ROW: an app
    // bug that stamped app.role='observer' onto an ordinary member must not
    // widen that member's reach by one row.
    await asUser(client, BOB, "observer", async () => {
      const alice = await rows(client, "SELECT id FROM contact WHERE owner_id = $1", [ALICE]);
      check("a member claiming 'observer' in the GUC still reads nothing extra", alice.length === 0);
      const own = await rows<{ owner_id: string }>(client, "SELECT owner_id FROM contact");
      check("and still reads their own board", own.every((r) => r.owner_id === BOB));
    });

    console.log("ai log inherits the board's boundary:");
    // The log describes a private pipeline, so it must not be readable by
    // anyone who could not read the pipeline itself.
    await asUser(client, ALICE, "member", async () => {
      await client.query(
        `INSERT INTO ai_event (owner_id, action, outcome, source, summary)
         VALUES ($1, 'digest', 'changed', 'auto', 'Rewrote a summary')`,
        [ALICE],
      );
      const mine = await rows<{ owner_id: string }>(client, "SELECT owner_id FROM ai_event");
      check("a member reads their own entries", mine.length > 0 && mine.every((r) => r.owner_id === ALICE));
    });

    await asUser(client, BOB, "member", async () => {
      const hers = await rows(client, "SELECT id FROM ai_event WHERE owner_id = $1", [ALICE]);
      check("another member reads none of them", hers.length === 0);
      // Writing someone else's log would let anyone forge a record of what the
      // AI "did" on a board they cannot even read.
      let forged = false;
      try {
        await client.query(
          `INSERT INTO ai_event (owner_id, action, outcome, source, summary)
           VALUES ($1, 'move', 'changed', 'auto', 'forged')`,
          [ALICE],
        );
        forged = true;
      } catch {
        /* refused */
      }
      check("and cannot write into them", !forged);
    });

    await asUser(client, FOUNDER, "founder", async () => {
      const any = await rows(client, "SELECT id FROM ai_event WHERE owner_id = $1", [ALICE]);
      check("a founder reads any board's log", any.length > 0);
    });

    await asUser(client, OBSERVER, "observer", async () => {
      const own = await rows(client, "SELECT id FROM ai_event WHERE owner_id = $1", [ALICE]);
      check("an observer reads its own org's log", own.length > 0);
      const other = await rows(client, "SELECT id FROM ai_event WHERE owner_id = $1", [CAROL]);
      check("and none of the other org's", other.length === 0);
      let wrote = false;
      try {
        await client.query(
          `INSERT INTO ai_event (owner_id, action, outcome, source, summary)
           VALUES ($1, 'move', 'changed', 'auto', 'observer forged')`,
          [ALICE],
        );
        wrote = true;
      } catch {
        /* refused */
      }
      check("and writes nothing, as everywhere else", !wrote);
    });

    console.log("no identity set:");
    await asUser(client, null, null, async () => {
      const c = await rows(client, "SELECT id FROM contact");
      const m = await rows(client, "SELECT id FROM email_account");
      const t = await rows(client, "SELECT id FROM task");
      const a = await rows(client, "SELECT contact_id FROM contact_ai");
      const p = await rows(client, "SELECT id FROM push_subscription");
      const at = await rows(client, "SELECT id FROM attachment");
      check("contact returns zero rows", c.length === 0);
      check("email_account returns zero rows", m.length === 0);
      check("task + contact_ai return zero rows", t.length === 0 && a.length === 0);
      check("push_subscription + attachment return zero rows", p.length === 0 && at.length === 0);
      const ai = await rows(client, "SELECT id FROM ai_event");
      check("ai_event returns zero rows", ai.length === 0);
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
