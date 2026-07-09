/**
 * Seed a realistic demo set for the test users (Alice, Bob) via the APP role
 * (RLS-clean), inject inbound replies to drive varied reply-intents, then run
 * the REAL Groq enrichment (classify → suggested move, per-lead drafts,
 * commitment/scheduling extraction, digest, triage, pre-meeting brief).
 *
 * Usage: npx tsx scripts/showcase-ai.ts   (needs DATABASE_URL + GROQ_API_KEY)
 * Idempotent: contacts are found-or-created by email/name; AI tasks are cleared
 * before re-enriching.
 */
import { withUser } from "@/lib/db";
import { addContact, addEvent, getBoard, moveCard, scheduleMeeting, setTags } from "@/lib/queries";
import { applyInboundReply } from "@/lib/email-account";
import { enrichContact } from "@/lib/ai-enrich";
import { aiEnabled, generateBrief } from "@/lib/ai";
import { buildLeadContext, getContactAI, listTasks, upsertContactAI } from "@/lib/ai-store";
import type { AppSession } from "@/lib/session";
import type { Contact, NewContact, Stage } from "@/lib/types";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const ALICE: AppSession = { userId: "00000000-0000-0000-0000-00000000000a", role: "member", name: "Alice" };
const BOB: AppSession = { userId: "00000000-0000-0000-0000-00000000000b", role: "member", name: "Bob" };

function todayAt(hour: number): Date {
  const d = new Date();
  d.setHours(hour, 0, 0, 0);
  return d;
}

async function ensureContact(s: AppSession, input: NewContact): Promise<Contact> {
  const board = await getBoard(s, s.userId);
  const email = input.email?.toLowerCase() ?? null;
  const found = board.find((c) => (email && c.email === email) || c.name === input.name);
  return found ?? addContact(s, input);
}

async function sent(s: AppSession, id: string, body: string) {
  await addEvent(s, id, "sent", body);
}

async function reply(ownerId: string, email: string, snippet: string, key: string) {
  await applyInboundReply(ownerId, {
    senderEmail: email,
    threadId: `showcase-${key}`,
    messageId: `showcase-${key}`, // fixed → idempotent (deduped)
    snippet,
  });
}

async function clearAiTasks(s: AppSession, id: string) {
  await withUser({ userId: s.userId, role: "member" }, async (c) => {
    await c.query(`DELETE FROM task WHERE contact_id = $1 AND source = 'ai'`, [id]);
  });
}

