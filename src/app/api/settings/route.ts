import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, requireWriter, AuthError, ReadOnlyError } from "@/lib/session";
import { setAutoMove } from "@/lib/queries";

// PATCH /api/settings — the caller's own preferences. Own-only by construction:
// setAutoMove writes to the row named by the session, so there is nothing to
// scope and no owner parameter to get wrong.

const schema = z.object({ autoMove: z.boolean() });

export async function PATCH(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const { autoMove } = schema.parse(await req.json());
    const saved = await setAutoMove(session, autoMove);
    return NextResponse.json({ autoMove: saved });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (err instanceof ReadOnlyError)
      return NextResponse.json({ error: "read_only" }, { status: 403 });
    if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
    console.error("settings route error:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
