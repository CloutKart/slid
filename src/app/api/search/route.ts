import { NextResponse } from "next/server";
import { requireSession, resolveViewOwner, AuthError } from "@/lib/session";
import { search } from "@/lib/search";

export async function GET(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const url = new URL(req.url);
    const owner = resolveViewOwner(session, url.searchParams.get("owner"));
    const q = url.searchParams.get("q") ?? "";
    return NextResponse.json({ hits: await search(session, owner, q) });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    console.error("search error:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
