import { NextResponse } from "next/server";
import { sendDailyDigests } from "@/lib/digest";
import { constantTimeEquals } from "@/lib/crypto";

// GET /api/cron/digest — the morning nudge (see vercel.json). Pushes each user a
// one-line summary of what needs them today, so a lead can't quietly go cold
// while the tab is closed.
//
// Auth: CRON_SECRET, same posture as /api/gmail/renew. Vercel automatically sends
// `Authorization: Bearer $CRON_SECRET` on cron runs. Fails closed if unset.

export async function GET(req: Request): Promise<NextResponse> {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "cron_not_configured" }, { status: 503 });
  if (!constantTimeEquals(req.headers.get("authorization"), `Bearer ${secret}`)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const results = await sendDailyDigests();
    const pushed = results.reduce((n, r) => n + r.pushed, 0);
    console.log(`[cron/digest] users=${results.length} notifications_pushed=${pushed}`);
    return NextResponse.json({
      users: results.length,
      pushed,
      results: results.map((r) => ({ email: r.email, counts: r.counts, pushed: r.pushed })),
    });
  } catch (err) {
    console.error("digest cron error:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
