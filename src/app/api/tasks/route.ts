import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, requireWriter, AuthError, ReadOnlyError } from "@/lib/session";
import { addTask, listOwnerTasks, setTaskDone } from "@/lib/ai-store";

function fail(err: unknown): NextResponse {
  if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  // A read-only (observer) session. RLS would refuse the write anyway;
  // this says so plainly instead of returning an empty success.
  if (err instanceof ReadOnlyError)
    return NextResponse.json({ error: "read_only" }, { status: 403 });
  if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
  console.error("tasks route error:", err);
  return NextResponse.json({ error: "server_error" }, { status: 500 });
}

const addSchema = z.object({
  contactId: z.uuid(),
  body: z.string().trim().min(1).max(2000),
  dueAt: z.string().trim().min(1).max(40).nullish(), // date or datetime; a "promise" deadline
});
const patchSchema = z.object({ taskId: z.uuid(), done: z.boolean() });

/**
 * Accept a full ISO datetime (what the UI sends) or a bare "YYYY-MM-DD".
 *
 * The date-only branch resolves to 17:00 in the SERVER's zone — UTC on Vercel,
 * not the user's. Both in-app callers therefore convert to an absolute instant
 * client-side first (`dueFromDateInput` in ai-panel, `parseDuePhrase` for the
 * `/promise` command); this branch is only a fallback for direct API use.
 */
function parseDue(s: string | null | undefined): Date | null {
  if (!s) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
  const d = new Date(dateOnly ? `${s}T17:00:00` : s);
  return isNaN(d.getTime()) ? null : d;
}

// GET /api/tasks?owner=<id> -> every task on that board (own-or-founder read),
// each joined to its contact for the board-wide Tasks view.
export async function GET(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const owner = z.uuid().parse(new URL(req.url).searchParams.get("owner"));
    const tasks = await listOwnerTasks(session, owner);
    return NextResponse.json({ tasks });
  } catch (err) {
    return fail(err);
  }
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const input = addSchema.parse(await req.json());
    const task = await addTask(session, input.contactId, input.body, "manual", parseDue(input.dueAt));
    return task
      ? NextResponse.json({ task }, { status: 201 })
      : NextResponse.json({ error: "not_writable" }, { status: 404 });
  } catch (err) {
    return fail(err);
  }
}

export async function PATCH(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const input = patchSchema.parse(await req.json());
    const task = await setTaskDone(session, input.taskId, input.done);
    return task
      ? NextResponse.json({ task })
      : NextResponse.json({ error: "not_writable" }, { status: 404 });
  } catch (err) {
    return fail(err);
  }
}
