import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, requireWriter, resolveViewOwner, AuthError, ReadOnlyError } from "@/lib/session";
import { bounceStats, getEmailAccount, getWarmupState, sentLast24h, setWarmupState } from "@/lib/email-account";
import { checkDomainAuth } from "@/lib/dns-auth";
import { listTeam } from "@/lib/queries";
import {
  bounceLevel,
  dailyCapFor,
  reputationScore,
  volumeStatus,
  warmupDay,
  warmupLabel,
  DEFAULT_PLATEAU,
} from "@/lib/deliverability";
import type { Identity } from "@/lib/db";

// GET  /api/deliverability — everything that bears on the sending domain's
//      reputation: DNS authentication, where warmup has got to, volume through
//      the mailbox in the last 24h, and the bounce rate.
// PUT  /api/deliverability — record when warmup started / the steady ceiling.
//
// Two scopes, and the difference is a security boundary rather than a
// convenience:
//
//   own      — the caller's own mailbox. Everything, including warmup dates and
//              Gmail watch state, which live on email_account.
//   observed — someone else's board (founder, org peer, or a PIN observer).
//              email_account stays own-only at the RLS level and is NOT read
//              here: a colleague's pipeline is oversight, their mailbox is not,
//              and that table holds their encrypted Gmail tokens.
//
// An observed scope is still worth showing, because most of what decides a
// domain's reputation does not come from the mailbox at all: DNS authentication
// comes from the domain, and volume, bounces and engagement come from
// journal_event, which the viewer can already read. What is genuinely invisible
// — warmup progress and watch health — is reported as unknown rather than
// guessed, and the meter already re-normalises around components with no data.
//
// Everything returned is ADVISORY. Nothing in the app blocks a send on it.

const getSchema = z.object({
  // DNS is cached for an hour in lib/dns-auth. Require an explicit, narrow
  // opt-in before doing a new lookup so normal stats-page visits stay cheap.
  refresh: z.literal("1").optional(),
  // guid, not uuid: z.guid() enforces RFC-4122 version bits, which rejects
  // perfectly valid identifiers that weren't minted by gen_random_uuid() —
  // the seeded fixtures among them. All this needs to guarantee is that a
  // well-formed id reaches SQL rather than something that would raise there.
  owner: z.guid().optional(),
}).strict();

// "unknown" is the observed case: the watch may well be healthy, we simply
// cannot see it from here. Saying "not enabled" instead would be a claim about
// someone else's mailbox that we have no basis for.
type CaptureStatus = "active" | "expired" | "not_enabled" | "unknown";

function captureStatus(watchExpiration: string | null): CaptureStatus {
  if (!watchExpiration) return "not_enabled";
  const expiresAt = Date.parse(watchExpiration);
  return Number.isFinite(expiresAt) && expiresAt > Date.now() ? "active" : "expired";
}

function fail(err: unknown): NextResponse {
  if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  // A read-only (observer) session. RLS would refuse the write anyway;
  // this says so plainly instead of returning an empty success.
  if (err instanceof ReadOnlyError)
    return NextResponse.json({ error: "read_only" }, { status: 403 });
  if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
  console.error("deliverability route error:", err);
  return NextResponse.json({ error: "server_error" }, { status: 500 });
}

export async function GET(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const id: Identity = { userId: session.userId, role: session.role };
    const query = getSchema.parse(Object.fromEntries(new URL(req.url).searchParams));
    const owner = resolveViewOwner(session, query.owner ?? null);
    const own = owner === session.userId;

    // Whose mailbox address (for the domain) and warmup state we may read.
    let mailbox: string | null = null;
    let warmup: { warmupStartedAt: string | null; plateau: number | null } = {
      warmupStartedAt: null,
      plateau: null,
    };
    let capture: CaptureStatus = "unknown";
    let watchExpiration: string | null = null;

    if (own) {
      const account = await getEmailAccount(id);
      if (!account?.email) return NextResponse.json({ connected: false });
      mailbox = account.email;
      warmup = await getWarmupState(id);
      watchExpiration = account.watchExpiration;
      capture = captureStatus(account.watchExpiration);
    } else {
      // The domain comes from the roster, not from their mailbox row. listTeam
      // is already the audited guard for "whose boards may this caller open",
      // so an owner who isn't on it gets nothing — and nothing is read from
      // email_account on this path at all.
      const member = (await listTeam(session)).find((m) => m.id === owner);
      if (!member?.email) return NextResponse.json({ connected: false });
      mailbox = member.email;
    }

    const [sent, bounces] = await Promise.all([sentLast24h(id, owner), bounceStats(id, owner)]);

    const plateau = warmup.plateau ?? DEFAULT_PLATEAU;
    const now = Date.now();
    const cap = dailyCapFor(warmup.warmupStartedAt, now, plateau);

    // DNS is a network call and the slowest part; a failure here must not take
    // the whole panel down, since the volume numbers are useful on their own.
    const domain = mailbox.slice(mailbox.lastIndexOf("@") + 1);
    const auth = await checkDomainAuth(domain, "google", { bypassCache: query.refresh === "1" }).catch((err) => {
      console.error("dns auth check failed:", err);
      return null;
    });

    return NextResponse.json({
      connected: true,
      scope: own ? "own" : "observed",
      // Only ever the caller's OWN connected mailbox. On an observed board the
      // address behind `domain` is their login, not a confirmed mailbox, and
      // reporting it as one would state something we did not check.
      mailbox: own ? mailbox : null,
      domain,
      auth,
      // Sent-mail volume and bounce capture depend on the Gmail watch. Make a
      // stale or missing watch visible next to those otherwise healthy stats.
      capture: { status: capture, expiration: watchExpiration },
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
      reputation: reputationScore({
        auth,
        volume: volumeStatus(sent, cap),
        bounces,
        replied: bounces.replied,
        captureStatus: capture,
      }),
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
    requireWriter(session);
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
