/**
 * Seed a BUSY, realistic demo for the test users (Alice ~25, Bob ~18) via the
 * app role (RLS-clean), with backdated history so Today + Stats have substance,
 * then run REAL Groq enrichment on the thread-bearing cards (replied / in-talks).
 *
 * Usage: npx tsx scripts/showcase-ai.ts   (needs DATABASE_URL + GROQ_API_KEY)
 * Idempotent: contacts are found-or-created by email/name; each contact's journal
 * + tasks are reset before re-seeding, so re-runs converge.
 */
import { withUser } from "@/lib/db";
import { addContact, addEvent, getBoard, markRead, moveCard, scheduleMeeting, setTags, snoozeCard } from "@/lib/queries";
import { applyInboundReply } from "@/lib/email-account";
import { logLinkedInTouch } from "@/lib/linkedin";
import { enrichContact } from "@/lib/ai-enrich";
import { aiEnabled, generateBrief } from "@/lib/ai";
import { buildLeadContext, upsertContactAI } from "@/lib/ai-store";
import type { AppSession } from "@/lib/session";
import type { Channel, Contact, Stage } from "@/lib/types";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const ALICE: AppSession = { userId: "00000000-0000-0000-0000-00000000000a", role: "member", name: "Alice" };
const BOB: AppSession = { userId: "00000000-0000-0000-0000-00000000000b", role: "member", name: "Bob" };
const DAY = 86_400_000;
const NOW = Date.now();

type Entry = {
  owner: "alice" | "bob";
  name: string;
  company: string;
  role: string;
  email?: string;
  linkedinUrl?: string;
  stage: Stage;
  tags: string[];
  hook: string;
  outreach?: string;
  reply?: string;
  gapH?: number; // hours from outreach to reply
  meetingInDays?: number; // 0 = today
  weeksAgo: number;
  daysQuiet?: number;
  snoozeDays?: number;
};

// ---- Dataset -------------------------------------------------------------

