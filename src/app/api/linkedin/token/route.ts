import { NextResponse } from "next/server";
import { requireSession, AuthError } from "@/lib/session";
import { ensureIngestToken, rotateIngestToken } from "@/lib/linkedin";

// GET  -> the caller's ingest token (created on first read)
// POST -> rotate it (invalidates the old one)
// Used by the "LinkedIn capture" settings panel to configure the extension.

function fail(err: unknown): NextResponse {
  if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  console.error("linkedin token error:", err);
  return NextResponse.json({ error: "server_error" }, { status: 500 });
}

export async function GET(): Promise<NextResponse> {
  try {
    const session = await requireSession();
    return NextResponse.json({ token: await ensureIngestToken(session) });
  } catch (err) {
    return fail(err);
  }
}

export async function POST(): Promise<NextResponse> {
  try {
    const session = await requireSession();
    return NextResponse.json({ token: await rotateIngestToken(session) });
  } catch (err) {
    return fail(err);
  }
}
