import { NextResponse } from "next/server";
import { requireSession, resolveViewOwner, AuthError } from "@/lib/session";
import { getBoard, listTeam } from "@/lib/queries";
import { contactsToCsv, exportFilename } from "@/lib/csv-export";

// GET /api/export?owner=<id> — the viewed board as a CSV download.
//
// No separate permission model: it resolves the owner exactly the way the board
// page does and reads through getBoard, so RLS decides what comes out. Asking
// for a board you cannot read yields an empty file, never someone else's rows.

export async function GET(req: Request): Promise<Response> {
  try {
    const session = await requireSession();
    const owner = resolveViewOwner(session, new URL(req.url).searchParams.get("owner"));
    const contacts = await getBoard(session, owner);

    // Name the file after whoever's board it is, so exporting several boards in
    // a row doesn't produce a folder of identically-named downloads.
    let ownerName = session.name ?? null;
    if (owner !== session.userId) {
      const team = await listTeam(session);
      ownerName = team.find((m) => m.id === owner)?.name ?? "board";
    }

    return new Response(contactsToCsv(contacts), {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${exportFilename(ownerName)}"`,
        // Never let a proxy or the browser hold on to someone's pipeline.
        "cache-control": "no-store, private",
      },
    });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    console.error("export error:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
