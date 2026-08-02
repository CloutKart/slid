import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, requireWriter, AuthError, ReadOnlyError } from "@/lib/session";
import { countSubscriptions, deleteSubscription, publicKey, pushEnabled, saveSubscription } from "@/lib/push";
import type { Identity } from "@/lib/db";

// Web Push subscription management for the signed-in user.
//   GET    -> { enabled, publicKey, subscriptions }  (client needs the VAPID key)
//   POST   -> register this browser's subscription
//   DELETE -> unregister an endpoint

function fail(err: unknown): NextResponse {
  if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  // A read-only (observer) session. RLS would refuse the write anyway;
  // this says so plainly instead of returning an empty success.
  if (err instanceof ReadOnlyError)
    return NextResponse.json({ error: "read_only" }, { status: 403 });
  if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
  console.error("push route error:", err);
  return NextResponse.json({ error: "server_error" }, { status: 500 });
}

const subSchema = z.object({
  endpoint: z.string().url().max(2000),
  keys: z.object({ p256dh: z.string().min(1).max(300), auth: z.string().min(1).max(300) }),
});

export async function GET(): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const id: Identity = { userId: session.userId, role: session.role };
    return NextResponse.json({
      enabled: pushEnabled(),
      publicKey: publicKey(),
      subscriptions: pushEnabled() ? await countSubscriptions(id) : 0,
    });
  } catch (err) {
    return fail(err);
  }
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    if (!pushEnabled()) return NextResponse.json({ error: "push_not_configured" }, { status: 503 });
    const sub = subSchema.parse(await req.json());
    await saveSubscription({ userId: session.userId, role: session.role }, sub);
    return NextResponse.json({ ok: true }, { status: 201 });
  } catch (err) {
    return fail(err);
  }
}

export async function DELETE(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const endpoint = z.string().url().parse(new URL(req.url).searchParams.get("endpoint"));
    await deleteSubscription({ userId: session.userId, role: session.role }, endpoint);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return fail(err);
  }
}
