/**
 * Phase 3 verification:
 *  - pure cadence logic (lib/followup): due detection, snooze, meeting-today,
 *    Today bucketing with reply > meeting > due priority
 *  - snooze / unsnooze / scheduleMeeting mutations against the seeded DB
 *  - an inbound reply wakes a snoozed card
 *  - founder cannot snooze a member's card (own-only writes)
 *
 * Usage: npx tsx scripts/smoke-followup.ts   (needs DATABASE_URL, TOKEN_ENCRYPTION_KEY)
 * Run AFTER npm run db:apply.
 */
import {
  bucketToday,
  followUpDraftLocked,
  followUpLockMessage,
  isDueForFollowup,
  isMeetingToday,
  isSnoozed,
  nextFollowUpDueAt,
  todayCount,
} from "@/lib/followup";
import { getBoard, scheduleMeeting, snoozeCard, unsnoozeCard } from "@/lib/queries";
import { applyInboundReply } from "@/lib/email-account";
import type { AppSession } from "@/lib/session";
import type { Contact } from "@/lib/types";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const A = "00000000-0000-0000-0000-00000000000a";
const ALICE: AppSession = { userId: A, role: "member", name: "Alice", email: "alice@cloutkart.com" };
const FOUNDER: AppSession = { userId: "00000000-0000-0000-0000-000000000001", role: "founder", name: "Priya" };
const LUCAS = "a0000000-0000-0000-0000-000000000001";
const SOFIA = "a0000000-0000-0000-0000-000000000002";
const MARCUS = "a0000000-0000-0000-0000-000000000003";
const ELENA = "a0000000-0000-0000-0000-000000000004";
const RAVI = "a0000000-0000-0000-0000-000000000005";

let failures = 0;
function check(label: string, ok: boolean) {
  console.log(`${ok ? "  ✓" : "  ✗"} ${label}`);
  if (!ok) failures++;
}

const NOW = Date.now();
const iso = (msFromNow: number) => new Date(NOW + msFromNow).toISOString();

/**
 * A moment that is unambiguously still TODAY in the runner's local timezone.
 *
 * "NOW + 2 hours" is not: run the suite after ~22:00 and it lands tomorrow, so
 * isMeetingToday correctly returns false and the assertion fails for reasons
 * that have nothing to do with bucketing. Clamped to just inside the local day.
 */
function laterToday(now: number): Date {
  const endOfDay = new Date(now);
  endOfDay.setHours(23, 59, 0, 0);
  return new Date(Math.min(now + 2 * 3_600_000, endOfDay.getTime()));
}

function contact(over: Partial<Contact>): Contact {
  return {
    id: "x",
    owner_id: A,
    name: "X",
    company: null,
    role_title: null,
    channel: "email",
    stage: "contacted",
    digest: null,
    unread: false,
    last_activity_at: iso(-4 * 86_400_000),
    email: null,
    gmail_thread_id: null,
    linkedin_url: null,
    snooze_until: null,
    next_meeting_at: null,
    next_meeting_link: null,
    tags: [],
    ...over,
  };
}

