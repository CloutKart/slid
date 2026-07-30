import { auth } from "@/lib/auth";
import type { Identity } from "@/lib/db";

export type AppSession = {
  userId: string;
  role: "founder" | "member";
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
  if (session.orgReadAcross) return requestedOwnerId;
  return session.userId;
}

/** Thrown for auth failures so route handlers can map to a 401/403. */
export class AuthError extends Error {}
