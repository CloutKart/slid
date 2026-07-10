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
  // The AI may return a date ("2026-07-29") or a full datetime — accept both.
  startISO: z.string().trim().min(1).max(40),
  durationMinutes: z.number().int().min(5).max(480).optional(),
  attendeeEmail: z.email().nullish(),
  description: z.string().max(2000).optional(),
});

/** Accept a date ("YYYY-MM-DD") or a full ISO datetime; a date-only value
 *  defaults to 10:00 local so the event isn't stuck at midnight. */
function normalizeStart(s: string): Date | null {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
  const d = new Date(dateOnly ? `${s}T10:00:00` : s);
  return isNaN(d.getTime()) ? null : d;
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const input = schema.parse(await req.json());
    if (!(await ownsContact(session, input.contactId))) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }

    const start = normalizeStart(input.startISO);
    if (!start) return NextResponse.json({ error: "invalid_date" }, { status: 400 });

    const id: Identity = { userId: session.userId, role: session.role };
    const account = await getEmailAccount(id);
    if (!account?.refreshToken) {
      return NextResponse.json({ error: "not_connected" }, { status: 400 });
    }

    const event = await createCalendarEvent(account.refreshToken, {
      title: input.title,
      startISO: start.toISOString(),
      durationMinutes: input.durationMinutes,
      description: input.description,
      attendeeEmail: input.attendeeEmail ?? null,
    });
    // Prefer the Meet room; fall back to the event page so "join" always works.
    const contact = await scheduleMeeting(session, input.contactId, start, event.hangoutLink ?? event.htmlLink);
    return NextResponse.json({ event, contact });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
    // Surface the upstream (Google) message so failures are diagnosable — e.g.
    // "Calendar API has not been used in project … or it is disabled", or a
    // missing calendar.events scope.
    console.error("calendar route error:", err);
    const detail = err instanceof Error ? err.message : "server_error";
    return NextResponse.json({ error: "calendar_failed", detail }, { status: 502 });
  }
}
