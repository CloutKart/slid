import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, AuthError } from "@/lib/session";
import { getContactJournal } from "@/lib/queries";

export async function GET(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const contactId = z.uuid().parse(new URL(req.url).searchParams.get("contactId"));
    const events = await getContactJournal(session, contactId);
    return NextResponse.json({ events });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
    console.error(err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