const ALICE_ENTRIES: Entry[] = [
  // replied (enriched, kept unread → "replies to handle")
  { owner: "alice", name: "Sofia Rossi", company: "Bloom DTC", role: "Head of Growth", email: "sofia@bloomdtc.co", stage: "replied", tags: ["dtc", "warm"], hook: "Sent 3 sample ads after her ROAS post", outreach: "Hi Sofia — loved your post on scaling ROAS. Sent 3 sample ads tailored to Bloom; worth a teardown?", reply: "These look great! What's pricing for a monthly retainer, and can you send a case study? Free Thursday afternoon for a call?", gapH: 6, weeksAgo: 1 },
  { owner: "alice", name: "Marcus Cole", company: "Reels Co", role: "CMO", email: "marcus@reelsco.co", stage: "replied", tags: ["referral"], hook: "Referred by Dani; UGC batch", outreach: "Hi Marcus — Dani suggested I reach out. We produce UGC batches fast; here's a 3-asset sample.", reply: "Love this — let's move forward. What do next steps and turnaround look like for a 6-asset batch?", gapH: 20, weeksAgo: 2 },
  { owner: "alice", name: "Hana Kim", company: "Lumen Skincare", role: "Brand Lead", email: "hana@lumenskin.co", stage: "replied", tags: ["dtc", "inbound"], hook: "Inbound from the site", outreach: "Hi Hana — thanks for reaching out via the site! Here's how we'd approach Lumen's launch creative.", reply: "This is exactly what we need. Can we hop on a call this week? Also what's the turnaround?", gapH: 3, weeksAgo: 0 },
  { owner: "alice", name: "Daniel Okafor", company: "Northwind", role: "VP Marketing", linkedinUrl: "https://www.linkedin.com/in/danielokafor", stage: "replied", tags: ["enterprise"], hook: "Warm intro via webinar", outreach: "Hi Daniel — great chatting after the webinar. Sharing a quick creative direction for Northwind.", reply: "Appreciate it. Not sure we have budget this quarter, but keep me posted.", gapH: 12, weeksAgo: 1 },
  { owner: "alice", name: "Priya Nair", company: "Kettle & Co", role: "Founder", email: "priya@kettle.co", stage: "replied", tags: ["dtc"], hook: "Cold — strong DTC fit", outreach: "Hi Priya — we help DTC brands ship high-converting creative in 48h. Mind if I send a sample for Kettle?", reply: "Sure, send it over. We're revamping our paid social in August — timing might work.", gapH: 30, weeksAgo: 1 },
  // in talks (enriched, meeting scheduled)
  { owner: "alice", name: "Elena Park", company: "Vega Labs", role: "CEO", email: "elena@vegalabs.io", stage: "meeting", tags: ["saas"], hook: "Rebrand discovery", outreach: "Hi Elena — sharing a short rebrand direction for Vega. 30 min to walk through it?", reply: "Strong direction. Thursday 3pm works — send an agenda?", gapH: 18, meetingInDays: 0, weeksAgo: 1 },
  { owner: "alice", name: "Tomás Silva", company: "Onda Surf", role: "Founder", email: "tomas@ondasurf.com", stage: "meeting", tags: ["lisbon", "warm"], hook: "Warm Lisbon intro from Ana", outreach: "Olá Tomás — Lisbon intro from Ana. We'd love to help Onda's summer campaign.", reply: "Let's talk. Can we do a call Tuesday? Curious about your process.", gapH: 40, meetingInDays: 0, weeksAgo: 2 },
  { owner: "alice", name: "Rachel Adler", company: "FitForm", role: "Head of Brand", linkedinUrl: "https://www.linkedin.com/in/racheladler", stage: "meeting", tags: ["enterprise"], hook: "Referral from Marcus", outreach: "Hi Rachel — referred by Marcus. Sharing sample creative for FitForm.", reply: "Nice work. Let's set up a discovery call next week to scope a pilot.", gapH: 26, meetingInDays: 3, weeksAgo: 2 },
  { owner: "alice", name: "Ben Carter", company: "Grove Home", role: "Marketing Director", email: "ben@grovehome.co", stage: "meeting", tags: ["dtc"], hook: "Sample sent", outreach: "Hi Ben — sent a 3-asset sample for Grove's spring line. Worth a chat?", reply: "Yes — booking a call. What does a monthly engagement look like?", gapH: 10, meetingInDays: 1, weeksAgo: 1 },
  // won (short thread, not enriched — hook is the outcome digest)
  { owner: "alice", name: "Aisha Khan", company: "Loop Retail", role: "Founder", email: "aisha@loopretail.com", stage: "won", tags: ["dtc"], hook: "Signed a 3-month pilot", outreach: "Hi Aisha — proposal attached for a 3-month creative pilot.", reply: "Signed! Excited to start.", gapH: 24, weeksAgo: 5 },
  { owner: "alice", name: "Leo Martins", company: "Café Astra", role: "Owner", linkedinUrl: "https://www.linkedin.com/in/leomartins", stage: "won", tags: ["lisbon"], hook: "Closed — brand refresh", outreach: "Olá Leo — proposal for Café Astra's brand refresh.", reply: "Let's do it. Sending the deposit.", gapH: 48, weeksAgo: 6 },
  // contacted (sent, no reply → due)
  { owner: "alice", name: "Nadia Rahman", company: "Bright Bottle", role: "Growth Lead", email: "nadia@brightbottle.co", stage: "contacted", tags: ["dtc"], hook: "Sent samples; opened twice, no reply", weeksAgo: 1, daysQuiet: 5 },
  { owner: "alice", name: "Owen Wright", company: "Trailhead", role: "CMO", email: "owen@trailhead.io", stage: "contacted", tags: ["enterprise"], hook: "Followed up once; quiet", weeksAgo: 2, daysQuiet: 6 },
  { owner: "alice", name: "Mia Chen", company: "Petal & Co", role: "Founder", linkedinUrl: "https://www.linkedin.com/in/miachen", stage: "contacted", tags: ["dtc"], hook: "Connected on LinkedIn; pitched", weeksAgo: 1, daysQuiet: 4 },
  { owner: "alice", name: "Jonas Berg", company: "Fjord Athletics", role: "Brand Manager", email: "jonas@fjord.io", stage: "contacted", tags: ["enterprise"], hook: "Sent deck; awaiting reply", weeksAgo: 3, daysQuiet: 8 },
  { owner: "alice", name: "Zoe Blake", company: "Sunday Goods", role: "Head of Growth", email: "zoe@sundaygoods.co", stage: "contacted", tags: ["dtc", "warm"], hook: "Warm intro; sample sent", weeksAgo: 1, daysQuiet: 3 },
  { owner: "alice", name: "Ravi Shah", company: "Kite", role: "Founder", email: "ravi@kite.co", stage: "contacted", tags: ["saas"], hook: "Sent samples; awaiting reply", weeksAgo: 2, daysQuiet: 7 },
  // queued (hook digest; a couple due, one snoozed)
  { owner: "alice", name: "Lucas Meyer", company: "Nordic Studio", role: "Founder", email: "lucas@nordicstudio.co", stage: "queued", tags: ["lisbon", "warm"], hook: "Warm Lisbon intro — pitching creative for spring launch", weeksAgo: 0, daysQuiet: 1 },
  { owner: "alice", name: "Isabel Cruz", company: "Verde Wellness", role: "CEO", email: "isabel@verde.co", stage: "queued", tags: ["dtc"], hook: "Cold — strong wellness fit", weeksAgo: 0, daysQuiet: 3 },
  { owner: "alice", name: "Karl Anders", company: "Volt Mobility", role: "Head of Marketing", linkedinUrl: "https://www.linkedin.com/in/karlanders", stage: "queued", tags: ["enterprise"], hook: "Referral from Daniel", weeksAgo: 0, daysQuiet: 2 },
  { owner: "alice", name: "Fatima Noor", company: "Wildflower", role: "Brand Lead", email: "fatima@wildflower.co", stage: "queued", tags: ["dtc"], hook: "Cold outreach queued", weeksAgo: 0, daysQuiet: 4 },
  { owner: "alice", name: "Sam Rivera", company: "Drift Coffee", role: "Founder", email: "sam@driftcoffee.co", stage: "queued", tags: ["warm"], hook: "Met at expo — follow up", weeksAgo: 0, daysQuiet: 1 },
  { owner: "alice", name: "Yuki Tanaka", company: "Mono Studio", role: "Creative Director", linkedinUrl: "https://www.linkedin.com/in/yukitanaka", stage: "queued", tags: ["saas"], hook: "Cold — design-forward brand", weeksAgo: 0, daysQuiet: 5 },
  { owner: "alice", name: "Grace Lee", company: "Harborview", role: "VP Growth", email: "grace@harborview.io", stage: "queued", tags: ["enterprise"], hook: "Queued — enterprise pilot idea", weeksAgo: 0, daysQuiet: 2 },
  { owner: "alice", name: "Diego Torres", company: "Sol Skincare", role: "Founder", email: "diego@solskin.co", stage: "queued", tags: ["dtc", "lisbon"], hook: "Warm intro pending", weeksAgo: 0, daysQuiet: 6, snoozeDays: 4 },
];

