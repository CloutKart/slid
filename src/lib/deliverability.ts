// Sending-volume logic for a domain in (or just out of) warmup. Pure and
// client-safe — no server imports — like lib/followup.ts and lib/guardrail.ts,
// so the composer and the stats view can never disagree about the numbers.
//
// ADVISORY ONLY. Nothing here blocks a send. Most of the volume goes through
// Instantly rather than slid's composer, so slid cannot be a valve even if it
// wanted to be; what it can do is count everything that passes through the
// connected mailbox and say plainly when that is more than the domain should
// be carrying yet.

const DAY_MS = 86_400_000;

/**
 * Daily ceiling by age of the warmup, in days since it started.
 *
 * Deliberately conservative. A new domain that jumps straight to volume gets
 * filtered, and the damage takes months to undo — whereas ramping slower than
 * necessary costs only time. Ranges are inclusive of `throughDay`.
 */
export const WARMUP_RAMP: { throughDay: number; cap: number }[] = [
  { throughDay: 2, cap: 10 },
  { throughDay: 6, cap: 20 },
  { throughDay: 13, cap: 35 },
  { throughDay: 20, cap: 50 },
  { throughDay: 27, cap: 75 },
];

/** Where the ramp lands once warmup is over, unless overridden per mailbox.
 *  ~50/day is a widely-used ceiling for cold outreach from one Workspace
 *  mailbox — well under Google's hard limit, which is not the binding
 *  constraint; recipient spam filters are. */
export const DEFAULT_PLATEAU = 50;

/** Whole days since warmup began. Day 0 is the day it started. */
export function warmupDay(warmupStartedAt: string | null, now: number): number | null {
  if (!warmupStartedAt) return null;
  const started = new Date(warmupStartedAt).getTime();
  if (isNaN(started)) return null;
  return Math.max(0, Math.floor((now - started) / DAY_MS));
}

/**
 * Today's ceiling. With no warmup date recorded we cannot know how old the
 * domain is, so we fall back to the plateau rather than inventing a limit —
 * a made-up number that shows "over" on day one would just train people to
 * ignore the warning.
 */
export function dailyCapFor(
  warmupStartedAt: string | null,
  now: number,
  plateau: number = DEFAULT_PLATEAU,
): number {
  const day = warmupDay(warmupStartedAt, now);
  if (day === null) return plateau;
  for (const step of WARMUP_RAMP) {
    if (day <= step.throughDay) return Math.min(step.cap, plateau);
  }
  return plateau;
}

export type VolumeLevel = "ok" | "near" | "over";

export type VolumeStatus = {
  level: VolumeLevel;
  sent: number;
  cap: number;
  /** How many more could be sent before the ceiling; 0 once at or past it. */
  remaining: number;
  /** One line, ready to render. */
  label: string;
};

/** ≥80% of the ceiling is worth flagging before it's crossed, not after. */
const NEAR_FRACTION = 0.8;

export function volumeStatus(sentLast24h: number, cap: number): VolumeStatus {
  const remaining = Math.max(0, cap - sentLast24h);
  const level: VolumeLevel =
    sentLast24h > cap ? "over" : sentLast24h >= cap * NEAR_FRACTION ? "near" : "ok";
  const sentLabel = `${sentLast24h} sent in the last 24h`;
  const label =
    level === "over"
      ? `${sentLabel} · ${sentLast24h - cap} over today's ceiling of ${cap}`
      : level === "near"
        ? `${sentLabel} · ${remaining} left under today's ceiling of ${cap}`
        : `${sentLabel} · ceiling ${cap}`;
  return { level, sent: sentLast24h, cap, remaining, label };
}

/** A short note on where warmup has got to, for the stats panel. */
export function warmupLabel(warmupStartedAt: string | null, now: number, plateau = DEFAULT_PLATEAU): string {
  const day = warmupDay(warmupStartedAt, now);
  if (day === null) return "warmup start date not set — using the full plateau as the ceiling";
  const cap = dailyCapFor(warmupStartedAt, now, plateau);
  const done = day > (WARMUP_RAMP[WARMUP_RAMP.length - 1]?.throughDay ?? 27);
  return done
    ? `warmup complete (day ${day}) · steady ceiling ${cap}/day`
    : `warmup day ${day} · ceiling ${cap}/day`;
}

/**
 * Bounce rate as a fraction. Above ~2% is where mailbox providers start
 * treating a sender as careless; above ~5% is where it becomes punitive.
 */
export function bounceLevel(bounced: number, sent: number): { rate: number; level: VolumeLevel } {
  if (sent === 0) return { rate: 0, level: "ok" };
  const rate = bounced / sent;
  return { rate, level: rate >= 0.05 ? "over" : rate >= 0.02 ? "near" : "ok" };
}
