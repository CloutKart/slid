import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, resolveViewOwner, AuthError } from "@/lib/session";
import { listAiGroups } from "@/lib/ai-log";

// GET /api/ai-log?owner=…&before=… — what braincell did on the viewed board,
// grouped by the card it happened to.
//
// Follows the board being viewed, like /api/analytics, so a founder or an
// observer reads the log of the board in front of them. RLS decides what comes
// back: asking for a board you may not read returns nothing rather than an
// error, which is the same shape every other read in the app has.

const schema = z
  .object({
    owner: z.guid().optional(),
    // Cursor rather than offset: the log grows at the head, and an offset would
    // start skipping entries the moment anything new is written mid-scroll.
    // It points at a GROUP's most recent action, not at a row.
    before: z.iso.datetime().optional(),
  })
  .strict();

export async function GET(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const q = schema.parse(Object.fromEntries(new URL(req.url).searchParams));
    const owner = resolveViewOwner(session, q.owner ?? null);
    const groups = await listAiGroups(session, owner, 25, q.before ?? null);
    return NextResponse.json({ groups });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
    console.error("ai-log route error:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
