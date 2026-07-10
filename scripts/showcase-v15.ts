/**
 * Seed Alice's board so every v1.5 feature is visible:
 *   health spread · quick-ack + quiet buckets · meetings today + soon (countdown,
 *   Meet join link, agenda dots) · overdue + upcoming promises (bell + tasks tab)
 *   · AI confidence (high and low) + per-draft confidence · `call` journal events
 *   · natural-language search fodder (pricing / budget / replied recently)
 *
 * Idempotent: re-running replaces the same rows. Demo data only (Alice/Bob).
 * Usage: npx tsx scripts/showcase-v15.ts
 */
import { pool, withUser, type Identity } from "@/lib/db";
import { addEvent, scheduleMeeting } from "@/lib/queries";
import { addTask, upsertContactAI } from "@/lib/ai-store";
import type { AppSession } from "@/lib/session";
import type { Draft } from "@/lib/types";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* env */
}

const ALICE_EMAIL = "alice@cloutkart.com";

/** A local Date `days` ahead at h:m. */
function at(days: number, h: number, m = 0): Date {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(h, m, 0, 0);
  return d;
}
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000);

async function main() {
  const u = await pool().query<{ id: string; name: string | null }>(
    "select id, name from app_user where lower(email)=lower($1)",
    [ALICE_EMAIL],
  );
  if (!u.rows[0]) throw new Error("alice not found");
  const ownerId = u.rows[0].id;
  const session: AppSession = { userId: ownerId, role: "member", name: "Alice", email: ALICE_EMAIL };
  const id: Identity = { userId: ownerId, role: "member" };

  const byName = new Map<string, string>();
  await withUser(id, async (c) => {
    const r = await c.query<{ id: string; name: string }>("select id, name from contact where owner_id=$1", [ownerId]);
    for (const row of r.rows) byName.set(row.name, row.id);
  });
  const need = (n: string) => {
    const cid = byName.get(n);
    if (!cid) throw new Error(`contact not found on Alice's board: ${n}`);
    return cid;
  };

  // Clean slate for the rows this script owns (idempotent re-run).
  await withUser(id, async (c) => {
    await c.query("delete from task where owner_id=$1", [ownerId]);
    await c.query("delete from journal_event where owner_id=$1 and kind='call'", [ownerId]);
  });

  // ── Meetings: today (countdown + join), soon (<24h), and future (agenda dots)
  // If it's already late, push "today" to tomorrow morning so the demo still reads well.
  const lateNow = new Date().getHours() >= 22;
  const todayish = lateNow ? at(1, 9, 30) : at(0, 23, 30);
  const MEET = "https://meet.google.com/ajf-qtjj-aui";

  await scheduleMeeting(session, need("Elena Park"), todayish, MEET);          // today + join
  await scheduleMeeting(session, need("Ben Carter"), at(1, 10, 0), MEET);      // within 24h + join
  await scheduleMeeting(session, need("Tomás Silva"), at(4, 15, 0), MEET);     // agenda dot
  await scheduleMeeting(session, need("Rachel Adler"), at(9, 11, 0));          // agenda dot, NO join link
  console.log(`✓ meetings: Elena ${todayish.toLocaleString()} · Ben +1d · Tomás +4d · Rachel +9d (no link)`);

  // ── Promises: overdue (bell) + upcoming (due chip) + one done (done divider)
  await addTask(session, need("Hana Kim"), "Send the 6-asset pricing sheet", "ai", daysAgo(2));
  await addTask(session, need("Sofia Rossi"), "Share the ROI case study on budget", "manual", daysAgo(1));
  await addTask(session, need("Elena Park"), "Prep the demo environment", "manual", at(2, 17));
  await addTask(session, need("Marcus Cole"), "Send turnaround timeline for a 6-asset batch", "ai", null);
  const done = await addTask(session, need("Ben Carter"), "Send the kickoff recap", "manual", null);
  if (done) {
    await withUser(id, async (c) => { await c.query("update task set done=true where id=$1", [done.id]); });
  }
  console.log("✓ tasks: 2 overdue promises · 1 upcoming · 1 no-due (ai) · 1 done");

  // ── AI state: high confidence, low confidence, quick-ack triage
  const drafts = (a: number, b: number, c: number): Draft[] => [
    { tone: "warm", text: "Hi — great to hear from you! Happy to walk through pricing on a quick call this week.", confidence: a },
    { tone: "concise", text: "Sure — pricing sheet attached. Free Thursday 10am?", confidence: b },
    { tone: "detailed", text: "Thanks for the note. For a 6-asset batch we turn around in ~5 business days, with a proof on day 3. I'll send the full pricing sheet and can walk through it Thursday.", confidence: c },
  ];

  await upsertContactAI(session, need("Hana Kim"), {
    intent: "question",
    suggestedStage: "meeting",
    confidence: 0.86,
    triage: "needs_reply",
    brief: "Hana runs growth at LumenSkin. She asked for pricing on a 6-asset batch and hinted at a Q3 launch. Open commitment: send the pricing sheet.",
    drafts: drafts(0.91, 0.78, 0.62),
  });

  await upsertContactAI(session, need("Sofia Rossi"), {
    intent: "objection",
    suggestedStage: "replied",
    confidence: 0.41, // low → renders in the accent colour as "double-check me"
    triage: "needs_reply",
    drafts: drafts(0.44, 0.39, 0.52),
  });

  await upsertContactAI(session, need("Priya Nair"), {
    intent: "interested",
    confidence: 0.93,
    triage: "quick_ack", // → Today's "quick acknowledgements" bucket
  });

  await upsertContactAI(session, need("Marcus Cole"), { confidence: 0.72, triage: "needs_reply" });
  console.log("✓ contact_ai: Hana 86% (3 drafts w/ confidence) · Sofia 41% (low) · Priya quick-ack · Marcus 72%");

  // ── `call` journal events (from the /call fast-command)
  await addEvent(session, need("Ravi Shah"), "call", "Quick 10-min call — walked through the retainer, he's looping in finance.");
  await addEvent(session, need("Jonas Berg"), "call", "Called to reschedule; he asked for a written summary first.");
  console.log("✓ call events: Ravi Shah · Jonas Berg");

  // ── Natural-language search fodder
  await addEvent(session, need("Zoe Blake"), "note", "They're waiting on pricing for the 6-asset batch before signing off.");
  await addEvent(session, need("Sofia Rossi"), "note", "Pushed back on budget — needs ROI proof before Q3 planning.");
  await addEvent(session, need("Owen Wright"), "note", "Budget objection: wants to compare against their in-house cost.");
  console.log("✓ search fodder: 'waiting on pricing' · 'budget objections'");

  // Make Hana's reply recent so "replied yesterday" matches.
  await withUser(id, async (c) => {
    await c.query(
      `update journal_event set occurred_at=$2
       where contact_id=$1 and kind='reply'
         and id = (select id from journal_event where contact_id=$1 and kind='reply' order by occurred_at desc limit 1)`,
      [need("Hana Kim"), hoursAgo(20).toISOString()],
    );
  });
  console.log("✓ Hana's reply backdated to 20h ago (matches 'replied yesterday')");

  await pool().end();
  console.log("\nDone. View Alice's board via the founder owner-selector.");
}

main().catch((e) => { console.error("showcase-v15 failed:", e); process.exit(1); });
