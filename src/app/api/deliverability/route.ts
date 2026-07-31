import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, AuthError } from "@/lib/session";
import { bounceStats, getEmailAccount, getWarmupState, sentLast24h, setWarmupState } from "@/lib/email-account";
import { checkDomainAuth } from "@/lib/dns-auth";
import { bounceLevel, dailyCapFor, volumeStatus, warmupDay, warmupLabel, DEFAULT_PLATEAU } from "@/lib/deliverability";
import type { Identity } from "@/lib/db";

// GET  /api/deliverability — everything that bears on the sending domain's
//      reputation: DNS authentication, where warmup has got to, volume through
//      the mailbox in the last 24h, and the bounce rate.
// PUT  /api/deliverability — record when warmup started / the steady ceiling.
//
// Strictly own-mailbox: this reads email_account, which is own-only at the RLS
// level with no founder or org-peer override (a colleague's pipeline is
// oversight; their mailbox is not). So there is no `owner` parameter here,
// unlike the board and analytics routes.
//
// Everything returned is ADVISORY. Nothing in the app blocks a send on it.

function fail(err: unknown): NextResponse {
  if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
  console.error("deliverability route error:", err);
  return NextResponse.json({ error: "server_error" }, { status: 500 });
}

export async function GET(): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const id: Identity = { userId: session.userId, role: session.role };

    const account = await getEmailAccount(id);
    if (!account?.email) {
      return NextResponse.json({ connected: false });
    }

    const [warmup, sent, bounces] = await Promise.all([
      getWarmupState(id),
      sentLast24h(id),
      bounceStats(id),
    ]);

    const plateau = warmup.plateau ?? DEFAULT_PLATEAU;
    const now = Date.now();
    const cap = dailyCapFor(warmup.warmupStartedAt, now, plateau);

    // DNS is a network call and the slowest part; a failure here must not take
    // the whole panel down, since the volume numbers are useful on their own.
    const domain = account.email.slice(account.email.lastIndexOf("@") + 1);
    const auth = await checkDomainAuth(domain).catch((err) => {
      console.error("dns auth check failed:", err);
      return null;
    });

    return NextResponse.json({
      connected: true,
      mailbox: account.email,
      domain,
      auth,
      warmup: {
        startedAt: warmup.warmupStartedAt,
        plateau,
        cap,
        // Computed here rather than in the view: the day number depends on the
        // current time, and deriving it during render is an impure read.
        day: warmupDay(warmup.warmupStartedAt, now),
        label: warmupLabel(warmup.warmupStartedAt, now, plateau),
      },
      volume: volumeStatus(sent, cap),
      bounces: { ...bounces, ...bounceLevel(bounces.bounced, bounces.sent) },
    });
  } catch (err) {
    return fail(err);
  }
}

const putSchema = z.object({
  warmupStartedAt: z.iso.datetime().nullable(),
  plateau: z.number().int().min(1).max(2000).nullable(),
});

export async function PUT(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const input = putSchema.parse(await req.json());
    await setWarmupState(
      { userId: session.userId, role: session.role },
      { warmupStartedAt: input.warmupStartedAt, plateau: input.plateau },
    );
    return NextResponse.json({ ok: true });
  } catch (err) {
    return fail(err);
  }
}
