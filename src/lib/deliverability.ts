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

// ---- Reputation meter ------------------------------------------------------
// One number for "is this domain healthy right now", from the signals slid can
// actually see. Two design rules make it honest rather than decorative:
//
//   1. A component with NO DATA is excluded and the total re-normalised over
//      what remains — never scored as if it had passed. With zero sends the
//      bounce rate is 0/0; awarding full marks for "no bounces" would
//      manufacture a reassuring number out of nothing.
//   2. Volume and bounce data both come from the Gmail watch. When that watch
//      isn't running we are blind to them, so the result is flagged `partial`.
//      A confident green meter built on stale data is worse than no meter.
//
// This is an informed proxy, not real reputation data — only Google Postmaster
// Tools can tell you what Google actually thinks. The UI should say so.

export type ReputationBand = "strong" | "fair" | "at_risk" | "poor";

export type ReputationComponent = {
  key: "spf" | "dkim" | "dmarc" | "bounces" | "volume" | "engagement";
  label: string;
  /** Points awarded, or null when there is nothing to measure yet. */
  earned: number | null;
  max: number;
  /** Why points were lost. Empty when full marks. */
  note: string;
};

export type Reputation = {
  /** 0–100, re-normalised over only the measurable components. */
  score: number;
  band: ReputationBand;
  components: ReputationComponent[];
  /** "partial" when the Gmail watch isn't active, so volume/bounces are blind. */
  confidence: "full" | "partial";
  /** The single biggest deduction, so the UI can say what to fix first. */
  headline: string;
};

export type ReputationInput = {
  auth: { spf: AuthLike; dkim: AuthLike; dmarc: AuthLike } | null;
  volume: { level: VolumeLevel; sent: number; cap: number } | null;
  bounces: { bounced: number; sent: number };
  replied: number;
  /** From the route's captureStatus(): only "active" gives full confidence. */
  captureStatus: string;
};

type AuthLike = { status: "pass" | "warn" | "fail"; problem?: string };

const AUTH_POINTS: Record<AuthLike["status"], number> = { pass: 1, warn: 0.5, fail: 0 };

function authComponent(
  key: "spf" | "dkim" | "dmarc",
  label: string,
  max: number,
  check: AuthLike | undefined,
): ReputationComponent {
  if (!check) return { key, label, earned: null, max, note: "DNS lookup unavailable" };
  const earned = Math.round(AUTH_POINTS[check.status] * max);
  return { key, label, earned, max, note: earned === max ? "" : check.problem || `${label} ${check.status}` };
}

export function reputationScore(input: ReputationInput): Reputation {
  const components: ReputationComponent[] = [
    authComponent("spf", "SPF", 15, input.auth?.spf),
    authComponent("dkim", "DKIM", 15, input.auth?.dkim),
    authComponent("dmarc", "DMARC", 10, input.auth?.dmarc),
  ];

  // Bounces: unmeasurable until something has actually been sent.
  if (input.bounces.sent === 0) {
    components.push({ key: "bounces", label: "Bounce rate", earned: null, max: 25, note: "nothing sent yet" });
  } else {
    const { rate } = bounceLevel(input.bounces.bounced, input.bounces.sent);
    // Full marks under 2%, zero at or above 5%, linear between.
    const scaled = rate <= 0.02 ? 1 : rate >= 0.05 ? 0 : 1 - (rate - 0.02) / 0.03;
    const earned = Math.round(scaled * 25);
    components.push({
      key: "bounces",
      label: "Bounce rate",
      earned,
      max: 25,
      note: earned === 25 ? "" : `${(rate * 100).toFixed(1)}% of sends bounced — clean the list`,
    });
  }

  if (!input.volume) {
    components.push({ key: "volume", label: "Volume discipline", earned: null, max: 20, note: "no volume data" });
  } else {
    const earned = input.volume.level === "ok" ? 20 : input.volume.level === "near" ? 15 : 0;
    components.push({
      key: "volume",
      label: "Volume discipline",
      earned,
      max: 20,
      note:
        input.volume.level === "over"
          ? `${input.volume.sent} sent in 24h against a ceiling of ${input.volume.cap}`
          : input.volume.level === "near"
            ? "close to today's ceiling"
            : "",
    });
  }

  // Engagement needs a meaningful sample: a 100% reply rate off three sends
  // says nothing, so below 20 sends it is reported as not-yet-measurable.
  if (input.bounces.sent < 20) {
    components.push({ key: "engagement", label: "Engagement", earned: null, max: 15, note: "too few sends to judge" });
  } else {
    const rate = input.replied / input.bounces.sent;
    // 10%+ replies is healthy cold outreach; scale linearly up to that.
    const earned = Math.round(Math.min(1, rate / 0.1) * 15);
    components.push({
      key: "engagement",
      label: "Engagement",
      earned,
      max: 15,
      note: earned === 15 ? "" : `${(rate * 100).toFixed(1)}% reply rate — low engagement reads as unwanted mail`,
    });
  }

  const measured = components.filter((c) => c.earned !== null);
  const earnedTotal = measured.reduce((n, c) => n + (c.earned ?? 0), 0);
  const possible = measured.reduce((n, c) => n + c.max, 0);
  const score = possible === 0 ? 0 : Math.round((earnedTotal / possible) * 100);

  const band: ReputationBand =
    score >= 85 ? "strong" : score >= 70 ? "fair" : score >= 50 ? "at_risk" : "poor";

  // Biggest absolute deduction wins the headline — that's what to fix first.
  const worst = measured
    .filter((c) => c.note && (c.earned ?? 0) < c.max)
    .sort((a, b) => (b.max - (b.earned ?? 0)) - (a.max - (a.earned ?? 0)))[0];

  return {
    score,
    band,
    components,
    confidence: input.captureStatus === "active" ? "full" : "partial",
    headline: worst?.note || (possible === 0 ? "not enough data yet" : "no problems detected"),
  };
}

export const BAND_LABEL: Record<ReputationBand, string> = {
  strong: "strong",
  fair: "fair",
  at_risk: "at risk",
  poor: "poor",
};
