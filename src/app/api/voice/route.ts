import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, requireWriter, AuthError, ReadOnlyError } from "@/lib/session";
import { getVoice, setVoice } from "@/lib/voice";

// GET  /api/voice -> the caller's writing voice
// PUT  /api/voice -> update it (own-only; scoped by session, not by a body field)

function fail(err: unknown): NextResponse {
  if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  // A read-only (observer) session. RLS would refuse the write anyway;
  // this says so plainly instead of returning an empty success.
  if (err instanceof ReadOnlyError)
    return NextResponse.json({ error: "read_only" }, { status: 403 });
  if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
  console.error("voice route error:", err);
  return NextResponse.json({ error: "server_error" }, { status: 500 });
}

const schema = z.object({
  signoff: z.string().trim().max(200).nullish(),
  samples: z.string().trim().max(8000).nullish(),
});

export async function GET(): Promise<NextResponse> {
  try {
    const session = await requireSession();
    return NextResponse.json({ voice: await getVoice(session.userId) });
  } catch (err) {
    return fail(err);
  }
}

export async function PUT(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const input = schema.parse(await req.json());
    const voice = await setVoice(session, {
      signoff: input.signoff ?? null,
      samples: input.samples ?? null,
    });
    return NextResponse.json({ voice });
  } catch (err) {
    return fail(err);
  }
}
