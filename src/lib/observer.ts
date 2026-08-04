import { timingSafeEqual } from "node:crypto";
import { pool } from "@/lib/db";

/**
 * Observer mode — a PIN-gated read-only door into an org's boards.
 *
 * SERVER ONLY. Nothing here may be imported from a client component: the PINs
 * live in this module's environment, and a single client import would ship them
 * in the browser bundle, which ends the entire feature's security in one line.
 *
 * The credential is weak by nature — a shared four-digit code — so the two
 * things that make it survivable are here: a constant-time comparison, and a
 * lockout that turns 10,000 guesses into weeks rather than minutes.
 */

/** How many consecutive failures before an org is locked. */
const MAX_FAILS = 5;
/** How long that lock lasts. */
const LOCK_MINUTES = 15;

export type ObserverOrg = { domain: string; pin: string };

/**
 * `OBSERVER_PINS="clout-kart.com:2907,tryonepatch.com:1404"` → the orgs that
 * have observer mode at all.
 *
 * Unset means the feature is simply off, which is the right default: a missing
 * env var must never fall back to a built-in PIN.
 */
export function parseObserverPins(value: string | undefined): ObserverOrg[] {
  const seen = new Set<string>();
  const out: ObserverOrg[] = [];
  for (const part of (value || "").split(",")) {
    const at = part.indexOf(":");
    if (at < 0) continue;
    const domain = part.slice(0, at).trim().toLowerCase().replace(/^@/, "");
    const pin = part.slice(at + 1).trim();
    if (!domain || !pin || seen.has(domain)) continue;
    seen.add(domain);
    out.push({ domain, pin });
  }
  return out;
}

export function observerOrgs(): ObserverOrg[] {
  return parseObserverPins(process.env.OBSERVER_PINS);
}

/** Is observer mode configured at all? Drives whether the entry point shows. */
export function observerEnabled(): boolean {
  return observerOrgs().length > 0;
}

/** Constant-time compare that also tolerates different lengths, which
 *  timingSafeEqual itself throws on. Same shape as lib/pubsub-auth.ts. */
function sameSecret(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) {
    // Still burn a comparison so a wrong LENGTH isn't faster than a wrong value.
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

export type PinResult =
  | { ok: true; domain: string }
  | { ok: false; reason: "unknown_org" | "wrong_pin" | "locked"; retryInMinutes?: number };

/** Current lock state for an org, if any. */
async function lockedFor(domain: string): Promise<number | null> {
  const res = await pool().query<{ mins: number }>(
    `SELECT ceil(extract(epoch FROM (locked_until - now())) / 60)::int AS mins
     FROM observer_attempt WHERE org = $1 AND locked_until > now()`,
    [domain],
  );
  return res.rows[0]?.mins ?? null;
}

async function recordFailure(domain: string): Promise<void> {
  await pool().query(
    `INSERT INTO observer_attempt (org, fails) VALUES ($1, 1)
     ON CONFLICT (org) DO UPDATE
       SET fails = observer_attempt.fails + 1,
           locked_until = CASE
             WHEN observer_attempt.fails + 1 >= $2 THEN now() + ($3 || ' minutes')::interval
             ELSE observer_attempt.locked_until END`,
    [domain, MAX_FAILS, String(LOCK_MINUTES)],
  );
}

async function clearFailures(domain: string): Promise<void> {
  await pool().query(
    `INSERT INTO observer_attempt (org, fails, locked_until) VALUES ($1, 0, NULL)
     ON CONFLICT (org) DO UPDATE SET fails = 0, locked_until = NULL`,
    [domain],
  );
}

/**
 * Check a PIN for an org.
 *
 * The lock is tested BEFORE the PIN, and a correct PIN during a lock is still
 * refused — otherwise the lock would only inconvenience someone who already
 * knows the code, which is precisely backwards.
 */
export async function verifyPin(org: string, pin: string): Promise<PinResult> {
  const domain = org.trim().toLowerCase();
  const known = observerOrgs().find((o) => o.domain === domain);
  if (!known) return { ok: false, reason: "unknown_org" };

  const mins = await lockedFor(domain);
  if (mins !== null) return { ok: false, reason: "locked", retryInMinutes: Math.max(1, mins) };

  if (!sameSecret(pin.trim(), known.pin)) {
    await recordFailure(domain);
    return { ok: false, reason: "wrong_pin" };
  }
  await clearFailures(domain);
  return { ok: true, domain };
}

/**
 * The app_user row an observer session runs as.
 *
 * One per org, owning nothing — which is what makes every write policy reject
 * it without any route having to remember. Created on first successful PIN
 * rather than seeded, so adding an org to OBSERVER_PINS is the only step.
 *
 * Same upsert shape as getOrCreateUser in lib/db.ts, but it must never call
 * that helper: getOrCreateUser assigns 'member', which would quietly turn an
 * observer into a writer.
 */
export async function ensureObserverUser(
  domain: string,
): Promise<{ id: string; email: string; org: string }> {
  const email = `observer@${domain}`;
  const res = await pool().query<{ id: string }>(
    `INSERT INTO app_user (email, name, role, org)
     VALUES ($1, $2, 'observer', $3)
     ON CONFLICT (email) DO UPDATE
       SET role = 'observer', org = EXCLUDED.org, name = EXCLUDED.name
     RETURNING id`,
    [email, `${domain} observer`, domain],
  );
  return { id: res.rows[0].id, email, org: domain };
}

/** How long an observer session lasts before the PIN is needed again. */
export const OBSERVER_SESSION_MS = 8 * 60 * 60 * 1000;

/**
 * Is an observer session over?
 *
 * One function, used by BOTH the jwt callback and getAppSession, and that is the
 * point rather than tidiness. When the expiry lived only in getAppSession, the
 * raw Auth.js session still considered the cookie valid — so pages trusting
 * auth() and pages trusting getAppSession disagreed about whether you were
 * signed in, and redirected at each other until the browser gave up with
 * ERR_TOO_MANY_REDIRECTS. A session may only be over in one place.
 *
 * A missing deadline on an observer token counts as expired: a token minted
 * before this existed cannot be trusted to end on its own.
 */
export function observerExpired(
  role: string | undefined,
  observerUntil: number | null | undefined,
  now = Date.now(),
): boolean {
  if (role !== "observer") return false;
  if (!observerUntil) return true;
  return now > observerUntil;
}
