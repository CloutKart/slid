import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, AuthError } from "@/lib/session";
import { addTask, listOwnerTasks, setTaskDone } from "@/lib/ai-store";

function fail(err: unknown): NextResponse {
  if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
  console.error("tasks route error:", err);
  return NextResponse.json({ error: "server_error" }, { status: 500 });
}

const addSchema = z.object({ contactId: z.uuid(), body: z.string().trim().min(1).max(2000) });
const patchSchema = z.object({ taskId: z.uuid(), done: z.boolean() });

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
    const input = addSchema.parse(await req.json());
    const task = await addTask(session, input.contactId, input.body, "manual");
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
    const input = patchSchema.parse(await req.json());
    const task = await setTaskDone(session, input.taskId, input.done);
    return task
      ? NextResponse.json({ task })
      : NextResponse.json({ error: "not_writable" }, { status: 404 });
  } catch (err) {
    return fail(err);
  }
}
