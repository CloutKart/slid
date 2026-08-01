import { isNonPipeline, type Contact, type OwnerTask, type Stage } from "@/lib/types";

// Pure follow-up logic — no server imports, safe on the client. The board and
// the Today view derive their buckets/flags from these so "due" means the same
// thing everywhere.

// Days of quiet after which an active card is "due" for a follow-up nudge.
export const CADENCE_DAYS: Record<Stage, number> = {
  queued: 2, // sitting in the backlog un-actioned
  contacted: 3, // reached out, no reply yet
  replied: 2, // you owe them a response
  meeting: 5, // in talks but gone quiet
  won: Infinity, // closed — never nags
};

const DAY_MS = 86_400_000;

export function daysSince(iso: string, now: number): number {
  return (now - new Date(iso).getTime()) / DAY_MS;
}

/** Dormant: snoozed to a future wake time. Resurfaces automatically once past. */
export function isSnoozed(c: Contact, now: number): boolean {
  return !!c.snooze_until && new Date(c.snooze_until).getTime() > now;
}

/** Read an AI-proposed meeting time as the user's LOCAL wall-clock time.
 *  The model resolves the lead's stated time ("11 July 10 PM") into Y-M-D H:M,
 *  but often tags it with a bare `Z` — treating those numbers as UTC and shifting
 *  the meeting by the user's offset (10 PM IST would land at 3:30 AM the next
 *  day). We bind the wall-clock numbers to the browser's timezone instead, so the
 *  meeting lands exactly when it was said. Date-only defaults to 10:00 local. */
