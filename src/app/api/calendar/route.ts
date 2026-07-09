import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, AuthError } from "@/lib/session";
import { ownsContact } from "@/lib/ai-store";
import { getEmailAccount } from "@/lib/email-account";
import { scheduleMeeting } from "@/lib/queries";
import { createCalendarEvent } from "@/lib/calendar";
import type { Identity } from "@/lib/db";

// POST /api/calendar — create a Google Calendar event. Only ever called after
// the user taps "add to calendar" (confirm-before-action); also records the
// meeting on the card so it feeds Today + the pre-meeting brief.

const schema = z.object({
  contactId: z.uuid(),
  title: z.string().trim().min(1).max(300),
  startISO: z.iso.datetime(),
  durationMinutes: z.number().int().min(5).max(480).optional(),
  attendeeEmail: z.email().nullish(),
  description: z.string().max(2000).optional(),
});

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const input = schema.parse(await req.json());
    if (!(await ownsContact(session, input.contactId))) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }

    const id: Identity = { userId: session.userId, role: session.role };
    const account = await getEmailAccount(id);
    if (!account?.refreshToken) {
      return NextResponse.json({ error: "not_connected" }, { status: 400 });
    }

    const event = await createCalendarEvent(account.refreshToken, {
      title: input.title,
      startISO: input.startISO,
      durationMinutes: input.durationMinutes,
      description: input.description,
      attendeeEmail: input.attendeeEmail ?? null,
    });
    const contact = await scheduleMeeting(session, input.contactId, new Date(input.startISO));
    return NextResponse.json({ event, contact });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
    console.error("calendar route error:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
