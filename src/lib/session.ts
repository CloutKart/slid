import { auth } from "@/lib/auth";
import type { Identity } from "@/lib/db";

export type AppSession = {
  userId: string;
  role: "founder" | "member";
  name?: string | null;
  email?: string | null;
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
 * Which board the caller is allowed to view. Members are always forced to their
 * own board; founders may view any owner's board (default: their own). The
 * client-supplied owner id is never trusted for members.
 */
export function resolveViewOwner(
  session: AppSession,
  requestedOwnerId?: string | null,
): string {
  if (session.role === "founder" && requestedOwnerId) return requestedOwnerId;
  return session.userId;
}

/** Thrown for auth failures so route handlers can map to a 401/403. */
export class AuthError extends Error {}
