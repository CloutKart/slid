import { NextResponse } from "next/server";
import { requireSession, requireWriter, AuthError, ReadOnlyError } from "@/lib/session";
import { sweepAutoMoves } from "@/lib/ai-enrich";

// POST /api/auto-move — apply every stage suggestion already on the caller's
// board.
//
// Called by the board on load rather than from the page render: a server
// component can be re-rendered, prefetched or streamed, and a page that writes
// as a side effect of being looked at is a page that writes at times nobody
// intended. A client calling it once per mount is explicit about when it runs.
//
// Own-board only — sweepAutoMoves reads and writes through the session, so RLS
// scopes it and there is no owner parameter to get wrong. A no-op when the
// setting is off.

export async function POST(): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const moved = await sweepAutoMoves(session);
    return NextResponse.json({ moved });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (err instanceof ReadOnlyError)
      return NextResponse.json({ error: "read_only" }, { status: 403 });
    console.error("auto-move sweep failed:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
