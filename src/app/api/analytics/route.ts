import { NextResponse } from "next/server";
import { requireSession, resolveViewOwner, AuthError } from "@/lib/session";
import { getAnalytics } from "@/lib/analytics";

export async function GET(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const owner = resolveViewOwner(session, new URL(req.url).searchParams.get("owner"));
    return NextResponse.json({ analytics: await getAnalytics(session, owner) });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    console.error("analytics error:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
