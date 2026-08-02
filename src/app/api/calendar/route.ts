import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, requireWriter, AuthError, ReadOnlyError } from "@/lib/session";
import { ownsContact } from "@/lib/ai-store";
import { getEmailAccount } from "@/lib/email-account";
import { getCalendarEventId, scheduleMeeting } from "@/lib/queries";
import { createCalendarEvent, deleteCalendarEvent, updateCalendarEvent } from "@/lib/calendar";
import type { Identity } from "@/lib/db";

// POST   /api/calendar — create (or, when the card already has one, move) a
//        Google Calendar event. Only ever called after the user taps "add to
//        calendar" / "reschedule" (confirm-before-action); also records the
//        meeting on the card so it feeds Today + the pre-meeting brief.
// DELETE /api/calendar?contactId= — clear the meeting and delete the event.
//
// Reusing the stored event id matters: creating a fresh event on every
// reschedule would leave the original stranded at the old time while the card's
// join link pointed at whichever one was newest.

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
 *  defaults to 10:00 so the event isn't stuck at midnight. Note that "10:00" is
 *  the SERVER's zone (UTC on Vercel) — both UI callers resolve the wall-clock
 *  time themselves (`localFromProposed` / the CalendarPicker) and send a full
 *  ISO instant, so this branch is a fallback for direct API use only. */
function normalizeStart(s: string): Date | null {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
  const d = new Date(dateOnly ? `${s}T10:00:00` : s);
  return isNaN(d.getTime()) ? null : d;
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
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

    const details = {
      title: input.title,
      startISO: start.toISOString(),
      durationMinutes: input.durationMinutes,
      description: input.description,
      attendeeEmail: input.attendeeEmail ?? null,
    };

    // Move the card's existing event if it has one; only create when it doesn't.
    // If the stored event has since been deleted in Google's UI the PATCH 404s,
    // so fall back to creating a fresh one rather than failing the reschedule.
    const existingId = await getCalendarEventId(session, input.contactId);
    let event;
    if (existingId) {
      event = await updateCalendarEvent(account.refreshToken, existingId, details).catch((err) => {
        console.error("calendar patch failed, creating a new event:", err);
        return null;
      });
    }
    event ??= await createCalendarEvent(account.refreshToken, details);

    // Prefer the Meet room; fall back to the event page so "join" always works.
    const contact = await scheduleMeeting(
      session,
      input.contactId,
      start,
      event.hangoutLink ?? event.htmlLink,
      event.id,
    );
    return NextResponse.json({ event, contact });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    // A read-only (observer) session. RLS would refuse the write anyway;
    // this says so plainly instead of returning an empty success.
    if (err instanceof ReadOnlyError)
      return NextResponse.json({ error: "read_only" }, { status: 403 });
    if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
    // Surface the upstream (Google) message so failures are diagnosable — e.g.
    // "Calendar API has not been used in project … or it is disabled", or a
    // missing calendar.events scope.
    console.error("calendar route error:", err);
    const detail = err instanceof Error ? err.message : "server_error";
    return NextResponse.json({ error: "calendar_failed", detail }, { status: 502 });
  }
}

/**
 * Clear the meeting: delete the Google event, then wipe the card's meeting
 * fields. The local clear happens even if the delete fails — a Calendar error
 * must not leave the user unable to clear their own card — but we report it so
 * the UI can say the event may still be on their calendar.
 */
export async function DELETE(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const contactId = z.uuid().parse(new URL(req.url).searchParams.get("contactId"));
    if (!(await ownsContact(session, contactId))) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }

    const eventId = await getCalendarEventId(session, contactId);
    let eventDeleted = true;
    if (eventId) {
      const id: Identity = { userId: session.userId, role: session.role };
      const account = await getEmailAccount(id);
      eventDeleted = account?.refreshToken
        ? await deleteCalendarEvent(account.refreshToken, eventId).catch((err) => {
            console.error("calendar delete failed:", err);
            return false;
          })
        : false;
    }

    const contact = await scheduleMeeting(session, contactId, null);
    return NextResponse.json({ contact, eventDeleted });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
    console.error("calendar clear error:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