async function main() {
  console.log("pure cadence logic:");
  check("contacted 4d ago is due", isDueForFollowup(contact({ stage: "contacted" }), NOW));
  check("contacted 1d ago is not due", !isDueForFollowup(contact({ last_activity_at: iso(-86_400_000) }), NOW));
  check("won is never due", !isDueForFollowup(contact({ stage: "won", last_activity_at: iso(-99 * 86_400_000) }), NOW));
  check("unread is not a due nudge", !isDueForFollowup(contact({ unread: true }), NOW));
  check("snoozed to future is snoozed", isSnoozed(contact({ snooze_until: iso(3 * 86_400_000) }), NOW));
  check("snoozed to future is not due", !isDueForFollowup(contact({ snooze_until: iso(3 * 86_400_000) }), NOW));
  check("past snooze is awake", !isSnoozed(contact({ snooze_until: iso(-86_400_000) }), NOW));
  check("meeting later today detected", isMeetingToday(contact({ next_meeting_at: laterToday(NOW).toISOString() }), NOW));

  console.log("follow-up draft gate:");
  // contacted cadence is 3 days.
  check(
    "reached-out card, sent minutes ago, is locked",
    followUpDraftLocked(contact({ stage: "contacted", last_activity_at: iso(-5 * 60_000) }), NOW),
  );
  check(
    "reached-out card, 1 day quiet, is still locked",
    followUpDraftLocked(contact({ stage: "contacted", last_activity_at: iso(-86_400_000) }), NOW),
  );
  check(
    "reached-out card, 3 days quiet, unlocks",
    !followUpDraftLocked(contact({ stage: "contacted", last_activity_at: iso(-3 * 86_400_000) }), NOW),
  );
  check(
    "reached-out card, snoozed, stays locked even past cadence",
    followUpDraftLocked(
      contact({ stage: "contacted", last_activity_at: iso(-9 * 86_400_000), snooze_until: iso(86_400_000) }),
      NOW,
    ),
  );
  check(
    "replied card is NEVER gated, even sent seconds ago — you owe them an answer",
    !followUpDraftLocked(contact({ stage: "replied", last_activity_at: iso(-1000) }), NOW),
  );
  check(
    "in-talks card is NEVER gated — mid-conversation",
    !followUpDraftLocked(contact({ stage: "meeting", last_activity_at: iso(-1000) }), NOW),
  );
  check(
    "queued card is not gated by this rule (no outreach sent yet)",
    !followUpDraftLocked(contact({ stage: "queued", last_activity_at: iso(-1000) }), NOW),
  );
  check("closed card is never gated", !followUpDraftLocked(contact({ stage: "won", last_activity_at: iso(-1000) }), NOW));

  const freshlySent = contact({ stage: "contacted", last_activity_at: iso(0) });
  check("nextFollowUpDueAt lands ~3 days out", Math.abs(new Date(nextFollowUpDueAt(freshlySent)!).getTime() - (NOW + 3 * 86_400_000)) < 60_000);
  check(
    "nextFollowUpDueAt still reports a real deadline for an already-due card — it has no opinion on 'now'",
    nextFollowUpDueAt(contact({ stage: "contacted", last_activity_at: iso(-5 * 86_400_000) })) ===
      iso(-2 * 86_400_000),
  );
  check("nextFollowUpDueAt is null for a stage with no cadence (won)", nextFollowUpDueAt(contact({ stage: "won" })) === null);

  check(
    "lock message counts down when just not-due-yet",
    followUpLockMessage(freshlySent, NOW).includes("unlocks in"),
  );
  check(
    "lock message names the wake date when snoozed, not a countdown",
    followUpLockMessage(contact({ stage: "contacted", snooze_until: iso(2 * 86_400_000) }), NOW).startsWith("snoozed until"),
  );

  const bucket = bucketToday(
    [
      contact({ id: "r", unread: true, next_meeting_at: laterToday(NOW).toISOString() }), // reply wins over meeting
      contact({ id: "m", next_meeting_at: laterToday(NOW).toISOString() }),
      contact({ id: "d", stage: "contacted", last_activity_at: iso(-5 * 86_400_000) }),
      contact({ id: "s", snooze_until: iso(86_400_000), last_activity_at: iso(-9 * 86_400_000) }), // excluded
    ],
    NOW,
  );
  check("bucket: reply > meeting priority", bucket.replies.some((c) => c.id === "r") && !bucket.meetings.some((c) => c.id === "r"));
  check("bucket: meeting today", bucket.meetings.some((c) => c.id === "m"));
  check("bucket: due follow-up", bucket.due.some((c) => c.id === "d"));
  check("bucket: snoozed excluded from all", todayCount(bucket) === 3);

  console.log("seeded Today (Alice):");
  // seed.sql anchors Elena's meeting to UTC midnight, but isMeetingToday works in
  // the RUNNER's local day. Whenever the two dates differ — for UTC+5:30 that is
  // every night between 00:00 and 05:30 local — the seeded time lands on
  // yesterday and this check failed for reasons that have nothing to do with
  // bucketing. Pin it to local midday here so the assertion tests the logic
  // rather than the machine's timezone.
  const localMidday = new Date(NOW);
  localMidday.setHours(12, 0, 0, 0);
  await scheduleMeeting(ALICE, ELENA, localMidday);

  const board0 = await getBoard(ALICE, A);
  const t0 = bucketToday(board0, NOW);
  check("Marcus (unread) in replies", t0.replies.some((c) => c.id === MARCUS));
  check("Elena (meeting today) in meetings", t0.meetings.some((c) => c.id === ELENA));
  check("Ravi (snoozed) excluded from every bucket", ![...t0.replies, ...t0.meetings, ...t0.due].some((c) => c.id === RAVI));
  check("Ravi is snoozed on the board", isSnoozed(board0.find((c) => c.id === RAVI)!, NOW));

  console.log("snooze / unsnooze:");
  const snoozed = await snoozeCard(ALICE, SOFIA, new Date(NOW + 5 * 86_400_000));
  check("snoozeCard sets a future wake time", !!snoozed && isSnoozed(snoozed, NOW));
  const afterSnooze = bucketToday(await getBoard(ALICE, A), NOW);
  check("snoozed Sofia drops out of due", !afterSnooze.due.some((c) => c.id === SOFIA));
  const woken = await unsnoozeCard(ALICE, SOFIA);
  check("unsnoozeCard clears the wake time", !!woken && woken.snooze_until === null);

  console.log("schedule meeting:");
  const tomorrow = await scheduleMeeting(ALICE, SOFIA, new Date(NOW + 26 * 3_600_000));
  check("meeting tomorrow is not 'today'", !!tomorrow && !isMeetingToday(tomorrow, NOW));
  const todayMtg = await scheduleMeeting(ALICE, SOFIA, laterToday(NOW));
  check("meeting later today IS 'today'", !!todayMtg && isMeetingToday(todayMtg, NOW));

  console.log("a reply wakes a snoozed card:");
  await snoozeCard(ALICE, LUCAS, new Date(NOW + 5 * 86_400_000));
  await applyInboundReply(A, {
    senderEmail: "lucas@nordicstudio.co",
    threadId: `thread-followup-${Date.now()}`,
    messageId: `followup-msg-${Date.now()}`,
    snippet: "Actually, let's talk.",
  });
  const lucas = (await getBoard(ALICE, A)).find((c) => c.id === LUCAS)!;
  check("reply cleared the snooze", lucas.snooze_until === null);
  check("reply moved Lucas to replied", lucas.stage === "replied" && lucas.unread === true);

  console.log("founder write isolation:");
  const denied = await snoozeCard(FOUNDER, MARCUS, new Date(NOW + 86_400_000));
  check("founder cannot snooze a member's card", denied === null);
}

main()
  .then(() => {
    console.log(failures === 0 ? "\n✓ Phase 3 smoke passed" : `\n✗ ${failures} check(s) failed`);
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.error("✗ smoke-followup failed to run:", err);
    process.exit(1);
  });
