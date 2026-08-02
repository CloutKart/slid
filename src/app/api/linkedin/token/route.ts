import { NextResponse } from "next/server";
import { requireSession, requireWriter, AuthError, ReadOnlyError } from "@/lib/session";
import { ensureIngestToken, rotateIngestToken } from "@/lib/linkedin";

// GET  -> the caller's ingest token (created on first read)
// POST -> rotate it (invalidates the old one)
// Used by the "LinkedIn capture" settings panel to configure the extension.

function fail(err: unknown): NextResponse {
  if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  // A read-only (observer) session. RLS would refuse the write anyway;
  // this says so plainly instead of returning an empty success.
  if (err instanceof ReadOnlyError)
    return NextResponse.json({ error: "read_only" }, { status: 403 });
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
    requireWriter(session);
    return NextResponse.json({ token: await rotateIngestToken(session) });
  } catch (err) {
    return fail(err);
  }
}
