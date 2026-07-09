import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, AuthError } from "@/lib/session";
import { addContact } from "@/lib/queries";
import { parseImport } from "@/lib/import-csv";

// POST /api/import { csv } — bulk-create contacts on the caller's own board.
const schema = z.object({ csv: z.string().min(1).max(1_000_000) });

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const { csv } = schema.parse(await req.json());
    const { contacts, skipped, errors } = parseImport(csv);

    let created = 0;
    for (const c of contacts) {
      try {
        await addContact(session, c);
        created++;
      } catch (err) {
        errors.push(`Failed to import "${c.name}"`);
        console.error("import row failed:", err);
      }
    }
    return NextResponse.json({ created, skipped, errors });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
    console.error("import error:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
