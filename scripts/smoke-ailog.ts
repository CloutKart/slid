/**
 * Phase 15 verification — the AI log.
 *
 * The RLS half is in scripts/rls-test.ts, where every boundary in this codebase
 * is proved. This file covers what makes it a LOG rather than a view: that it
 * outlives the cards it describes, that it records refusals and failures, and
 * that failing to write it can never break the thing being written about.
 *
 * Since the panel groups by contact, it also covers the grouping itself — the
 * counts, the deleted-card group, and paging by group rather than by row.
 *
 * Usage: npx tsx scripts/smoke-ailog.ts   (needs DATABASE_URL)
 */
import { listAiGroups, logAi, type AiLogGroup, type AiLogRow } from "@/lib/ai-log";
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

/** pg hands back timestamptz as a Date, so two equal instants are two objects.
 *  Compare the instant. (Over the wire they are ISO strings, which is why the
 *  row type calls them strings.) */
const at = (t: string) => new Date(t).getTime();

/** The substance assertions are about entries, not about grouping, so they read
 *  the groups back as one flat list. */
async function allEvents(limit = 100): Promise<AiLogRow[]> {
  const groups = await listAiGroups(ALICE, ALICE_ID, limit);
  return groups.flatMap((g) => g.events);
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

    const live = (await listAiGroups(ALICE, ALICE_ID, 100)).find((g) => g.contactId === card.id);
    check("the entry is there while the card is", live?.events.length === 1);
    check("and joins the contact's name for the panel", live?.contactName === "Doomed Lead");

    await deleteContact(ALICE, card.id);
    const after = (await allEvents()).find((e) => e.summary === "Rewrote Doomed Lead's summary");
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
    const rows = await allEvents();
    check("a declined move is an entry", rows.some((r) => r.outcome === "declined" && r.summary.includes(String(uniq))));
    check("a failure is an entry", rows.some((r) => r.outcome === "failed" && r.summary.includes(String(uniq))));
    check("both are attributable to slid, not to a person",
      rows.filter((r) => r.summary.includes(String(uniq))).every((r) => r.source === "auto"));
  }

  console.log("\ngrouping is by card, and complete:");
  {
    const uniq = Date.now();
    const cards = [];
    for (const name of ["Group A", "Group B", "Group C"]) {
      cards.push(await addContact(ALICE, {
        name: `${name} ${uniq}`, channel: "email", email: `${name.replace(" ", "")}${uniq}@x.test`, hook: "h",
      }));
    }
    // Interleaved on purpose: if the query ordered rows before grouping them,
    // this is the shape that would split a contact across two blocks.
    for (let i = 0; i < 3; i++) {
      for (const c of cards) {
        await logAi(ALICE, {
          action: "digest", outcome: "changed", source: "auto", contactId: c.id,
          summary: `pass ${i} for ${c.name}`,
        });
      }
    }

    const groups = await listAiGroups(ALICE, ALICE_ID, 100);
    const mine = cards.map((c) => groups.filter((g) => g.contactId === c.id));
    check("each card appears exactly once", mine.every((gs) => gs.length === 1));
    check("with all of its entries in that one group",
      mine.every((gs) => gs[0]?.events.length === 3));
    check("groups run most-recently-touched first",
      groups.every((g, i) => i === 0 || groups[i - 1].lastAt >= g.lastAt));
    check("and entries inside a group run newest first",
      groups.every((g) => g.events.every((e, i) => i === 0 || g.events[i - 1].created_at >= e.created_at)));
    check("the group's lastAt is its newest entry",
      groups.every((g) => at(g.lastAt) === at(g.events[0]!.created_at)));

    for (const c of cards) await deleteContact(ALICE, c.id);
  }

  console.log("\nthe count is the truth, not the size of the page:");
  {
    const uniq = Date.now();
    const card = await addContact(ALICE, {
      name: `Busy Lead ${uniq}`, channel: "email", email: `busy${uniq}@x.test`, hook: "h",
    });
    for (let i = 0; i < 25; i++) {
      await logAi(ALICE, {
        action: "digest", outcome: "changed", source: "auto", contactId: card.id,
        summary: `busy entry ${i}`,
      });
    }
    const g = (await listAiGroups(ALICE, ALICE_ID, 100)).find((x) => x.contactId === card.id);
    // The property the client-side fold could not have had: a count that comes
    // from the aggregate rather than from however many rows arrived.
    check("a card with 25 actions says 25", g?.total === 25);
    check("while returning the last 20", g?.events.length === 20);
    check("and those are the newest 20", g?.events[0]?.summary === "busy entry 24");

    await deleteContact(ALICE, card.id);
  }

  console.log("\ndeleted cards share one group:");
  {
    const uniq = Date.now();
    const summaries: string[] = [];
    for (const name of ["Gone One", "Gone Two"]) {
      const c = await addContact(ALICE, {
        name: `${name} ${uniq}`, channel: "email", email: `${name.replace(" ", "")}${uniq}@x.test`, hook: "h",
      });
      const s = `${name} ${uniq} was summarised`;
      summaries.push(s);
      await logAi(ALICE, { action: "digest", outcome: "changed", source: "auto", contactId: c.id, summary: s });
      await deleteContact(ALICE, c.id);
    }

    const groups = await listAiGroups(ALICE, ALICE_ID, 100);
    const holding = summaries.map((s) => groups.find((g) => g.events.some((e) => e.summary === s)));
    check("both entries survive their cards", holding.every(Boolean));
    // The IS NOT DISTINCT FROM case. An equality join would have dropped every
    // one of these rows, because NULL = NULL is never true.
    check("they are in the same group", holding[0] === holding[1]);
    check("and that group is the deleted one", holding[0]?.contactId === null);
  }

  console.log("\npaging is by group, not by row:");
  {
    // Its own cards, kept alive: every other block deletes what it made, so
    // without these there would be one group (the deleted one) and nothing to
    // page through.
    const uniq = Date.now();
    for (const name of ["Page One", "Page Two", "Page Three", "Page Four"]) {
      const c = await addContact(ALICE, {
        name: `${name} ${uniq}`, channel: "email", email: `${name.replace(/ /g, "")}${uniq}@x.test`, hook: "h",
      });
      for (let i = 0; i < 2; i++) {
        await logAi(ALICE, {
          action: "digest", outcome: "changed", source: "auto", contactId: c.id,
          summary: `${name} entry ${i}`,
        });
      }
    }

    const page1 = await listAiGroups(ALICE, ALICE_ID, 2);
    check("the group limit is honoured", page1.length === 2);
    const cursor = page1[page1.length - 1]!.lastAt;
    const page2 = await listAiGroups(ALICE, ALICE_ID, 2, cursor);
    const seen = new Set(page1.map((g: AiLogGroup) => String(g.contactId)));
    check("page two is not empty", page2.length === 2);
    // A group straddling the boundary is the failure this shape exists to
    // prevent: it would show up twice, with two different counts.
    check("no card appears on both pages", page2.every((g) => !seen.has(String(g.contactId))));
    check("every group on page two is older", page2.every((g) => at(g.lastAt) < at(cursor)));
    check("and each still carries its whole count",
      page2.every((g) => g.total >= g.events.length && g.total > 0));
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
    const rows = await allEvents();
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
