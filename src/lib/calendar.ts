import { refreshAccessToken } from "@/lib/gmail";

// Google Calendar event creation. Uses the SAME stored Google refresh token as
// Gmail (calendar.events scope is added to the login consent). WRITE-only helper,
// and only ever called after the user taps "add to calendar" — never silently.

export type CalendarEventInput = {
  title: string;
  startISO: string;
  durationMinutes?: number;
  description?: string;
  attendeeEmail?: string | null;
};

export async function createCalendarEvent(
  refreshToken: string,
  input: CalendarEventInput,
): Promise<{ id: string; htmlLink: string; hangoutLink: string | null }> {
  const accessToken = await refreshAccessToken(refreshToken);
  const start = new Date(input.startISO);
  const end = new Date(start.getTime() + (input.durationMinutes ?? 30) * 60_000);
  const body: Record<string, unknown> = {
    summary: input.title,
    description: input.description,
    start: { dateTime: start.toISOString() },
    end: { dateTime: end.toISOString() },
    // Ask Google to mint a Meet room so the card gets a one-click join link.
    conferenceData: {
      createRequest: {
        requestId: `slid-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        conferenceSolutionKey: { type: "hangoutsMeet" },
      },
    },
  };
  if (input.attendeeEmail) body.attendees = [{ email: input.attendeeEmail }];

  const res = await fetch(
    "https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=none&conferenceDataVersion=1",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  if (!res.ok) throw new Error(`calendar insert ${res.status}: ${await res.text()}`);
  const json = (await res.json()) as { id: string; htmlLink: string; hangoutLink?: string };
  return { id: json.id, htmlLink: json.htmlLink, hangoutLink: json.hangoutLink ?? null };
}
