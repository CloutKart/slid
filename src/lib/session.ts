import { auth } from "@/lib/auth";
import type { Identity } from "@/lib/db";

export type AppSession = {
  userId: string;
  /** `observer` is a PIN-gated read-only identity that owns no rows — see
   *  lib/observer.ts and app_can_observe() in db/schema.sql. */
  role: "founder" | "member" | "observer";
  name?: string | null;
  email?: string | null;
  /** The caller's organisation (their email domain). */
  org?: string | null;
  /** Whether that org has intra-org read-across enabled. A UI/routing hint only:
   *  the real check is the app_can_read_peer() RLS policy, which reads the DB and
   *  cannot be influenced by anything the app layer claims. */
  orgReadAcross?: boolean;
};

/** The current app session, or null if unauthenticated / not yet provisioned. */
export async function getAppSession(): Promise<AppSession | null> {
  const session = await auth();
  if (!session?.user?.id) return null;
  // An observer session carries its own deadline, enforced here rather than by
  // cookie expiry: the cookie's lifetime is a promise the client keeps, this is
  // one the server keeps. Past it, the PIN is required again.
  const until = session.user.observerUntil;
  if (session.user.role === "observer" && (!until || Date.now() > until)) return null;
  return {
    userId: session.user.id,
    role: session.user.role,
    name: session.user.name,
    email: session.user.email,
    org: session.user.org,
    orgReadAcross: session.user.orgReadAcross,
  };
}

export async function requireSession(): Promise<AppSession> {
  const session = await getAppSession();
  if (!session) throw new AuthError("UNAUTHENTICATED");
  return session;
}

export function identity(session: AppSession): Identity {
  return { userId: session.userId, role: session.role };
}

/**
 * Which board the caller is asking to view.
 *
 * Founders may name any owner. Members of an org with read-across may name one
 * too — RLS then decides whether they actually get rows, so naming someone
 * outside their org yields an empty board rather than a leak. Everyone else is
 * pinned to their own board, as before.
 *
 * This is routing, not authorization: it decides which id we pass to the query
 * layer, and `contact_read` / `app_can_read_peer` decide what comes back.
 */
export function resolveViewOwner(
  session: AppSession,
  requestedOwnerId?: string | null,
): string {
  if (!requestedOwnerId) return session.userId;
  if (session.role === "founder") return requestedOwnerId;
  // An observer exists to look at other people's boards; naming one is the
  // whole point. app_can_observe() then decides whether rows come back, so a
  // request for someone in the other org yields an empty board, not a leak.
  if (session.role === "observer") return requestedOwnerId;
  if (session.orgReadAcross) return requestedOwnerId;
  return session.userId;
}

/**
 * Refuse a mutating request from a read-only session.
 *
 * Belt to the database's braces. RLS already rejects every observer write —
 * they own no rows, so no write policy can match — but that failure surfaces as
 * "0 rows updated", which reads like a bug. This turns it into an honest 403 at
 * the edge, and documents the intent at the top of each handler.
 */
export function requireWriter(session: AppSession): void {
  if (session.role === "observer") throw new ReadOnlyError("READ_ONLY");
}

/** Thrown when a read-only session attempts a write. Maps to 403. */
export class ReadOnlyError extends Error {}

/** Thrown for auth failures so route handlers can map to a 401/403. */
export class AuthError extends Error {}
