import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, requireWriter, AuthError, ReadOnlyError } from "@/lib/session";
import { addContactsBulk } from "@/lib/queries";
import { parseImport } from "@/lib/import-csv";

// POST /api/import { csv } — bulk-create contacts on the caller's own board.
const schema = z.object({ csv: z.string().min(1).max(1_000_000) });

/** Ceiling on one import. slid is a personal-scale ledger — a paste this big is
 *  a mistake, and inserting it row-by-row would blow the function time limit. */
const MAX_ROWS = 500;

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const { csv } = schema.parse(await req.json());
    const { contacts, skipped, errors } = parseImport(csv);

    // Anything past the cap is reported as skipped rather than silently lost.
    const accepted = contacts.slice(0, MAX_ROWS);
    const overflow = contacts.length - accepted.length;
    if (overflow > 0) {
      errors.push(`Only the first ${MAX_ROWS} rows were imported — ${overflow} more were left out.`);
    }

    let created = 0;
    try {
      created = (await addContactsBulk(session, accepted)).length;
    } catch (err) {
      // One transaction, so this is all-or-nothing — say so rather than letting
      // the user think some subset landed.
      console.error("import failed:", err);
      return NextResponse.json(
        {
          created: 0,
          skipped: skipped + overflow,
          errors: [...errors, "Import failed — no contacts were created."],
        },
        { status: 500 },
      );
    }

    return NextResponse.json({ created, skipped: skipped + overflow, errors });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    // A read-only (observer) session. RLS would refuse the write anyway;
    // this says so plainly instead of returning an empty success.
    if (err instanceof ReadOnlyError)
      return NextResponse.json({ error: "read_only" }, { status: 403 });
    if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
    console.error("import error:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
