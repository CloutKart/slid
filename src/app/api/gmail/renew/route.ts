import { NextResponse } from "next/server";
import { renewAllWatches } from "@/lib/email-account";
import { constantTimeEquals } from "@/lib/crypto";

// GET /api/gmail/renew — daily Vercel Cron (see vercel.json). Re-registers every
// connected mailbox's Gmail watch, which otherwise expires within 7 days and
// silently stops reply delivery.
//
// Auth: guarded by CRON_SECRET. Vercel automatically sends
// `Authorization: Bearer $CRON_SECRET` on cron invocations when the env var is
// set, so no unauthenticated caller can trigger a renew. Fail closed if unset.

export async function GET(req: Request): Promise<NextResponse> {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "cron_not_configured" }, { status: 503 });
  }
  if (!constantTimeEquals(req.headers.get("authorization"), `Bearer ${secret}`)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const topic = process.env.GMAIL_PUBSUB_TOPIC;
  if (!topic) return NextResponse.json({ error: "pubsub_topic_unset" }, { status: 500 });

  try {
    const summary = await renewAllWatches(topic);
    console.log(`[gmail/renew] renewed=${summary.renewed} failed=${summary.failed} total=${summary.total}`);
    return NextResponse.json(summary);
  } catch (err) {
    console.error("gmail renew error:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