async function seed() {
  // ---- Alice's board ----
  const lucas = await ensureContact(ALICE, {
    name: "Lucas Meyer", company: "Nordic Studio", role_title: "Founder", channel: "email",
    email: "lucas@nordicstudio.co", hook: "Warm Lisbon intro — pitching creative for their spring launch",
  });
  await setTags(ALICE, lucas.id, ["lisbon", "warm"]);

  const sofia = await ensureContact(ALICE, {
    name: "Sofia Rossi", company: "Bloom DTC", role_title: "Head of Growth", channel: "email",
    email: "sofia@bloomdtc.com", hook: "Sent 3 sample ads after her ROAS post",
  });
  await setTags(ALICE, sofia.id, ["dtc"]);
  await sent(ALICE, sofia.id, "Hi Sofia — loved your post on scaling ROAS. Sent over 3 sample ads tailored to Bloom; would a quick teardown be useful?");
  await reply(ALICE.userId, "sofia@bloomdtc.com", "These look great! What's pricing for a monthly retainer, and could you send a case study? I'm free Thursday afternoon for a quick call.", "sofia");

  const marcus = await ensureContact(ALICE, {
    name: "Marcus Cole", company: "Reels Co", role_title: "CMO", channel: "email",
    email: "marcus@reelsco.com", hook: "Referred by Dani; pitching a UGC batch",
  });
  await setTags(ALICE, marcus.id, ["referral"]);
  await sent(ALICE, marcus.id, "Hi Marcus — Dani suggested I reach out. We produce UGC-style batches fast; here's a 3-asset sample for Reels Co.");
  await reply(ALICE.userId, "marcus@reelsco.com", "Love this — let's move forward. What do next steps and turnaround look like for a 6-asset batch?", "marcus");

  const elena = await ensureContact(ALICE, {
    name: "Elena Park", company: "Vega Labs", role_title: "CEO", channel: "email",
    email: "elena@vegalabs.io", hook: "Rebrand discovery",
  });
  await sent(ALICE, elena.id, "Hi Elena — sharing a short rebrand direction for Vega. Would love 30 min to walk through it.");
  await reply(ALICE.userId, "elena@vegalabs.io", "This direction is strong. Let's do the discovery call — Thursday 3pm works. Can you send an agenda?", "elena");
  await scheduleMeeting(ALICE, elena.id, todayAt(15));
  await moveCard(ALICE, elena.id, "meeting");

  // ---- Bob's board ----
  const nina = await ensureContact(BOB, {
    name: "Nina Alvarez", company: "Craft & Co", role_title: "Owner", channel: "linkedin",
    hook: "Referral from Dani — cold but strong fit",
  });
  await setTags(BOB, nina.id, ["cold"]);
  const tom = await ensureContact(BOB, {
    name: "Tom Becker", company: "Hearth", role_title: "Marketing Lead", channel: "email",
    email: "tom@hearth.co", hook: "Pitched holiday campaign creative",
  });
  await sent(BOB, tom.id, "Hi Tom — with the holidays coming we can turn around a campaign creative set fast. Worth a look?");
  await reply(BOB.userId, "tom@hearth.co", "Appreciate it, but not now — we're heads-down until our Q3 launch. Let's reconnect after.", "tom");
  const aisha = await ensureContact(BOB, {
    name: "Aisha Khan", company: "Loop Retail", role_title: "Founder", channel: "email",
    email: "aisha@loopretail.com", hook: "Signed a 3-month pilot",
  });
  await moveCard(BOB, aisha.id, "won");
}

async function enrichAll(sessions: AppSession[]) {
  for (const s of sessions) {
    const board = await getBoard(s, s.userId);
    for (const c of board) {
      await clearAiTasks(s, c.id);
      await enrichContact(s, c.id);
      if (c.stage === "meeting" || c.next_meeting_at) {
        const ctx = await buildLeadContext(s, c.id);
        if (ctx) {
          const brief = await generateBrief(ctx);
          if (brief) await upsertContactAI(s, c.id, { brief });
        }
      }
    }
  }
}

async function report(sessions: AppSession[]) {
  const label: Record<Stage, string> = { queued: "Queued", contacted: "Reached out", replied: "Replied", meeting: "In talks", won: "Closed" };
  for (const s of sessions) {
    console.log(`\n================ ${s.name}'s board ================`);
    for (const c of await getBoard(s, s.userId)) {
      const ai = await getContactAI(s, c.id);
      const tasks = await listTasks(s, c.id);
      console.log(`\n• ${c.name} — ${c.company} [${c.channel}] · ${label[c.stage]}`);
      console.log(`  digest:   ${c.digest ?? "—"}`);
      if (ai?.intent) console.log(`  intent:   ${ai.intent}${ai.suggested_stage ? ` → suggest ${label[ai.suggested_stage]}` : ""}`);
      if (ai?.drafts?.length) console.log(`  draft[${ai.drafts[0].tone}]: ${ai.drafts[0].text.slice(0, 150)}`);
      if (tasks.length) console.log(`  tasks:    ${tasks.map((t) => `☐ ${t.body}`).join("  ")}`);
      if (ai?.proposed_meeting) console.log(`  meeting?: ${ai.proposed_meeting.phrase} (ambiguous=${ai.proposed_meeting.ambiguous})`);
      if (ai?.brief) console.log(`  brief:    ${ai.brief}`);
    }
  }
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL not set");
  if (!aiEnabled()) throw new Error("GROQ_API_KEY not set — nothing to enrich");
  console.log("seeding demo contacts (app-role, RLS-clean)…");
  await seed();
  console.log("running live Groq enrichment…");
  await enrichAll([ALICE, BOB]);
  await report([ALICE, BOB]);
  console.log("\n✓ done — log in as the founder, use the owner selector to view Alice/Bob, open a card.");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("✗ showcase-ai failed:", err);
    process.exit(1);
  });
