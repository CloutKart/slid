/**
 * Phase 12 verification — observer mode.
 *
 * The RLS half (what an observer may read and may never write) is proved in
 * scripts/rls-test.ts, where it belongs. This file covers the door itself: PIN
 * parsing, the constant-time check, the lockout that makes a four-digit code
 * worth anything, and the roster/routing an observer session gets.
 *
 * Usage: npx tsx scripts/smoke-observer.ts   (needs DATABASE_URL; run after db:apply)
 */
import { ensureObserverUser, observerExpired, parseObserverPins, verifyPin } from "@/lib/observer";
import { listTeam } from "@/lib/queries";
import { bounceStats, sentLast24h } from "@/lib/email-account";
import { resolveViewOwner, type AppSession } from "@/lib/session";
import { pool } from "@/lib/db";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const ALICE = "00000000-0000-0000-0000-00000000000a";
const CAROL = "00000000-0000-0000-0000-00000000000c";

let failures = 0;
function check(label: string, ok: boolean) {
  console.log(`  ${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

async function main() {
  console.log("PIN list parsing (pure):");
  {
    const ok = parseObserverPins("clout-kart.com:2907,tryonepatch.com:1404");
    check("parses two orgs", ok.length === 2);
    check("keeps the pin verbatim", ok[0].pin === "2907" && ok[1].pin === "1404");
    check("lowercases the domain", parseObserverPins("CLOUT-KART.com:1")[0].domain === "clout-kart.com");
    check("tolerates spaces and a leading @", parseObserverPins(" @a.com : 12 ")[0]?.domain === "a.com");
    // A missing env var must mean the feature is OFF, never a built-in default.
    check("unset means no orgs", parseObserverPins(undefined).length === 0);
    check("empty means no orgs", parseObserverPins("").length === 0);
    check("an entry with no pin is dropped", parseObserverPins("a.com").length === 0);
    check("an entry with an empty pin is dropped", parseObserverPins("a.com:").length === 0);
    check("first entry wins for a duplicate domain", parseObserverPins("a.com:1,a.com:2")[0].pin === "1");
  }

  console.log("\nsession expiry (pure):");
  {
    const now = 1_000_000;
    check("a live observer session is not expired", observerExpired("observer", now + 60_000, now) === false);
    check("a passed deadline is expired", observerExpired("observer", now - 1, now) === true);
    // A token minted before the deadline existed cannot be trusted to end on
    // its own, so it is treated as over rather than as eternal.
    check("an observer token with no deadline is expired", observerExpired("observer", undefined, now) === true);
    // The rule applies to observers only — a member's session has no deadline
    // of this kind, and returning true for them would sign everyone out.
    check("a member is never expired by this", observerExpired("member", undefined, now) === false);
    check("nor is a founder", observerExpired("founder", null, now) === false);
  }

  console.log("\nPIN check + lockout (db):");
  {
    const domain = `smoke${Date.now()}.test`;
    process.env.OBSERVER_PINS = `${domain}:2907`;

    const why = async (org: string, pin: string) => {
      const r = await verifyPin(org, pin);
      return r.ok ? "ok" : r.reason;
    };
    check("an unknown org is refused", (await why("nope.test", "2907")) === "unknown_org");
    check("the wrong pin is refused", (await why(domain, "0000")) === "wrong_pin");
    check("a pin of the wrong length is refused", (await why(domain, "29")) === "wrong_pin");
    check("the right pin passes", (await verifyPin(domain, "2907")).ok === true);

    // Success must reset the counter, or four typos spread across a week would
    // eventually lock someone out for no reason.
    for (let i = 0; i < 4; i++) await verifyPin(domain, "0000");
    check("four failures do not lock yet", (await verifyPin(domain, "2907")).ok === true);

    for (let i = 0; i < 5; i++) await verifyPin(domain, "0000");
    const locked = await verifyPin(domain, "0000");
    check("the fifth failure locks the org", !locked.ok && locked.reason === "locked");
    check("the lock reports how long to wait", (!locked.ok && (locked.retryInMinutes ?? 0) > 0));

    // The assertion that gives the lock its meaning. If a correct PIN passed
    // during a lock, the lock would only inconvenience someone who already knows
    // the code — exactly backwards.
    const during = await verifyPin(domain, "2907");
    check("a CORRECT pin is still refused while locked", !during.ok && during.reason === "locked");

    await pool().query(
      "UPDATE observer_attempt SET locked_until = now() - interval '1 minute' WHERE org = $1",
      [domain],
    );
    check("the lock expires", (await verifyPin(domain, "2907")).ok === true);
    check("and success clears the counter", (
      await pool().query<{ fails: number }>("SELECT fails FROM observer_attempt WHERE org = $1", [domain])
    ).rows[0].fails === 0);
    // No cleanup: the app role has no DELETE on this table and does not need
    // one. Each run uses a fresh domain, so nothing collides.
  }

  console.log("\nthe observer identity:");
  {
    const a = await ensureObserverUser("cloutkart.com");
    const b = await ensureObserverUser("cloutkart.com");
    check("one row per org, created on demand", a.id === b.id);
    check("addressed observer@<domain>", a.email === "observer@cloutkart.com");
    const role = await pool().query<{ role: string }>("SELECT role FROM app_user WHERE id = $1", [a.id]);
    check("and carries the observer role", role.rows[0].role === "observer");

    // The property everything else rests on.
    const owns = await pool().query<{ n: string }>(
      `SELECT (SELECT count(*) FROM contact WHERE owner_id = $1)
            + (SELECT count(*) FROM task    WHERE owner_id = $1)
            + (SELECT count(*) FROM template WHERE owner_id = $1) AS n`,
      [a.id],
    );
    check("owns nothing at all", Number(owns.rows[0].n) === 0);

    const session: AppSession = { userId: a.id, role: "observer", org: "cloutkart.com" };

    const team = await listTeam(session);
    check("its roster is its own org", team.length > 0 && team.every((m) => m.email.endsWith("@cloutkart.com")));
    check("and excludes the other org", !team.some((m) => m.id === CAROL));
    // There is no board behind an observer row, so offering it in the picker
    // would be an empty page with a machine's name on it.
    check("and excludes observer rows themselves", !team.some((m) => m.id === a.id));

    check("may name any owner (RLS then decides)", resolveViewOwner(session, ALICE) === ALICE);
    check("falls back to itself when none is named", resolveViewOwner(session, null) === a.id);

    // What the deliverability panel runs on when observing someone: both read
    // journal_event, which an observer may read, and neither touches
    // email_account, which stays own-only.
    const ident = { userId: a.id, role: "observer" as const };
    const own = { userId: ALICE, role: "member" as const };
    const [obsSent, ownSent] = [await sentLast24h(ident, ALICE), await sentLast24h(own)];
    check("sees the same 24h volume the owner does", obsSent === ownSent);
    const [obsB, ownB] = [await bounceStats(ident, ALICE), await bounceStats(own)];
    check("sees the same 30d bounce/reply counts", obsB.sent === ownB.sent && obsB.bounced === ownB.bounced);

    // The other org stays invisible through the very same call.
    check("but sees nothing of the other org", (await sentLast24h(ident, CAROL)) === 0);
    check("and no bounce data for it either", (await bounceStats(ident, CAROL)).sent === 0);
  }

  console.log(failures === 0 ? "\n✓ observer smoke passed" : `\n✗ ${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("✗ smoke-observer failed to run:", err);
  process.exit(1);
});