const BOB_ENTRIES: Entry[] = [
  { owner: "bob", name: "Tom Becker", company: "Hearth", role: "Marketing Lead", email: "tom@hearth.co", stage: "replied", tags: ["enterprise"], hook: "Pitched holiday campaign", outreach: "Hi Tom — holidays are coming; we can turn around a campaign set fast. Worth a look?", reply: "Appreciate it, but not now — heads-down until our Q3 launch. Reconnect after?", gapH: 8, weeksAgo: 1 },
  { owner: "bob", name: "Carla Mendes", company: "Bright & Bold", role: "Founder", email: "carla@brightbold.co", stage: "replied", tags: ["dtc"], hook: "Sample sent", outreach: "Hi Carla — sent a 3-asset sample for Bright & Bold's next drop.", reply: "Love these! What's pricing, and can you do a rush 5-day batch?", gapH: 5, weeksAgo: 1 },
  { owner: "bob", name: "Victor Hugo", company: "Pulse Fitness", role: "CMO", linkedinUrl: "https://www.linkedin.com/in/victorhugo", stage: "replied", tags: ["enterprise"], hook: "Referral from Rachel", outreach: "Hi Victor — referred by Rachel. Sharing sample creative for Pulse.", reply: "Interested — let's explore a pilot. Send next steps.", gapH: 22, weeksAgo: 2 },
  { owner: "bob", name: "Nadia Popova", company: "Aster Home", role: "Head of Brand", email: "nadia@asterhome.co", stage: "meeting", tags: ["dtc"], hook: "Discovery scheduled", outreach: "Hi Nadia — sharing a creative direction for Aster. 30 min to review?", reply: "Yes — Wednesday works. Send an agenda.", gapH: 14, meetingInDays: 0, weeksAgo: 1 },
  { owner: "bob", name: "Oscar Lindqvist", company: "Nord Supply", role: "Founder", linkedinUrl: "https://www.linkedin.com/in/oscarlindqvist", stage: "meeting", tags: ["enterprise", "warm"], hook: "Warm intro from Karl", outreach: "Hi Oscar — warm intro from Karl. We'd love to help Nord's rebrand.", reply: "Let's chat next week — Thursday?", gapH: 30, meetingInDays: 2, weeksAgo: 2 },
  { owner: "bob", name: "Nina Alvarez", company: "Craft & Co", role: "Owner", linkedinUrl: "https://www.linkedin.com/in/ninaalvarez", stage: "won", tags: ["warm"], hook: "Closed — ongoing retainer", outreach: "Hi Nina — proposal for an ongoing creative retainer.", reply: "Approved — let's start next month.", gapH: 24, weeksAgo: 5 },
  { owner: "bob", name: "Paulo Costa", company: "Maré", role: "Founder", email: "paulo@mare.co", stage: "won", tags: ["lisbon"], hook: "Closed — summer campaign", outreach: "Olá Paulo — proposal for Maré's summer campaign.", reply: "Sim! Let's go.", gapH: 36, weeksAgo: 6 },
  { owner: "bob", name: "Ella Foster", company: "Wild Bloom", role: "Growth Lead", email: "ella@wildbloom.co", stage: "contacted", tags: ["dtc"], hook: "Sent samples; no reply", weeksAgo: 1, daysQuiet: 5 },
  { owner: "bob", name: "Hiro Sato", company: "Kudo", role: "CMO", email: "hiro@kudo.io", stage: "contacted", tags: ["saas"], hook: "Followed up; quiet", weeksAgo: 2, daysQuiet: 7 },
  { owner: "bob", name: "Amara Diallo", company: "Sable", role: "Founder", linkedinUrl: "https://www.linkedin.com/in/amaradiallo", stage: "contacted", tags: ["dtc"], hook: "Pitched on LinkedIn", weeksAgo: 1, daysQuiet: 4 },
  { owner: "bob", name: "Finn O'Brien", company: "Harvest", role: "Marketing Director", email: "finn@harvest.co", stage: "contacted", tags: ["enterprise"], hook: "Sent deck", weeksAgo: 3, daysQuiet: 9 },
  { owner: "bob", name: "Lena Vogel", company: "Aurora", role: "Head of Brand", email: "lena@aurora.co", stage: "contacted", tags: ["dtc", "warm"], hook: "Warm; sample sent", weeksAgo: 1, daysQuiet: 3 },
  { owner: "bob", name: "Rohan Mehta", company: "Tidal", role: "Founder", email: "rohan@tidal.co", stage: "queued", tags: ["saas"], hook: "Cold — SaaS creative", weeksAgo: 0, daysQuiet: 2 },
  { owner: "bob", name: "Clara Nunes", company: "Bloom Rio", role: "CEO", email: "clara@bloomrio.co", stage: "queued", tags: ["dtc", "lisbon"], hook: "Warm intro pending", weeksAgo: 0, daysQuiet: 1 },
  { owner: "bob", name: "Max Hoffmann", company: "Peak", role: "Head of Growth", linkedinUrl: "https://www.linkedin.com/in/maxhoffmann", stage: "queued", tags: ["enterprise"], hook: "Referral queued", weeksAgo: 0, daysQuiet: 4 },
  { owner: "bob", name: "Ida Larsen", company: "Frost", role: "Brand Lead", email: "ida@frost.co", stage: "queued", tags: ["dtc"], hook: "Cold outreach queued", weeksAgo: 0, daysQuiet: 3 },
  { owner: "bob", name: "Theo Almeida", company: "Lume", role: "Founder", email: "theo@lume.co", stage: "queued", tags: ["lisbon", "warm"], hook: "Met at expo", weeksAgo: 0, daysQuiet: 1 },
  { owner: "bob", name: "Priyanka Rao", company: "Nimbus", role: "VP Marketing", email: "priyanka@nimbus.io", stage: "queued", tags: ["enterprise"], hook: "Enterprise pilot idea", weeksAgo: 0, daysQuiet: 5, snoozeDays: 3 },
];

