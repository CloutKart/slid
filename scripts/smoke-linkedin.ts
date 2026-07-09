/**
 * Phase 5 verification:
 *  - ingest tokens: seeded token resolves to its owner; rotate invalidates the old
 *  - logLinkedInTouch: match by profile URL, match by name, create-on-no-match,
 *    dedupe by externalId, inbound → Replied, outbound advances queued
 *  - the NO-AUTOMATION invariant: lib/linkedin.ts makes no outbound HTTP at all
 *
 * Usage: npx tsx scripts/smoke-linkedin.ts   (needs DATABASE_URL)
 * Run AFTER npm run db:apply.
 */
import { readFileSync } from "node:fs";
import {
  ensureIngestToken,
  logLinkedInTouch,
  ownerForIngestToken,
  rotateIngestToken,
} from "@/lib/linkedin";
import { getBoard, getContactJournal } from "@/lib/queries";
import type { AppSession } from "@/lib/session";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const A = "00000000-0000-0000-0000-00000000000a";
const ALICE: AppSession = { userId: A, role: "member", name: "Alice" };
const MARCUS_ID = "a0000000-0000-0000-0000-000000000003";
const MARCUS_URL = "https://www.linkedin.com/in/marcuscole";

let failures = 0;
function check(label: string, ok: boolean) {
  console.log(`${ok ? "  ✓" : "  ✗"} ${label}`);
  if (!ok) failures++;
}

async function main() {
  console.log("no-automation invariant:");
  const src = readFileSync(new URL("../src/lib/linkedin.ts", import.meta.url), "utf8");
  check("lib/linkedin.ts contains no fetch/http (cannot send or scrape)", !/\bfetch\s*\(|https?:\/\/(www\.)?linkedin/i.test(src));

  console.log("ingest tokens:");
  const t0 = await ensureIngestToken(ALICE);
  check("ensureIngestToken returns a token", !!t0);
  check("token resolves to its owner", (await ownerForIngestToken(t0)) === A);
  check("unknown token → null", (await ownerForIngestToken("slk_nope")) === null);
  const t1 = await rotateIngestToken(ALICE);
  check("rotate produces a new token that resolves", t1 !== t0 && (await ownerForIngestToken(t1)) === A);
  check("rotate invalidates the old token", (await ownerForIngestToken(t0)) === null);

  console.log("log a touch — match by profile URL:");
  const ext1 = `li-${Date.now()}-a`;
  const r1 = await logLinkedInTouch(A, { direction: "sent", linkedinUrl: MARCUS_URL, text: "Sent a note on LinkedIn", externalId: ext1 });
  check("matched Marcus by URL (no new card)", r1.contactId === MARCUS_ID && !r1.created);
  const dup = await logLinkedInTouch(A, { direction: "sent", linkedinUrl: MARCUS_URL, text: "dup", externalId: ext1 });
  check("same externalId deduped", dup.duplicate === true);
  const journal = await getContactJournal(ALICE, MARCUS_ID);
  check("touch appears in Marcus's journal", journal.some((e) => e.kind === "sent" && e.body === "Sent a note on LinkedIn"));

  console.log("match by name (no URL):");
  const r2 = await logLinkedInTouch(A, { direction: "sent", name: "Marcus Cole", text: "Follow-up ping", externalId: `li-${Date.now()}-b` });
  check("matched Marcus by name", r2.contactId === MARCUS_ID && !r2.created);

  console.log("create-on-no-match + inbound → Replied:");
  const stamp = Date.now();
  const url = `https://www.linkedin.com/in/newperson-${stamp}`;
  const created = await logLinkedInTouch(A, { direction: "sent", name: `New Person ${stamp}`, linkedinUrl: url, text: "First outreach", externalId: `li-${stamp}-c` });
  check("created a new LinkedIn card", created.created === true);
  const board1 = await getBoard(ALICE, A);
  const fresh = board1.find((c) => c.id === created.contactId);
  check("new card is LinkedIn + advanced queued→contacted by outbound", fresh?.channel === "linkedin" && fresh?.stage === "contacted");

  const inbound = await logLinkedInTouch(A, { direction: "received", linkedinUrl: url, text: "They replied on LinkedIn", externalId: `li-${Date.now()}-d` });
  check("inbound matched the same card", inbound.contactId === created.contactId);
  const board2 = await getBoard(ALICE, A);
  const replied = board2.find((c) => c.id === created.contactId);
  check("inbound moved the card to Replied + unread", replied?.stage === "replied" && replied?.unread === true);
}

main()
  .then(() => {
    console.log(failures === 0 ? "\n✓ Phase 5 smoke passed" : `\n✗ ${failures} check(s) failed`);
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.error("✗ smoke-linkedin failed to run:", err);
    process.exit(1);
  });
