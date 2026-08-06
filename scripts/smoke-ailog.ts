/**
 * Phase 15 verification — the AI log.
 *
 * The RLS half is in scripts/rls-test.ts, where every boundary in this codebase
 * is proved. This file covers what makes it a LOG rather than a view: that it
 * outlives the cards it describes, that it records refusals and failures, and
 * that failing to write it can never break the thing being written about.
 *
 * Usage: npx tsx scripts/smoke-ailog.ts   (needs DATABASE_URL)
 */
import { listAiEvents, logAi } from "@/lib/ai-log";
import { declineReason, mayAutoMove } from "@/lib/ai-enrich";
import { addContact, deleteContact } from "@/lib/queries";
import { pool } from "@/lib/db";
import type { AppSession } from "@/lib/session";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const ALICE_ID = "00000000-0000-0000-0000-00000000000a";
const ALICE: AppSession = { userId: ALICE_ID, role: "member", name: "Alice", email: "alice@cloutkart.com" };

let failures = 0;
function check(label: string, ok: boolean) {
  console.log(`  ${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

async function main() {
  console.log("why a refusal was refused (pure):");
  {
    check("closing is named as the reason", declineReason("meeting", "won").includes("never closes"));
    check("backwards is named as the reason", declineReason("meeting", "contacted").includes("backwards"));
    check("and already-there is its own reason", declineReason("replied", "replied").includes("already"));
    // The reason strings and the rule must agree, or the log would explain a
    // refusal that never happened.
    check("every reason corresponds to a refusal",
      !mayAutoMove("meeting", "won") && !mayAutoMove("meeting", "contacted") && !mayAutoMove("replied", "replied"));
  }

  console.log("\nthe log outlives what it describes:");
  {
    const uniq = Date.now();
    const card = await addContact(ALICE, {
      name: "Doomed Lead", channel: "email", email: `doomed${uniq}@x.test`, hook: "h",
    });
    await logAi(ALICE, {
      action: "digest", outcome: "changed", source: "auto", contactId: card.id,
      summary: "Rewrote Doomed Lead's summary",
    });

    const before = (await listAiEvents(ALICE, ALICE_ID)).find((e) => e.contact_id === card.id);
    check("the entry is there while the card is", !!before);
    check("and joins the contact's name for the panel", before?.contact_name === "Doomed Lead");

    await deleteContact(ALICE, card.id);
    const after = (await listAiEvents(ALICE, ALICE_ID)).find((e) => e.summary === "Rewrote Doomed Lead's summary");
    // The property that makes this a log: deleting the subject must not erase
    // the record of what was done to it.
    check("the entry survives the card's deletion", !!after);
    check("its contact link is cleared, not cascaded away", after?.contact_id === null);
    check("and the name still reads, because it was written in", after?.summary.includes("Doomed Lead") === true);
  }

  console.log("\nit records what did NOT happen:");
  {
    const uniq = Date.now();
    await logAi(ALICE, {
      action: "move", outcome: "declined", source: "auto",
      summary: `Didn't move Someone ${uniq} to Closed — auto-move never closes a deal`,
    });
    await logAi(ALICE, {
      action: "analyze", outcome: "failed", source: "auto",
      summary: `Couldn't read Someone ${uniq}'s reply`,
    });
    const rows = await listAiEvents(ALICE, ALICE_ID);
    check("a declined move is an entry", rows.some((r) => r.outcome === "declined" && r.summary.includes(String(uniq))));
    check("a failure is an entry", rows.some((r) => r.outcome === "failed" && r.summary.includes(String(uniq))));
    check("both are attributable to slid, not to a person",
      rows.filter((r) => r.summary.includes(String(uniq))).every((r) => r.source === "auto"));
  }

  console.log("\nordering and paging:");
  {
    const rows = await listAiEvents(ALICE, ALICE_ID, 5);
    check("newest first", rows.every((r, i) => i === 0 || rows[i - 1].created_at >= r.created_at));
    check("the limit is honoured", rows.length <= 5);
    if (rows.length > 1) {
      const next = await listAiEvents(ALICE, ALICE_ID, 5, rows[rows.length - 1].created_at);
      // A cursor, not an offset: the log grows at the head, and an offset would
      // start skipping rows the moment anything new arrived mid-scroll.
      check("the cursor returns strictly older rows",
        next.every((r) => r.created_at < rows[rows.length - 1].created_at));
    }
  }

  console.log("\nlogging cannot break the thing it logs:");
  {
    // A bad entry must be swallowed. logAi is called from enrichment and from
    // the AI route; if it threw, a logging bug would take reply ingestion down
    // with it.
    let threw = false;
    try {
      await logAi(ALICE, {
        // Not in the CHECK constraint — the database will refuse this row.
        outcome: "invented" as unknown as "changed",
        action: "digest", source: "auto", summary: "should not throw",
      });
    } catch {
      threw = true;
    }
    check("an unwritable entry is swallowed, not thrown", !threw);
    const rows = await listAiEvents(ALICE, ALICE_ID);
    check("and nothing was written", !rows.some((r) => r.summary === "should not throw"));
  }

  await pool().end();
  console.log(failures === 0 ? "\n✓ ai log smoke passed" : `\n✗ ${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("✗ smoke-ailog failed to run:", err);
  process.exit(1);
});
