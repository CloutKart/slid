import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, requireWriter, AuthError, ReadOnlyError } from "@/lib/session";
import { createTemplate, deleteTemplate, listTemplates } from "@/lib/templates";

function fail(err: unknown): NextResponse {
  if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  // A read-only (observer) session. RLS would refuse the write anyway;
  // this says so plainly instead of returning an empty success.
  if (err instanceof ReadOnlyError)
    return NextResponse.json({ error: "read_only" }, { status: 403 });
  if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
  console.error("templates error:", err);
  return NextResponse.json({ error: "server_error" }, { status: 500 });
}

const createSchema = z.object({ name: z.string().trim().min(1).max(120), body: z.string().trim().min(1).max(8000) });

export async function GET(): Promise<NextResponse> {
  try {
    const session = await requireSession();
    return NextResponse.json({ templates: await listTemplates(session) });
  } catch (err) {
    return fail(err);
  }
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const { name, body } = createSchema.parse(await req.json());
    return NextResponse.json({ template: await createTemplate(session, name, body) }, { status: 201 });
  } catch (err) {
    return fail(err);
  }
}

export async function DELETE(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const id = z.guid().parse(new URL(req.url).searchParams.get("id"));
    await deleteTemplate(session, id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return fail(err);
  }
}