// ---- Helpers -------------------------------------------------------------

const sessionFor = (o: "alice" | "bob") => (o === "alice" ? ALICE : BOB);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");
function todayAt(hour: number): Date {
  const d = new Date();
  d.setHours(hour, 0, 0, 0);
  return d;
}

async function ensureContact(s: AppSession, e: Entry, channel: Channel): Promise<Contact> {
  const board = await getBoard(s, s.userId);
  const email = e.email?.toLowerCase() ?? null;
  const found = board.find((c) => (email && c.email === email) || c.name === e.name);
  return (
    found ??
    addContact(s, {
      name: e.name,
      company: e.company,
      role_title: e.role,
      channel,
      email: e.email ?? null,
      linkedin_url: e.linkedinUrl ?? null,
      hook: e.hook,
    })
  );
}

async function resetContact(s: AppSession, id: string) {
  await withUser({ userId: s.userId, role: "member" }, async (c) => {
    await c.query(`DELETE FROM task WHERE contact_id = $1`, [id]);
    await c.query(`DELETE FROM journal_event WHERE contact_id = $1`, [id]);
    await c.query(`UPDATE contact SET snooze_until = NULL, next_meeting_at = NULL, unread = false WHERE id = $1`, [id]);
  });
}

async function backdate(
  s: AppSession,
  id: string,
  opts: { created: Date; sentAt: Date; replyAt?: Date; lastActivity: Date },
) {
  await withUser({ userId: s.userId, role: "member" }, async (c) => {
    await c.query(`UPDATE contact SET created_at = $2, last_activity_at = $3 WHERE id = $1`, [
      id,
      opts.created.toISOString(),
      opts.lastActivity.toISOString(),
    ]);
    await c.query(`UPDATE journal_event SET occurred_at = $2 WHERE contact_id = $1 AND kind = 'sent'`, [id, opts.sentAt.toISOString()]);
    if (opts.replyAt) {
      await c.query(`UPDATE journal_event SET occurred_at = $2 WHERE contact_id = $1 AND kind = 'reply'`, [id, opts.replyAt.toISOString()]);
    }
    await c.query(`UPDATE journal_event SET occurred_at = $2 WHERE contact_id = $1 AND kind IN ('meeting','note','moved')`, [
      id,
      opts.lastActivity.toISOString(),
    ]);
  });
}

