import { NextResponse } from "next/server";
import { requireSession, requireWriter, AuthError, ReadOnlyError } from "@/lib/session";
import { sendPushToOwner } from "@/lib/push";

// POST /api/push/test — send a test notification to every device the caller
// has registered. Useful to verify VAPID keys + service worker without waiting
// for a Gmail reply.

export async function POST(): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const sent = await sendPushToOwner(session.userId, {
      title: "slid test",
      body: "Browser notifications are working.",
      url: "/",
      tag: "test-push",
    });
    return NextResponse.json({ ok: true, sent });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    // A read-only (observer) session. RLS would refuse the write anyway;
    // this says so plainly instead of returning an empty success.
    if (err instanceof ReadOnlyError)
      return NextResponse.json({ error: "read_only" }, { status: 403 });
    console.error("push test error:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
