import { NextResponse } from "next/server";
import { requireSession, resolveViewOwner, AuthError } from "@/lib/session";
import { search, searchStructured } from "@/lib/search";
import { aiEnabled, nlSearchFilter } from "@/lib/ai";

// Keyword search runs first so single-term lookups ("Marcus", "pricing") stay
// instant. Only when a multi-word phrase finds nothing — the signature of a
// natural-language query like "people waiting for pricing" or "replied
// yesterday" — AND the client opts in with ?ai=1 do we spend an AI call to
// parse it into a structured filter. The opt-in matters: the palette fires a
// request per keystroke, and every prefix of an NL query is a zero-hit phrase —
// without the gate, typing one query burned ~10 AI parses. The palette sends
// ai=1 only once the query has settled.
// Any AI failure silently keeps the keyword result: search never regresses.

export async function GET(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const url = new URL(req.url);
    const owner = resolveViewOwner(session, url.searchParams.get("owner"));
    const q = url.searchParams.get("q") ?? "";

    let hits = await search(session, owner, q);
    const isPhrase = q.trim().split(/\s+/).length >= 2;
    const aiOptIn = url.searchParams.get("ai") === "1";
    if (hits.length === 0 && isPhrase && aiOptIn && aiEnabled()) {
      const filter = await nlSearchFilter(q).catch(() => null);
      if (filter) hits = await searchStructured(session, owner, filter);
    }
    return NextResponse.json({ hits });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    console.error("search error:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
