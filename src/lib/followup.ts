import type { Contact, Stage } from "@/lib/types";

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
  return daysSince(c.last_activity_at, now) >= CADENCE_DAYS[c.stage];
}

export type TodayBuckets = {
  replies: Contact[]; // unread — a reply landed
  meetings: Contact[]; // scheduled today
  due: Contact[]; // follow-ups now due
};

// Batch-triage ordering for the replies queue: real replies first, auto-replies
// last. Unknown (not yet triaged) sits just behind the must-answer ones.
const TRIAGE_RANK: Record<string, number> = { needs_reply: 0, quick_ack: 2, ignore: 3 };
export function triageRank(c: Contact): number {
  return c.triage ? (TRIAGE_RANK[c.triage] ?? 1) : 1;
}

/** Each card lands in at most one bucket, by priority: reply > meeting > due.
 *  Snoozed cards are excluded entirely. Replies are ranked by triage effort. */
export function bucketToday(contacts: Contact[], now: number): TodayBuckets {
  const replies: Contact[] = [];
  const meetings: Contact[] = [];
  const due: Contact[] = [];
  for (const c of contacts) {
    if (isSnoozed(c, now)) continue;
    if (c.unread) replies.push(c);
    else if (isMeetingToday(c, now)) meetings.push(c);
    else if (isDueForFollowup(c, now)) due.push(c);
  }
  replies.sort((a, b) => triageRank(a) - triageRank(b));
  return { replies, meetings, due };
}

export function todayCount(b: TodayBuckets): number {
  return b.replies.length + b.meetings.length + b.due.length;
}
