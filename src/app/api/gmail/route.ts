import { NextResponse } from "next/server";
import { requireSession, requireWriter, AuthError, ReadOnlyError } from "@/lib/session";
import { clearWatch, getEmailAccount, setWatchState } from "@/lib/email-account";
import { refreshAccessToken, stopWatch, watchMailbox } from "@/lib/gmail";
import type { Identity } from "@/lib/db";

// Gmail connection control for the signed-in user.
//   GET    -> connection + watch status
//   POST   -> (re)establish the mailbox watch against GMAIL_PUBSUB_TOPIC
//   DELETE -> stop the watch

function fail(err: unknown): NextResponse {
  if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  // A read-only (observer) session. RLS would refuse the write anyway;
  // this says so plainly instead of returning an empty success.
  if (err instanceof ReadOnlyError)
    return NextResponse.json({ error: "read_only" }, { status: 403 });
  console.error("gmail route error:", err);
  return NextResponse.json({ error: "server_error" }, { status: 500 });
}

function watching(expiration: string | null): boolean {
  return !!expiration && new Date(expiration).getTime() > Date.now();
}

export async function GET(): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const id: Identity = { userId: session.userId, role: session.role };
    const account = await getEmailAccount(id);
    return NextResponse.json({
      connected: !!account?.refreshToken,
      email: account?.email ?? null,
      watching: watching(account?.watchExpiration ?? null),
      expiration: account?.watchExpiration ?? null,
    });
  } catch (err) {
    return fail(err);
  }
}

export async function POST(): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const topic = process.env.GMAIL_PUBSUB_TOPIC;
    if (!topic) return NextResponse.json({ error: "pubsub_topic_unset" }, { status: 400 });

    const id: Identity = { userId: session.userId, role: session.role };
    const account = await getEmailAccount(id);
    if (!account?.refreshToken) {
      return NextResponse.json({ error: "not_connected" }, { status: 400 });
    }

    const accessToken = await refreshAccessToken(account.refreshToken);
    const result = await watchMailbox(accessToken, topic);
    const expiration = result.expiration
      ? new Date(Number(result.expiration)).toISOString()
      : null;
    await setWatchState(id, { historyId: result.historyId, watchExpiration: expiration });
    return NextResponse.json({ connected: true, watching: true, expiration });
  } catch (err) {
    return fail(err);
  }
}

export async function DELETE(): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const id: Identity = { userId: session.userId, role: session.role };
    const account = await getEmailAccount(id);
    if (account?.refreshToken) {
      const accessToken = await refreshAccessToken(account.refreshToken);
      await stopWatch(accessToken).catch(() => {});
      await clearWatch(id);
    }
    return NextResponse.json({ watching: false });
  } catch (err) {
    return fail(err);
  }
}
