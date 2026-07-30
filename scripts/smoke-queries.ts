/**
 * Smoke-test the real data layer (lib/queries.ts + lib/db.ts withUser) against
 * the seeded DB. Complements rls-test.ts by exercising the actual app code path
 * (not raw SQL). Run AFTER npm run db:apply.
 *
 * Usage: npx tsx scripts/smoke-queries.ts   (needs DATABASE_URL)
 */
import { addContact, getBoard, listTeam, logReply, moveCard } from "@/lib/queries";
import type { AppSession } from "@/lib/session";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const ALICE: AppSession = { userId: "00000000-0000-0000-0000-00000000000a", role: "member", name: "Alice" };
const BOB_ID = "00000000-0000-0000-0000-00000000000b";
const FOUNDER: AppSession = { userId: "00000000-0000-0000-0000-000000000001", role: "founder", name: "Priya" };
const ALICE_SEED_IDS = [
  "a0000000-0000-0000-0000-000000000001",
  "a0000000-0000-0000-0000-000000000002",
  "a0000000-0000-0000-0000-000000000003",
  "a0000000-0000-0000-0000-000000000004",
];

let failures = 0;
function check(label: string, ok: boolean) {
  console.log(`${ok ? "  ✓" : "  ✗"} ${label}`);
  if (!ok) failures++;
}

async function main() {
  const board = await getBoard(ALICE, ALICE.userId);
  const ids = new Set(board.map((c) => c.id));
  check("Alice sees all her seeded contacts", ALICE_SEED_IDS.every((id) => ids.has(id)));
  check("every contact on Alice's board is hers", board.every((c) => c.owner_id === ALICE.userId));

  const bobView = await getBoard(ALICE, BOB_ID);
  check(`Alice reading Bob's board yields 0 rows (got ${bobView.length})`, bobView.length === 0);

  const created = await addContact(ALICE, {
    name: "Smoke Test Lead",
    company: "Acme",
    role_title: "CTO",
    channel: "email",
    hook: "Testing the data layer",
  });
  check("addContact returns a queued card with digest = hook", created.stage === "queued" && created.digest === "Testing the data layer");

  const moved = await moveCard(ALICE, created.id, "contacted");
  check("moveCard advances the stage", moved?.stage === "contacted");

  const replied = await logReply(ALICE, created.id, "Yes — tell me more");
  check("logReply sets stage=replied + unread", replied?.stage === "replied" && replied?.unread === true);

  const founderView = await getBoard(FOUNDER, ALICE.userId);
  check(`Founder reads Alice's board (got ${founderView.length})`, founderView.length >= 4);

  const cannotWrite = await moveCard(FOUNDER, board[0].id, "won");
  check("Founder cannot move a member's card (own-only writes)", cannotWrite === null);

  // listTeam is now the "whose boards may I open" roster rather than a
  // founder-only call: everyone for the founder, your own org if it has
  // read-across, otherwise nobody. The seed has 3 cloutkart + 2 tryonepatch.
  const team = await listTeam(FOUNDER);
  check(`listTeam(founder) returns all seeded users (got ${team.length})`, team.length === 5);
  check("founder roster spans both orgs", new Set(team.map((m) => m.email.split("@")[1])).size === 2);

  const memberTeam = await listTeam(ALICE);
  check(
    "listTeam(member, org without read-across) is empty — no selector, no leaked emails",
    memberTeam.length === 0,
  );
}

main()
  .then(() => {
    console.log(failures === 0 ? "\n✓ data-layer smoke passed" : `\n✗ ${failures} check(s) failed`);
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.error("✗ smoke-queries failed to run:", err);
    process.exit(1);
  });