export function localFromProposed(iso: string): Date | null {
  const withTime = iso.match(/(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (withTime) {
    const d = new Date(+withTime[1], +withTime[2] - 1, +withTime[3], +withTime[4], +withTime[5]);
    return isNaN(d.getTime()) ? null : d;
  }
  const dateOnly = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) return new Date(+dateOnly[1], +dateOnly[2] - 1, +dateOnly[3], 10, 0);
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d;
}

/** Human countdown to an upcoming time: "in 40m" / "in 2h" / "in 3d" / "now"
 *  (and "42m ago" once it's passed). */
export function countdownTo(iso: string, now: number): string {
  const ms = new Date(iso).getTime() - now;
  const abs = Math.abs(ms);
  const mins = Math.round(abs / 60_000);
  if (mins < 2) return "now";
  const label =
    mins < 60 ? `${mins}m` : abs < 86_400_000 ? `${Math.round(abs / 3_600_000)}h` : `${Math.round(abs / 86_400_000)}d`;
  return ms > 0 ? `in ${label}` : `${label} ago`;
}

export function isMeetingToday(c: Contact, now: number): boolean {
  if (!c.next_meeting_at) return false;
  const t = new Date(c.next_meeting_at).getTime();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(now);
  end.setHours(23, 59, 59, 999);
  return t >= start.getTime() && t <= end.getTime();
}

/** A follow-up nudge is due: active, not snoozed, no pending reply, gone quiet
 *  past its stage cadence. */
export function isDueForFollowup(c: Contact, now: number): boolean {
  if (isSnoozed(c, now)) return false;
  if (c.unread) return false; // an unread reply is "to handle", not a nudge
  if (c.stage === "won") return false;
  // A deliverability seed or warmup address is never going to reply, and you
  // are never going to chase it. Nagging about them every three days would
  // drown the genuine follow-ups this engine exists to surface.
  if (isNonPipeline(c.tags)) return false;
  return daysSince(c.last_activity_at, now) >= CADENCE_DAYS[c.stage];
}

// ---- Follow-up drafting gate ----------------------------------------------
// Reached out is the one stage where drafting a "follow-up" the same day you
// sent the first email is premature — the cadence exists precisely so a nudge
// doesn't go out before enough silence has actually passed. Replied/In talks
// are never gated: you owe them an answer, or you're mid-conversation, and
// either way drafting on demand is exactly the point.

const GATED_STAGES: Stage[] = ["contacted"];

/** True while AI-assisted follow-up drafting should stay off for this card —
 *  i.e. it's in a gated stage and isn't yet due (including while snoozed). */
export function followUpDraftLocked(c: Contact, now: number): boolean {
  return GATED_STAGES.includes(c.stage) && !isDueForFollowup(c, now);
}

/** When this stage's cadence lapses, counted from last_activity_at. A pure
 *  deadline calculator with no opinion on `now` — it returns a timestamp even
 *  for a card that's already past it. Callers who care whether that means
 *  "due" check isDueForFollowup/followUpDraftLocked themselves; this only
 *  answers "when". Null when the stage has no cadence at all (won). */
export function nextFollowUpDueAt(c: Contact): string | null {
  const cadenceDays = CADENCE_DAYS[c.stage];
  if (!isFinite(cadenceDays)) return null;
  return new Date(new Date(c.last_activity_at).getTime() + cadenceDays * DAY_MS).toISOString();
}

/** Copy for the note shown in place of the draft controls while locked. Shared
 *  by the composer and the AI panel so the two can't drift into saying
 *  different things about the same card. Snoozed reads differently from
 *  "hasn't been long enough" — one is a deliberate choice, the other is time
 *  passing — so they get separate wording rather than one blanket message. */
export function followUpLockMessage(c: Contact, now: number): string {
  if (isSnoozed(c, now)) {
    return `snoozed until ${new Date(c.snooze_until!).toLocaleDateString()} — draft unlocks when it wakes`;
  }
  const dueAt = nextFollowUpDueAt(c);
  return dueAt ? `no follow-up due yet — draft unlocks ${countdownTo(dueAt, now)}` : "no follow-up due yet";
}

// ---- Relationship health -------------------------------------------------
// A calm status signal (not a lead score) derived only from stage + activity:
//   active  — a live conversation (unread reply, in talks, replied, or closed)
//   warm    — reached out, awaiting their reply
//   cold    — fresh backlog, not yet worked
//   dormant — snoozed, or gone quiet well past its follow-up cadence
export type Health = "cold" | "warm" | "active" | "dormant";

export function relationshipHealth(c: Contact, now: number): Health {
  if (isSnoozed(c, now)) return "dormant";
  if (c.stage === "won") return "active";
  const cadence = CADENCE_DAYS[c.stage];
  if (cadence !== Infinity && daysSince(c.last_activity_at, now) >= cadence * 2) return "dormant";
  if (c.unread || c.stage === "meeting" || c.stage === "replied") return "active";
  if (c.stage === "contacted") return "warm";
  return "cold";
}

export type TodayBuckets = {
  replies: Contact[]; // unread, needs a real response
  quickAck: Contact[]; // unread, just a quick acknowledgement
  meetings: Contact[]; // scheduled today
  due: Contact[]; // follow-ups now due
  quiet: Contact[]; // gone quiet well past cadence — re-engage or let go
};

// Batch-triage ordering for the replies queue: real replies first, auto-replies
// last. Unknown (not yet triaged) sits just behind the must-answer ones.
const TRIAGE_RANK: Record<string, number> = { needs_reply: 0, quick_ack: 2, ignore: 3 };
export function triageRank(c: Contact): number {
  return c.triage ? (TRIAGE_RANK[c.triage] ?? 1) : 1;
}

/** Each card lands in at most one bucket, by priority:
 *  reply/quick-ack > meeting > due > quiet. Snoozed cards are excluded entirely.
 *  Unread splits by triage effort; a due card that's gone dormant (past 2×
 *  cadence) drops to `quiet` instead of `due`. Replies are ranked by effort. */
export function bucketToday(contacts: Contact[], now: number): TodayBuckets {
  const replies: Contact[] = [];
  const quickAck: Contact[] = [];
  const meetings: Contact[] = [];
  const due: Contact[] = [];
  const quiet: Contact[] = [];
  for (const c of contacts) {
    if (isSnoozed(c, now)) continue;
    // Seeds and warmup never belong in "what needs you today" — including a
    // bounce-back from a test inbox, which would otherwise sit in `replies`.
    if (isNonPipeline(c.tags)) continue;
    if (c.unread) {
      (c.triage === "quick_ack" ? quickAck : replies).push(c);
    } else if (isMeetingToday(c, now)) {
      meetings.push(c);
    } else if (isDueForFollowup(c, now)) {
      (relationshipHealth(c, now) === "dormant" ? quiet : due).push(c);
    }
  }
  replies.sort((a, b) => triageRank(a) - triageRank(b));
  return { replies, quickAck, meetings, due, quiet };
}

export function todayCount(b: TodayBuckets): number {
  return b.replies.length + b.quickAck.length + b.meetings.length + b.due.length + b.quiet.length;
}

// ---- Notifications --------------------------------------------------------
// Only genuinely time-sensitive things reach the bell: a reply landed, a meeting
// is imminent, or a promise you made is past its due date. Pure so the bell,
// tests, and any future push digest all agree on what "actionable" means.

export const MEETING_SOON_MS = 24 * 60 * 60 * 1000;

export type NotificationItem = {
  kind: "reply" | "meeting" | "promise" | "followup" | "quiet";
  contactId: string;
  title: string; // who
  detail: string; // what / when
  at: number; // sort key (ms): soonest meeting, most-overdue promise first
};

export type Notifications = {
  replies: NotificationItem[];
  meetings: NotificationItem[];
  promises: NotificationItem[];
  followUps: NotificationItem[]; // past cadence — worth a nudge
  quiet: NotificationItem[]; // past 2× cadence — re-engage or let go
  total: number;
};

export function buildNotifications(contacts: Contact[], tasks: OwnerTask[], now: number): Notifications {
  const byId = new Map(contacts.map((c) => [c.id, c]));

  const replies: NotificationItem[] = contacts
    .filter((c) => c.unread)
    .map((c) => ({
      kind: "reply" as const,
      contactId: c.id,
      title: c.name,
      detail: c.digest?.trim() || "replied",
      at: new Date(c.last_activity_at).getTime(),
    }))
    .sort((a, b) => b.at - a.at);

  const meetings: NotificationItem[] = contacts
    .filter((c) => {
      if (!c.next_meeting_at || isSnoozed(c, now)) return false;
      const t = new Date(c.next_meeting_at).getTime();
      return t >= now && t - now <= MEETING_SOON_MS;
    })
    .map((c) => ({
      kind: "meeting" as const,
      contactId: c.id,
      title: c.name,
      detail: countdownTo(c.next_meeting_at!, now),
      at: new Date(c.next_meeting_at!).getTime(),
    }))
    .sort((a, b) => a.at - b.at);

  const promises: NotificationItem[] = tasks
    .filter((t) => !t.done && t.due_at && new Date(t.due_at).getTime() < now)
    .map((t) => ({
      kind: "promise" as const,
      contactId: t.contact_id,
      title: byId.get(t.contact_id)?.name ?? t.contact_name,
      detail: t.body,
      at: new Date(t.due_at!).getTime(),
    }))
    .sort((a, b) => a.at - b.at); // most overdue first

  // A lead going cold is exactly what slid exists to catch. Same predicates as
  // bucketToday, so the bell and Today can never tell you different things:
  // due-but-still-warm = a nudge; past 2× cadence = dormant, decide its fate.
  const followUps: NotificationItem[] = [];
  const quiet: NotificationItem[] = [];
  for (const c of contacts) {
    if (!isDueForFollowup(c, now)) continue;
    const days = Math.floor(daysSince(c.last_activity_at, now));
    const item: NotificationItem = {
      kind: relationshipHealth(c, now) === "dormant" ? "quiet" : "followup",
      contactId: c.id,
      title: c.name,
      detail: `${days}d quiet · ${c.stage}`,
      at: new Date(c.last_activity_at).getTime(),
    };
    (item.kind === "quiet" ? quiet : followUps).push(item);
  }
  // Coldest first — the ones most at risk of dying.
  followUps.sort((a, b) => a.at - b.at);
  quiet.sort((a, b) => a.at - b.at);

  return {
    replies,
    meetings,
    promises,
    followUps,
    quiet,
    total: replies.length + meetings.length + promises.length + followUps.length + quiet.length,
  };
}