async function receiveReply(s: AppSession, e: Entry, channel: Channel) {
  const key = `showcase-${e.owner}-${slug(e.name)}`;
  if (channel === "email" && e.email) {
    await applyInboundReply(s.userId, { senderEmail: e.email, threadId: key, messageId: key, snippet: e.reply! });
  } else if (e.linkedinUrl) {
    await logLinkedInTouch(s.userId, { direction: "received", text: e.reply!, linkedinUrl: e.linkedinUrl, externalId: key });
  }
}

async function seedEntry(e: Entry) {
  const s = sessionFor(e.owner);
  const channel: Channel = e.linkedinUrl ? "linkedin" : "email";
  const c = await ensureContact(s, e, channel);
  // Normalize a found-existing contact to the dataset so reply-matching (by
  // email / linkedin_url) works and details are consistent.
  await withUser({ userId: s.userId, role: "member" }, async (cl) => {
    await cl.query(
      `UPDATE contact SET email = $2, linkedin_url = $3, company = $4, role_title = $5, channel = $6, digest = $7 WHERE id = $1`,
      [c.id, e.email?.toLowerCase() ?? null, e.linkedinUrl ?? null, e.company, e.role, channel, e.hook],
    );
  });
  await resetContact(s, c.id);
  await setTags(s, c.id, e.tags);

  const created = new Date(NOW - e.weeksAgo * 7 * DAY);
  const sentAt = created;
  let replyAt: Date | undefined;
  let lastActivity = new Date(NOW - (e.daysQuiet ?? 1) * DAY);

  if (e.outreach) await addEvent(s, c.id, "sent", e.outreach);
  if (e.reply) {
    replyAt = new Date(created.getTime() + (e.gapH ?? 12) * 3_600_000);
    await receiveReply(s, e, channel);
  }

  if (e.stage === "replied") {
    lastActivity = replyAt ?? lastActivity; // keep unread
  } else if (e.stage === "meeting") {
    await markRead(s, c.id);
    const m = e.meetingInDays === 0 ? todayAt(15) : new Date(NOW + (e.meetingInDays ?? 2) * DAY);
    await scheduleMeeting(s, c.id, m);
    await moveCard(s, c.id, "meeting");
    lastActivity = replyAt ? new Date(replyAt.getTime() + DAY) : lastActivity;
  } else if (e.stage === "won") {
    await markRead(s, c.id);
    await addEvent(s, c.id, "meeting", "Signed — kicking off");
    await moveCard(s, c.id, "won");
    lastActivity = new Date(created.getTime() + 3 * DAY);
  } else if (e.stage === "contacted") {
    if (!e.outreach) await addEvent(s, c.id, "sent", `Reached out — ${e.hook}`);
    await moveCard(s, c.id, "contacted");
    lastActivity = new Date(NOW - (e.daysQuiet ?? 5) * DAY);
  }
  // queued: nothing (digest = hook)

  if (e.snoozeDays) await snoozeCard(s, c.id, new Date(NOW + e.snoozeDays * DAY));
  await backdate(s, c.id, { created, sentAt, replyAt, lastActivity });
  return c.id;
}

