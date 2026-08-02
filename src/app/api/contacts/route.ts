import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, requireWriter, resolveViewOwner, AuthError, ReadOnlyError } from "@/lib/session";
import {
  addContact,
  addEvent,
  deleteContact,
  getBoard,
  logReply,
  markRead,
  moveCard,
  scheduleMeeting,
  setPlacement,
  setTags,
  snoozeCard,
  unsnoozeCard,
  updateContactDetails,
} from "@/lib/queries";

// guid, not uuid, for every id in this app's routes: Zod 4's z.uuid() enforces
// RFC-4122 version bits, so it rejects perfectly well-formed identifiers that
// weren't minted by gen_random_uuid() — every seeded fixture among them. All
// these checks need to guarantee is that a syntactically valid id reaches SQL
// rather than something that would raise there.
const stage = z.enum(["queued", "contacted", "replied", "meeting", "won"]);
const channel = z.enum(["email", "linkedin"]);

const createSchema = z.object({
  name: z.string().trim().min(1).max(200),
  company: z.string().max(200).nullish(),
  role_title: z.string().max(200).nullish(),
  channel,
  hook: z.string().max(1000).nullish(),
  email: z.email().nullish().or(z.literal("")),
  // Zod strips unknown keys rather than erroring, so omitting this silently
  // dropped the URL the add-card modal sends — and the capture extension matches
  // on linkedin_url first, so those cards could never be matched.
  linkedin_url: z.url().max(500).nullish().or(z.literal("")),
});

const patchSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("move"), contactId: z.guid(), toStage: stage }),
  z.object({
    action: z.literal("log"),
    contactId: z.guid(),
    kind: z.enum(["sent", "meeting", "note", "call"]),
    body: z.string().trim().min(1).max(4000),
  }),
  z.object({ action: z.literal("read"), contactId: z.guid() }),
  z.object({ action: z.literal("reply"), contactId: z.guid(), body: z.string().trim().min(1).max(4000) }),
  z.object({ action: z.literal("snooze"), contactId: z.guid(), until: z.iso.datetime() }),
  z.object({ action: z.literal("unsnooze"), contactId: z.guid() }),
  z.object({ action: z.literal("schedule_meeting"), contactId: z.guid(), at: z.iso.datetime().nullable() }),
  z.object({ action: z.literal("tags"), contactId: z.guid(), tags: z.array(z.string().max(40)).max(20) }),
  // Nullable on purpose: clearing a placement back to "not known" has to be
  // possible, or a mis-click becomes a permanent claim about deliverability.
  z.object({
    action: z.literal("placement"),
    contactId: z.guid(),
    placement: z.enum(["inbox", "spam", "promotions"]).nullable(),
  }),
  z.object({
    action: z.literal("update"),
    contactId: z.guid(),
    name: z.string().trim().min(1).max(200).optional(),
    company: z.string().max(200).nullish(),
    role_title: z.string().max(200).nullish(),
    channel: channel.optional(),
    email: z.string().nullish().or(z.literal("")),
    linkedin_url: z.string().max(500).nullish().or(z.literal("")),
    digest: z.string().max(1000).nullish(),
  }),
]);

function fail(err: unknown): NextResponse {
  if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  // A read-only (observer) session. RLS would refuse the write anyway;
  // this says so plainly instead of returning an empty success.
  if (err instanceof ReadOnlyError)
    return NextResponse.json({ error: "read_only" }, { status: 403 });
  if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid", issues: err.issues }, { status: 400 });
  if (err instanceof Error && err.message === "FORBIDDEN") {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  console.error(err);
  return NextResponse.json({ error: "server_error" }, { status: 500 });
}

export async function GET(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const owner = resolveViewOwner(session, new URL(req.url).searchParams.get("owner"));
    const contacts = await getBoard(session, owner);
    return NextResponse.json({ contacts, owner, canWrite: owner === session.userId });
  } catch (err) {
    return fail(err);
  }
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const input = createSchema.parse(await req.json());
    const contact = await addContact(session, input);
    return NextResponse.json({ contact }, { status: 201 });
  } catch (err) {
    return fail(err);
  }
}

export async function PATCH(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const input = patchSchema.parse(await req.json());
    switch (input.action) {
      case "move": {
        const contact = await moveCard(session, input.contactId, input.toStage);
        return contact
          ? NextResponse.json({ contact })
          : NextResponse.json({ error: "not_writable" }, { status: 404 });
      }
      case "log": {
        const event = await addEvent(session, input.contactId, input.kind, input.body);
        return event
          ? NextResponse.json({ event })
          : NextResponse.json({ error: "not_writable" }, { status: 404 });
      }
      case "read": {
        await markRead(session, input.contactId);
        return NextResponse.json({ ok: true });
      }
      case "reply": {
        const contact = await logReply(session, input.contactId, input.body);
        return contact
          ? NextResponse.json({ contact })
          : NextResponse.json({ error: "not_writable" }, { status: 404 });
      }
      case "snooze": {
        const contact = await snoozeCard(session, input.contactId, new Date(input.until));
        return contact
          ? NextResponse.json({ contact })
          : NextResponse.json({ error: "not_writable" }, { status: 404 });
      }
      case "unsnooze": {
        const contact = await unsnoozeCard(session, input.contactId);
        return contact
          ? NextResponse.json({ contact })
          : NextResponse.json({ error: "not_writable" }, { status: 404 });
      }
      case "schedule_meeting": {
        const contact = await scheduleMeeting(
          session,
          input.contactId,
          input.at ? new Date(input.at) : null,
        );
        return contact
          ? NextResponse.json({ contact })
          : NextResponse.json({ error: "not_writable" }, { status: 404 });
      }
      case "tags": {
        const contact = await setTags(session, input.contactId, input.tags);
        return contact
          ? NextResponse.json({ contact })
          : NextResponse.json({ error: "not_writable" }, { status: 404 });
      }
      case "placement": {
        const contact = await setPlacement(session, input.contactId, input.placement);
        return contact
          ? NextResponse.json({ contact })
          : NextResponse.json({ error: "not_writable" }, { status: 404 });
      }
      case "update": {
        const contact = await updateContactDetails(session, input.contactId, {
          name: input.name,
          company: input.company,
          role_title: input.role_title,
          channel: input.channel,
          email: input.email,
          linkedin_url: input.linkedin_url,
          digest: input.digest,
        });
        return contact
          ? NextResponse.json({ contact })
          : NextResponse.json({ error: "not_writable" }, { status: 404 });
      }
    }
  } catch (err) {
    return fail(err);
  }
}

export async function DELETE(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return NextResponse.json({ error: "missing id" }, { status: 400 });
    const deleted = await deleteContact(session, id);
    return deleted
      ? NextResponse.json({ ok: true })
      : NextResponse.json({ error: "not_found" }, { status: 404 });
  } catch (err) {
    return fail(err);
  }
}
