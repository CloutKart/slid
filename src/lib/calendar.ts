import { refreshAccessToken } from "@/lib/gmail";

// Google Calendar event writes. Uses the SAME stored Google refresh token as
// Gmail (calendar.events scope is added to the login consent). Every call here
// is user-initiated — "add to calendar", a reschedule, or clearing a meeting —
// never silently.
//
// The event id is persisted on the card (contact.google_event_id) so a later
// reschedule PATCHes the real event rather than creating a second one and
// leaving the first stranded at the old time.

const CAL_BASE = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

export type CalendarEventInput = {
  title: string;
  startISO: string;
  durationMinutes?: number;
  description?: string;
  attendeeEmail?: string | null;
};

export type CalendarEvent = { id: string; htmlLink: string; hangoutLink: string | null };

/** Shared body shape for insert + patch. */
function eventBody(input: CalendarEventInput, withConference: boolean): Record<string, unknown> {
  const start = new Date(input.startISO);
  const end = new Date(start.getTime() + (input.durationMinutes ?? 30) * 60_000);
  const body: Record<string, unknown> = {
    summary: input.title,
    description: input.description,
    start: { dateTime: start.toISOString() },
    end: { dateTime: end.toISOString() },
  };
  if (withConference) {
    // Ask Google to mint a Meet room so the card gets a one-click join link.
    body.conferenceData = {
      createRequest: {
        requestId: `slid-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        conferenceSolutionKey: { type: "hangoutsMeet" },
      },
    };
  }
  if (input.attendeeEmail) body.attendees = [{ email: input.attendeeEmail }];
  return body;
}

async function readEvent(res: Response, what: string): Promise<CalendarEvent> {
  if (!res.ok) throw new Error(`calendar ${what} ${res.status}: ${await res.text()}`);
  const json = (await res.json()) as { id: string; htmlLink: string; hangoutLink?: string };
  return { id: json.id, htmlLink: json.htmlLink, hangoutLink: json.hangoutLink ?? null };
}

export async function createCalendarEvent(
  refreshToken: string,
  input: CalendarEventInput,
): Promise<CalendarEvent> {
  const accessToken = await refreshAccessToken(refreshToken);
  const res = await fetch(`${CAL_BASE}?sendUpdates=none&conferenceDataVersion=1`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
    body: JSON.stringify(eventBody(input, true)),
  });
  return readEvent(res, "insert");
}

/**
 * Move an existing event. The Meet room is left alone — re-sending a
 * createRequest would mint a second conference — so the card's join link stays
 * valid across a reschedule.
 */
export async function updateCalendarEvent(
  refreshToken: string,
  eventId: string,
  input: CalendarEventInput,
): Promise<CalendarEvent> {
  const accessToken = await refreshAccessToken(refreshToken);
  const res = await fetch(
    `${CAL_BASE}/${encodeURIComponent(eventId)}?sendUpdates=none&conferenceDataVersion=1`,
    {
      method: "PATCH",
      headers: { Authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify(eventBody(input, false)),
    },
  );
  return readEvent(res, "patch");
}

/**
 * Delete an event when the user clears the meeting. A 404/410 means it's already
 * gone (deleted from Google's UI), which is success as far as we're concerned.
 * Returns false if the delete genuinely failed — the caller still clears the
 * card, since a stuck Calendar event must not block the local action.
 */
export async function deleteCalendarEvent(refreshToken: string, eventId: string): Promise<boolean> {
  const accessToken = await refreshAccessToken(refreshToken);
  const res = await fetch(`${CAL_BASE}/${encodeURIComponent(eventId)}?sendUpdates=none`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return res.ok || res.status === 404 || res.status === 410;
}