async function report(s: AppSession) {
  const board = await getBoard(s, s.userId);
  const by = (st: Stage) => board.filter((c) => c.stage === st).length;
  const enriched = board.filter((c) => c.has_draft);
  console.log(`\n${s.name}: ${board.length} contacts — queued ${by("queued")} · reached ${by("contacted")} · replied ${by("replied")} · in-talks ${by("meeting")} · closed ${by("won")}`);
  console.log(`  unread ${board.filter((c) => c.unread).length} · enriched (AI drafts) ${enriched.length}: ${enriched.slice(0, 6).map((c) => c.name).join(", ")}`);
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL not set");
  if (!aiEnabled()) throw new Error("GROQ_API_KEY not set — nothing to enrich");
  const entries = [...ALICE_ENTRIES, ...BOB_ENTRIES];

  console.log(`seeding ${entries.length} demo contacts (app-role, RLS-clean, backdated)…`);
  for (const e of entries) await seedEntry(e);

  const toEnrich = entries.filter((e) => e.stage === "replied" || e.stage === "meeting");
  console.log(`enriching ${toEnrich.length} thread-bearing cards with live Groq…`);
  for (const e of toEnrich) {
    const s = sessionFor(e.owner);
    const board = await getBoard(s, s.userId);
    const c = board.find((x) => x.name === e.name);
    if (!c) continue;
    await enrichContact(s, c.id);
    if (e.stage === "meeting") {
      const ctx = await buildLeadContext(s, c.id);
      if (ctx) {
        const brief = await generateBrief(ctx);
        if (brief) await upsertContactAI(s, c.id, { brief });
      }
    }
  }

  await report(ALICE);
  await report(BOB);
  console.log("\n✓ done — log in as the founder, use the owner selector to view Alice/Bob.");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("✗ showcase-ai failed:", err);
    process.exit(1);
  });
