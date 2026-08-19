// Minimal Gmail client — hand-rolled over fetch to keep the dependency surface
// small (brief §5). Reads: watch/stop, history.list, messages.get. Writes: only
// messages.send, and only when a human clicks Send in the composer — slid never
// sends on its own and never scrapes. Pure helpers (decode/parse/match/MIME) are
// exported for tests.

import { randomBytes } from "node:crypto";
import { isMachineryAddress, isWarmupLabelled, isWarmupSubject, type TagConfig } from "@/lib/outbound-tags";

const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GMAIL_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const GMAIL_UPLOAD = "https://gmail.googleapis.com/upload/gmail/v1/users/me";

/** Gmail rejects a plain messages.send body over ~5 MB; above this we switch to
 *  the resumable/multipart media-upload endpoint. */
const SIMPLE_SEND_LIMIT = 5 * 1024 * 1024;

// ---- Pub/Sub push envelope ------------------------------------------------

export type PubSubPush = { message?: { data?: string }; subscription?: string };
export type GmailNotification = { emailAddress: string; historyId: string };

/** Decode a Gmail Pub/Sub push into { emailAddress, historyId }, or null. */
export function decodePubSub(body: PubSubPush): GmailNotification | null {
  const data = body?.message?.data;
  if (!data) return null;
  try {
    const json = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
    if (json && typeof json.emailAddress === "string" && json.historyId != null) {
      return { emailAddress: json.emailAddress, historyId: String(json.historyId) };
    }
  } catch {
    /* malformed */
  }
  return null;
}

// ---- Pure message helpers -------------------------------------------------

export type ParsedMessage = {
  id: string;
  threadId: string;
  from: string | null;
  fromEmail: string | null;
  /** Parsed To: header — who a SENT message went to (see outboundVerdict). */
  toRecipients: Recipient[];
  /** Set when this message answers another; its absence is what marks a message
   *  as the START of a thread, i.e. outreach rather than a reply. */
  inReplyTo: string | null;
  subject: string | null;
  snippet: string;
  /** The reply's actual text: text/plain body, quoted history stripped, entities
   *  decoded. Falls back to the (decoded) snippet when no body part is present. */
  body: string;
  /** Set when this is a Google Calendar notification (RSVP / invite / update):
   *  a short journal line to log instead of the noisy notification body. */
  calendarNotice: CalendarNotice | null;
  /** Raw `message/delivery-status` part, when the message is a bounce report.
   *  Parsed by parseDeliveryStatus into the failed address + status code. */
  deliveryStatus: string | null;
  labelIds: string[];
  /** When Gmail received it, epoch ms. The Date: header is the sender's clock
   *  and can be anything; this one is the server's. Used when replaying an old
   *  message, so the card is dated when the mail was sent rather than when the
   *  replay happened. */
  internalDate: number | null;
  /** Bulk-mail headers, lowercased and present only when the message carried
   *  them. These are what separate "a person wrote to you" from "a system sent
   *  you something": RFC 2919/2369 list headers and RFC 3834 auto-submitted are
   *  the honest, provider-independent markers of machine mail. */
  bulk: {
    listUnsubscribe: boolean;
    listId: boolean;
    /** `Precedence: bulk | list | junk`. */
    precedenceBulk: boolean;
    /** `Auto-Submitted:` anything other than "no". */
    autoSubmitted: boolean;
  };
  /** Cc:, so "was this actually addressed to me" can be answered. */
  ccRecipients: Recipient[];
};

/** Extract a bare address from a `From` header ("Name <a@b.com>" → "a@b.com"). */
export function parseEmail(from: string | null): string | null {
  if (!from) return null;
  const angle = from.match(/<([^>]+)>/);
  const raw = (angle ? angle[1] : from).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) ? raw : null;
}

/** Extract the display name from a `From` header ("Name <a@b.com>" → "Name"). */
export function parseName(from: string | null): string | null {
  if (!from) return null;
  const m = from.match(/^\s*"?([^"<]+?)"?\s*<[^>]+>/);
  return m ? m[1].trim() : null;
}

/**
 * Where Gmail filed this message — the only placement signal that is real
 * rather than reported.
 *
 * Gmail exposes labels for authorised mailboxes ONLY, so this answers "where did
 * mail to an inbox slid is connected to land". It can say nothing about a
 * third-party seed inbox (Instantly's, for instance); that has to be entered by
 * hand from whatever tool ran the test.
 *
 * Returns null for a message that is neither delivered nor filtered — our own
 * SENT copy, a draft — so the caller never records a placement for a message
 * that was never received anywhere.
 */
export function placementOf(labelIds: string[]): "inbox" | "spam" | "promotions" | null {
  if (labelIds.includes("SPAM")) return "spam";
  if (labelIds.includes("CATEGORY_PROMOTIONS")) return "promotions";
  if (labelIds.includes("INBOX")) return "inbox";
  return null;
}

/** True if a message is an inbound reply (not our own send/draft, not from us). */
export function isInboundReply(msg: ParsedMessage, mailbox: string): boolean {
  if (msg.labelIds.includes("SENT") || msg.labelIds.includes("DRAFT")) return false;
  if (!msg.fromEmail) return false;
  return msg.fromEmail !== mailbox.toLowerCase();
}

// ---- Bounce detection (pure) ----------------------------------------------
// A bounce is the single most damaging thing a sending domain can accumulate:
// mailbox providers read "keeps mailing addresses that don't exist" as "isn't
// checking their list", and act accordingly. slid is already reading the inbox
// these arrive in, so catching them is nearly free.
//
// The structured `message/delivery-status` part is the reliable source — it
// carries the failed address and an RFC 3463 status code — so it is preferred
// over scraping the human-readable body, which varies by provider.

export type BounceKind = "hard" | "soft";

export type Bounce = {
  kind: BounceKind;
  /** The address that failed, lowercased. */
  recipient: string;
  /** RFC 3463 status (e.g. "5.1.1"), when the report included one. */
  status: string | null;
  /** The server's own explanation, trimmed, for the journal line. */
  diagnostic: string | null;
};

/**
 * Parse a `message/delivery-status` body.
 *
 * The 5.x.x / 4.x.x distinction is the one that matters: 5 is permanent (the
 * address does not exist — never send there again), 4 is transient (full
 * mailbox, greylisting — worth retrying). Treating a soft bounce as fatal
 * would quietly delete live prospects, so they are recorded but not condemned.
 */
export function parseDeliveryStatus(dsn: string): Bounce | null {
  const recipient = dsn.match(/^Final-Recipient:\s*[^;]*;\s*(.+)$/im)?.[1]?.trim().replace(/^<|>$/g, "");
  if (!recipient) return null;
  const email = parseEmail(recipient);
  if (!email) return null;

  const status = dsn.match(/^Status:\s*([245]\.\d+\.\d+)/im)?.[1] ?? null;
  const action = dsn.match(/^Action:\s*(\w+)/im)?.[1]?.toLowerCase();
  const diagnostic = dsn.match(/^Diagnostic-Code:\s*(.+)$/im)?.[1]?.trim() ?? null;

  // Prefer the status code; fall back to Action: failed when it's absent.
  const hard = status ? status.startsWith("5") : action === "failed";
  return {
    kind: hard ? "hard" : "soft",
    recipient: email,
    status,
    diagnostic: diagnostic ? diagnostic.slice(0, 200) : null,
  };
}

/** True if this message is a delivery failure report rather than a real reply. */
export function isBounceMessage(msg: ParsedMessage): boolean {
  const from = (msg.fromEmail ?? "").toLowerCase();
  if (/^(mailer-daemon|postmaster)@/.test(from)) return true;
  if (msg.deliveryStatus) return true;
  // Some providers send from a normal address with a telltale subject.
  return /^(undeliverable|delivery status notification|returned mail|mail delivery failed)/i.test(
    (msg.subject ?? "").trim(),
  );
}

// ---- Outbound capture (pure) ----------------------------------------------
// Email you send from Gmail directly never touches slid, so the board silently
// under-reports your pipeline. Watching SENT closes that — but your Sent folder
// is not a prospect list. It also holds mail to your co-founder, your accountant,
// and every "thanks!" you've ever written, so the rules below are deliberately
// strict: only a NEW thread, to a SMALL number of people, OUTSIDE your own
// domain, none of them robots. Everything else is either journaled onto a card
// that already exists or ignored.

export type Recipient = { name: string | null; email: string };

/** Same shape parseEmail accepts — used to spot a "display name" that is really
 *  just the address repeated back. */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Local-parts that are plainly machinery, not a person worth tracking. */
const AUTOMATED_LOCALPARTS =
  /^(no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|bounce[s]?|notifications?|automated|alerts?|noreply)$/i;

/** At most this many To: recipients before we treat it as a group mail. */
export const MAX_OUTBOUND_RECIPIENTS = 3;

/**
 * Split a To/Cc header into recipients, honouring quoted display names that
 * contain commas ("Meyer, Lucas" <lucas@x.co>) — splitting naively on "," turns
 * one person into two broken halves.
 */
export function parseRecipients(header: string | null): Recipient[] {
  if (!header) return [];
  const parts: string[] = [];
  let buf = "";
  let inQuotes = false;
  let inAngle = false;
  for (const ch of header) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === "<") inAngle = true;
    else if (ch === ">") inAngle = false;
    if (ch === "," && !inQuotes && !inAngle) {
      parts.push(buf);
      buf = "";
      continue;
    }
    buf += ch;
  }
  parts.push(buf);

  const out: Recipient[] = [];
  const seen = new Set<string>();
  for (const raw of parts) {
    const email = parseEmail(raw);
    if (!email || seen.has(email)) continue;
    seen.add(email);
    // Gmail writes `someone@x.com <someone@x.com>` when it has no contact name
    // for an address, and parseName happily reports that as the display name.
    // An address is not a name — report none, so the caller falls through to
    // deriving something readable from the local part.
    const display = parseName(raw);
    const name = display && !EMAIL_SHAPE.test(display) ? display : null;
    out.push({ name, email });
  }
  return out;
}

/**
 * The best human-readable name for a recipient.
 *
 * Prefers a real display name; otherwise makes the local part presentable
 * ("lucas.meyer" → "Lucas Meyer", "zenngeist" → "Zenngeist"), which beats
 * showing a raw address on the card. Falls back to the address only when the
 * local part yields nothing usable.
 */
export function recipientDisplayName(r: Recipient): string {
  const given = r.name?.trim();
  if (given) return given;
  const local = r.email.slice(0, r.email.lastIndexOf("@"));
  const derived = local
    .split(/[._\-+]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ")
    .trim();
  return derived || r.email;
}

/** True if this message is one the mailbox owner sent themselves. */
export function isOutboundSend(msg: ParsedMessage, mailbox: string): boolean {
  if (!msg.labelIds.includes("SENT")) return false;
  if (msg.labelIds.includes("DRAFT")) return false;
  if (!msg.fromEmail) return false;
  return msg.fromEmail === mailbox.toLowerCase();
}

/** The domain half of an address, lowercased. */
export function domainOf(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1).toLowerCase();
}

export type OutboundVerdict =
  | { capture: true; recipients: Recipient[] }
  | { capture: false; reason: string };

/**
 * Decide whether a sent message should be allowed to CREATE cards.
 *
 * Says no to: replies (you didn't start it — that's a conversation someone else
 * opened, not outreach), group mail, your own colleagues, and robots. Note that
 * a "no" here only blocks card CREATION — the caller still journals the send
 * onto a card that already exists, which is how follow-ups keep their history.
 */
export function outboundVerdict(msg: ParsedMessage, mailbox: string): OutboundVerdict {
  if (msg.inReplyTo) return { capture: false, reason: "reply, not a new thread" };

  const all = msg.toRecipients;
  if (all.length === 0) return { capture: false, reason: "no To: recipients" };
  if (all.length > MAX_OUTBOUND_RECIPIENTS) return { capture: false, reason: "group mail" };

  const ownDomain = domainOf(mailbox);
  const recipients = all.filter((r) => {
    if (r.email === mailbox.toLowerCase()) return false; // a note to yourself
    if (domainOf(r.email) === ownDomain) return false; // a colleague
    if (AUTOMATED_LOCALPARTS.test(r.email.slice(0, r.email.lastIndexOf("@")))) return false;
    // ESP infrastructure, VERP return-paths, deliverability probes — a machine
    // talking to a machine. These are a large share of a real Sent folder and
    // none of them is a person to follow up with.
    return !isMachineryAddress(r.email);
  });
  if (recipients.length === 0) return { capture: false, reason: "internal, automated or machinery recipients only" };

  return { capture: true, recipients };
}

// ---- Reply body extraction (pure) -----------------------------------------
// Gmail's `snippet` is a short, HTML-escaped preview — it truncates mid-sentence
// and shows raw entities (&#39;, &quot;, …). For the journal + AI we want the
// real message text, so we walk the MIME payload for the text/plain part, drop
// the quoted history, and decode entities.

function codePoint(n: number): string {
  try {
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
  } catch {
    return "";
  }
}

/** Decode HTML/XML character entities (numeric, hex, and the common named ones).
 *  Numeric passes run first so "&amp;#39;" stays a literal "&#39;". */
export function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, d) => codePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => codePoint(parseInt(h, 16)))
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

type MessagePart = { mimeType?: string; body?: { data?: string }; parts?: MessagePart[] };

function b64urlDecode(data: string): string {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "");
}

function findMimePart(part: MessagePart, mime: string): string | null {
  if (part.mimeType === mime && part.body?.data) return b64urlDecode(part.body.data);
  for (const p of part.parts ?? []) {
    const found = findMimePart(p, mime);
    if (found) return found;
  }
  return null;
}

/** Best plaintext for a payload: prefer text/plain, else tag-stripped text/html,
 *  else the single-part body. Empty string when nothing decodable is present. */
export function extractBody(payload: MessagePart): string {
  const plain = findMimePart(payload, "text/plain");
  if (plain) return plain;
  const html = findMimePart(payload, "text/html");
  if (html) return stripHtml(html);
  if (payload.body?.data) return b64urlDecode(payload.body.data);
  return "";
}

/** Drop the quoted history from a reply — keep only what the sender just wrote. */
export function stripQuotedReply(text: string): string {
  const kept: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*On .+wrote:\s*$/.test(line)) break; // Gmail: "On <date> <name> wrote:"
    if (/^\s*-{2,}\s*Original Message\s*-{2,}/i.test(line)) break; // Outlook
    if (/^\s*>/.test(line)) continue; // quoted line
    kept.push(line);
  }
  return kept.join("\n");
}

/** Full pipeline: strip quotes, decode entities, tidy whitespace, cap length. */
export function cleanBody(raw: string): string {
  return decodeEntities(stripQuotedReply(raw))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 4000);
}

// ---- Calendar notifications (pure) ----------------------------------------
// Google Calendar auto-emails the organizer on RSVPs/invites/updates. These are
// long boilerplate (guest lists, view/settings links, encoded event ids) and are
// NOT a prospect reply — so we log a one-line summary instead of the body, and
// never flag the card unread or move it to Replied.

export type CalendarNotice = { response: "accepted" | "declined" | "tentative" | null; summary: string };

const RSVP_SUBJECT = /^(Accepted|Declined|Tentative|Invitation|Updated invitation|Canceled|Cancelled):\s*(.*)$/i;

/** If this looks like a Google Calendar notification, return a short journal line
 *  (+ the RSVP response, if any); else null. Detected by a text/calendar MIME
 *  part, the calendar-notification sender, or an RSVP/invite subject prefix. */
export function parseCalendarNotice(opts: {
  from: string | null;
  subject: string | null;
  hasCalendarPart: boolean;
}): CalendarNotice | null {
  const subject = (opts.subject ?? "").trim();
  const m = subject.match(RSVP_SUBJECT);
  const fromCalBot = (opts.from ?? "").toLowerCase().includes("calendar-notification@google.com");
  if (!opts.hasCalendarPart && !fromCalBot && !m) return null;

  const who = parseName(opts.from) || "A guest";
  const verb = m?.[1]?.toLowerCase();
  const title = (m?.[2]?.trim() || subject || "the meeting").slice(0, 120);
  if (verb === "accepted" || verb === "declined" || verb === "tentative") {
    return { response: verb, summary: `📅 ${who} ${verb} — ${title}` };
  }
  return { response: null, summary: `📅 ${subject || title}`.slice(0, 140) };
}

// ---- Network calls --------------------------------------------------------

/** Mint a fresh access token from a stored refresh token. */
export async function refreshAccessToken(refreshToken: string): Promise<string> {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error("GOOGLE_CLIENT_ID/SECRET not set");
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  if (!res.ok) throw new Error(`token refresh failed: ${res.status} ${await res.text()}`);
  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token) throw new Error("token refresh returned no access_token");
  return json.access_token;
}

async function gapi<T>(accessToken: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${GMAIL_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`gmail ${path} -> ${res.status}: ${body.slice(0, 300)}`);
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }
  return res.json() as Promise<T>;
}

/** Register a mailbox watch against a Pub/Sub topic. Expires within 7 days.
 *  SENT is watched alongside INBOX so outreach you send straight from Gmail —
 *  never touching slid — still lands on the board (see applyOutboundSend).
 *
 *  SPAM is watched too, and only for placement: mail Gmail filters there never
 *  reaches INBOX, so without it a spam-foldered message produces no notification
 *  at all and slid would report "nothing arrived" for something that did. The
 *  webhook records where it landed and stops — spam never creates a card, moves
 *  a stage, or raises an unread badge. */
export async function watchMailbox(
  accessToken: string,
  topicName: string,
): Promise<{ historyId: string; expiration: string }> {
  return gapi(accessToken, "/watch", {
    method: "POST",
    body: JSON.stringify({
      topicName,
      labelIds: ["INBOX", "SENT", "SPAM"],
      labelFilterAction: "include",
    }),
  });
}

export async function stopWatch(accessToken: string): Promise<void> {
  await gapi(accessToken, "/stop", { method: "POST", body: "{}" });
}

// ---- Labels ----------------------------------------------------------------
//
// A message carries label IDS. Gmail's own labels are ids you can read —
// "INBOX", "SPAM", "SENT" — but a label a person made is an opaque "Label_9",
// and the only way to learn it means "Apollo Mailwarming" is to ask for the
// mailbox's label list. Covered by gmail.readonly, so nothing needs re-granting.

export type GmailLabel = { id: string; name: string };

/** The mailbox's labels, id → name. Includes Gmail's own, which map to
 *  themselves. */
export async function listLabels(accessToken: string): Promise<Map<string, string>> {
  const json = await gapi<{ labels?: GmailLabel[] }>(accessToken, "/labels");
  return new Map((json.labels ?? []).map((l) => [l.id, l.name]));
}

/**
 * listLabels, cached per mailbox.
 *
 * Labels are near-static and the webhook fires per message, so asking every
 * time would add a round-trip to each one for an answer that changes maybe
 * twice a year. The TTL exists so a label created today starts working today
 * without a deploy.
 *
 * Module-level, therefore per server instance, which is the right scope: it is
 * a cache, so a cold instance is slower, never wrong.
 */
const LABEL_TTL_MS = 10 * 60_000;
const labelCache = new Map<string, { at: number; labels: Map<string, string> }>();

export async function labelNamesFor(
  accessToken: string,
  mailbox: string,
  labelIds: string[],
): Promise<string[]> {
  const key = mailbox.toLowerCase();
  const hit = labelCache.get(key);
  let labels = hit && Date.now() - hit.at < LABEL_TTL_MS ? hit.labels : null;
  if (!labels) {
    labels = await listLabels(accessToken);
    labelCache.set(key, { at: Date.now(), labels });
  }
  // An id with no entry is dropped rather than passed through: a raw "Label_9"
  // is not a name, and letting it reach a name comparison would let a config
  // typo match an id by accident.
  return labelIds.map((id) => labels!.get(id)).filter((n): n is string => !!n);
}

/** Test seam: drop the cache so a test can change what listLabels returns. */
export function clearLabelCache(): void {
  labelCache.clear();
}

/**
 * The warmup gate, as one call: resolve the message's label ids and ask whether
 * any of them is a warmup pool.
 *
 * Two signals, because two warmup networks in the same mailbox announced
 * themselves two different ways. One definition, because both callers — the
 * webhook and recapture-sent — must refuse exactly the same mail. A re-import that let warmup back in behind the
 * real outreach would undo the gate a message at a time.
 *
 * Best-effort by design: a label list that cannot be read answers `false`, so a
 * lookup failure processes the message as before rather than dropping mail.
 */
export async function isWarmupLabelledMessage(
  accessToken: string,
  mailbox: string,
  msg: Pick<ParsedMessage, "labelIds" | "subject">,
  config: TagConfig,
): Promise<boolean> {
  // Subject first: it costs nothing, and it is the only signal for a pool that
  // does not label its mail at all.
  if (isWarmupSubject(msg.subject, config)) return true;
  if (config.warmupLabels.length === 0) return false;
  try {
    return isWarmupLabelled(await labelNamesFor(accessToken, mailbox, msg.labelIds), config);
  } catch (err) {
    console.error("[gmail] could not read labels; not treating as warmup:", err);
    return false;
  }
}

/**
 * Message ids matching a Gmail search query, newest first.
 *
 * Only used by scripts — the app itself is push-driven and never polls. It
 * exists so a send that slid missed, or lost, can be replayed through the same
 * capture path rather than typed back in by hand.
 */
export async function searchMessages(
  accessToken: string,
  query: string,
  max = 25,
): Promise<string[]> {
  const json = await gapi<{ messages?: { id: string }[] }>(
    accessToken,
    `/messages?q=${encodeURIComponent(query)}&maxResults=${Math.min(max, 100)}`,
  );
  return (json.messages ?? []).map((m) => m.id);
}

/**
 * Does this mailbox hold any message to or from `address` under one of these
 * labels?
 *
 * Asked per ADDRESS rather than by listing the label, because a warmup label
 * holds hundreds of thousands of messages and the board holds hundreds of
 * cards. Enumerating the label to find the cards is the same answer for four
 * orders of magnitude more requests.
 *
 * maxResults=1: this is an existence check, and the ids are of no interest.
 */
export async function hasMessageWithAddress(
  accessToken: string,
  labelIds: string[],
  address: string,
): Promise<boolean> {
  // Quoted so an address is matched whole; Gmail's search is otherwise happy to
  // tokenise it and match a different mailbox at the same domain. `{…}` is
  // Gmail's OR.
  const q = encodeURIComponent(`{to:"${address}" from:"${address}"}`);
  // One request per label, not one request listing them all: repeating
  // `labelIds` on messages.list is an AND, so asking for both labels at once
  // would only match a message filed under BOTH and quietly answer "no".
  for (const labelId of labelIds) {
    const json = await gapi<{ messages?: { id: string }[] }>(
      accessToken,
      `/messages?q=${q}&maxResults=1&labelIds=${encodeURIComponent(labelId)}`,
    );
    if ((json.messages ?? []).length > 0) return true;
  }
  return false;
}

export type HistoryRef = { id: string; threadId: string };

/**
 * How many messages one push may process.
 *
 * The cursor only moves after the batch is handled, so an unbounded batch is a
 * trap: a backlog big enough to outlast the function timeout never finishes,
 * the cursor never advances, and the next push replays the same window plus
 * whatever has arrived since. The backlog then only grows, and the mailbox
 * stops ingesting permanently — which is exactly what a mail-warming pool does
 * to a mailbox, because it generates thousands of messages nobody reads.
 *
 * With a cap and a cursor that moves to the last record actually handled,
 * progress is monotonic: each push drains a slice, and a backlog empties over
 * successive pushes instead of wedging.
 */
export const MAX_MESSAGES_PER_BATCH = 40;

export type AddedBatch = {
  refs: HistoryRef[];
  /** Where to move the cursor once these are handled — the last history record
   *  actually covered, NOT the notification's id, which would skip whatever the
   *  cap left behind. */
  cursor: string;
  /** True when the cap was hit and more is waiting. */
  more: boolean;
};

/** All messageAdded ids since startHistoryId (paginated, deduped). */
export async function listAddedMessages(
  accessToken: string,
  startHistoryId: string,
  maxMessages = MAX_MESSAGES_PER_BATCH,
): Promise<AddedBatch> {
  type HistoryResp = {
    history?: { id: string; messagesAdded?: { message?: { id: string; threadId: string } }[] }[];
    nextPageToken?: string;
    historyId?: string;
  };
  const out: HistoryRef[] = [];
  const seen = new Set<string>();
  let pageToken: string | undefined;
  let latest = startHistoryId;
  let more = false;

  outer: do {
    const q = new URLSearchParams({ startHistoryId, historyTypes: "messageAdded" });
    if (pageToken) q.set("pageToken", pageToken);
    const json = await gapi<HistoryResp>(accessToken, `/history?${q.toString()}`);

    for (const h of json.history ?? []) {
      // A whole record at a time. Stopping part-way through one and reporting
      // its id as the cursor would mark the rest of that record as done, and
      // those messages would never be seen again.
      for (const m of h.messagesAdded ?? []) {
        if (m.message?.id && !seen.has(m.message.id)) {
          seen.add(m.message.id);
          out.push({ id: m.message.id, threadId: m.message.threadId });
        }
      }
      if (h.id) latest = h.id;
      if (out.length >= maxMessages) {
        more = true;
        break outer;
      }
    }

    // Exhausted the history: the mailbox's own current id is the safe cursor,
    // and it is ahead of the last record, which matters when the tail of the
    // window held only message types we do not ask for.
    if (!json.nextPageToken && json.historyId) latest = json.historyId;
    pageToken = json.nextPageToken;
  } while (pageToken);

  return { refs: out, cursor: latest, more };
}

// ---- Outbound: MIME building (pure) ---------------------------------------

export type MailAttachment = { filename: string; mimeType: string; content: Buffer };

export type MimeInput = {
  from: string;
  to: string;
  subject: string;
  /** Plain-text body (the fallback half of the email). */
  text: string;
  /** Optional HTML body. When present the message is multipart/alternative, so
   *  mail clients render real formatting instead of literal Markdown asterisks. */
  html?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
  attachments?: MailAttachment[];
};

/**
 * Make a string safe to drop into a header (subjects, attachment filenames).
 *
 * Two jobs:
 *  - **Strip CR/LF.** A newline in a header value ends the header and starts a
 *    new one — a stray "\n" in an AI-suggested subject would either corrupt the
 *    message or inject a header outright. Folding whitespace is collapsed to a
 *    single space.
 *  - **RFC-2047 encode** anything that isn't plain ASCII, or that contains a
 *    quote/backslash (which would otherwise break the quoted `name=` and
 *    `filename=` parameters). Encoded words are capped at the RFC's 75-char
 *    limit and emitted as a folded sequence rather than one oversized word.
 */
export function encodeHeaderValue(value: string): string {
  const clean = value.replace(/[\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim();
  const bytes = Buffer.from(clean, "utf8");
  if (bytes.every((b) => b >= 32 && b < 127) && !/["\\]/.test(clean)) return clean;

  // "=?UTF-8?B?" + "?=" is 12 chars, so keep each word's base64 under 63 and
  // never split a multi-byte character across two words.
  const MAX_B64 = 60; // multiple of 4 → whole base64 quanta → whole input triples
  const words: string[] = [];
  for (let i = 0; i < bytes.length; i += (MAX_B64 / 4) * 3) {
    const slice = bytes.subarray(i, i + (MAX_B64 / 4) * 3);
    words.push(`=?UTF-8?B?${slice.toString("base64")}?=`);
  }
  return words.join("\r\n ");
}

/** base64 wrapped at 76 chars, as RFC 2045 requires for transport. */
function wrapBase64(b64: string): string {
  return (b64.match(/.{1,76}/g) ?? []).join("\r\n");
}

/** One base64 body sub-part, headers included. */
function bodyPart(contentType: string, content: string): Buffer {
  return Buffer.from(
    `Content-Type: ${contentType}; charset="UTF-8"\r\n` +
      `Content-Transfer-Encoding: base64\r\n\r\n` +
      `${wrapBase64(Buffer.from(content, "utf8").toString("base64"))}\r\n`,
    "utf8",
  );
}

/**
 * Build a complete RFC-822 message. Structure depends on what's present:
 *
 *   text only            → text/plain
 *   text + html          → multipart/alternative  (plain fallback + rendered HTML)
 *   … + attachments      → multipart/mixed wrapping the above, then the files
 *
 * Everything is base64-encoded so UTF-8 and binary survive transport intact.
 */
export function buildMimeMessage(input: MimeInput): Buffer {
  const attachments = input.attachments ?? [];
  const headers = [
    `From: ${input.from}`,
    `To: ${input.to}`,
    `Subject: ${encodeHeaderValue(input.subject)}`,
  ];
  if (input.inReplyTo) headers.push(`In-Reply-To: ${input.inReplyTo}`);
  if (input.references) headers.push(`References: ${input.references}`);
  headers.push("MIME-Version: 1.0");

  // The body: plain alone, or a plain/HTML alternative.
  let bodyHeaders: string[];
  let body: Buffer;
  if (input.html) {
    const alt = `slid_alt_${randomBytes(10).toString("hex")}`;
    bodyHeaders = [`Content-Type: multipart/alternative; boundary="${alt}"`];
    body = Buffer.concat([
      Buffer.from(`--${alt}\r\n`, "utf8"),
      bodyPart("text/plain", input.text),
      Buffer.from(`--${alt}\r\n`, "utf8"),
      bodyPart("text/html", input.html),
      Buffer.from(`--${alt}--\r\n`, "utf8"),
    ]);
  } else {
    bodyHeaders = ['Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64"];
    body = Buffer.from(`${wrapBase64(Buffer.from(input.text, "utf8").toString("base64"))}\r\n`, "utf8");
  }

  if (attachments.length === 0) {
    return Buffer.concat([
      Buffer.from(`${headers.concat(bodyHeaders).join("\r\n")}\r\n\r\n`, "utf8"),
      body,
    ]);
  }

  const mixed = `slid_${randomBytes(12).toString("hex")}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${mixed}"`);

  const parts: Buffer[] = [
    Buffer.from(`${headers.join("\r\n")}\r\n\r\n`, "utf8"),
    Buffer.from(`--${mixed}\r\n${bodyHeaders.join("\r\n")}\r\n\r\n`, "utf8"),
    body,
  ];
  for (const a of attachments) {
    const name = encodeHeaderValue(a.filename);
    parts.push(
      Buffer.from(
        `--${mixed}\r\n` +
          `Content-Type: ${a.mimeType}; name="${name}"\r\n` +
          `Content-Disposition: attachment; filename="${name}"\r\n` +
          `Content-Transfer-Encoding: base64\r\n\r\n`,
        "utf8",
      ),
      Buffer.from(`${wrapBase64(a.content.toString("base64"))}\r\n`, "utf8"),
    );
  }
  parts.push(Buffer.from(`--${mixed}--\r\n`, "utf8"));
  return Buffer.concat(parts);
}

/** The reply headers for threading onto an existing conversation: a `Re:` subject,
 *  plus In-Reply-To / References pointing at the newest message in the thread. */
export function replyHeaders(
  subject: string | null,
  messageId: string | null,
  references: string | null,
): { subject: string; inReplyTo: string | null; references: string | null } {
  const base = (subject ?? "").trim();
  const re = base && !/^re:/i.test(base) ? `Re: ${base}` : base || "(no subject)";
  const refs = [references, messageId].filter(Boolean).join(" ").trim() || null;
  return { subject: re, inReplyTo: messageId, references: refs };
}

// ---- Outbound: network ----------------------------------------------------

/** Newest message's Subject / Message-ID / References, for replying in-thread. */
export async function getThreadReplyHeaders(
  accessToken: string,
  threadId: string,
): Promise<{ subject: string | null; messageId: string | null; references: string | null }> {
  type ThreadResp = { messages?: { payload?: { headers?: { name: string; value: string }[] } }[] };
  const q = new URLSearchParams({ format: "metadata" });
  for (const h of ["Subject", "Message-ID", "References"]) q.append("metadataHeaders", h);
  const json = await gapi<ThreadResp>(accessToken, `/threads/${threadId}?${q.toString()}`);
  const last = (json.messages ?? []).at(-1);
  const header = (name: string) =>
    last?.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? null;
  return { subject: header("subject"), messageId: header("message-id"), references: header("references") };
}

/**
 * Send a prepared MIME message. Small messages go through messages.send; anything
 * over ~5 MB (i.e. with real attachments) goes through the media-upload endpoint,
 * which is what lets us carry files up to Gmail's ~25 MB ceiling.
 * `threadId` threads the send onto an existing conversation.
 */
export async function sendGmailMessage(
  accessToken: string,
  mime: Buffer,
  threadId?: string | null,
): Promise<{ id: string; threadId: string }> {
  if (mime.byteLength < SIMPLE_SEND_LIMIT) {
    const body: Record<string, unknown> = { raw: mime.toString("base64url") };
    if (threadId) body.threadId = threadId;
    return gapi<{ id: string; threadId: string }>(accessToken, "/messages/send", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  const boundary = `slid_up_${randomBytes(10).toString("hex")}`;
  const meta = JSON.stringify(threadId ? { threadId } : {});
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
        `--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`,
      "utf8",
    ),
    mime,
    Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"),
  ]);

  const res = await fetch(`${GMAIL_UPLOAD}/messages/send?uploadType=multipart`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "content-type": `multipart/related; boundary=${boundary}`,
    },
    body: new Uint8Array(payload),
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`gmail send -> ${res.status}: ${body.slice(0, 300)}`);
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }
  return res.json() as Promise<{ id: string; threadId: string }>;
}

/** Fetch one message's headers + real body text. Reads the caller's OWN inbound
 *  mail (their reply) to journal what was said — no sending, no automation. */
export async function getMessage(accessToken: string, id: string): Promise<ParsedMessage> {
  type MsgResp = {
    id: string;
    threadId: string;
    snippet?: string;
    labelIds?: string[];
    internalDate?: string;
    payload?: { headers?: { name: string; value: string }[] } & MessagePart;
  };
  const json = await gapi<MsgResp>(accessToken, `/messages/${id}?format=full`);
  const headers = json.payload?.headers ?? [];
  const header = (name: string) =>
    headers.find((h) => h.name.toLowerCase() === name)?.value ?? null;
  const from = header("from");
  const subject = header("subject");
  const snippet = decodeEntities(json.snippet ?? "");
  const body = json.payload ? cleanBody(extractBody(json.payload)) : "";
  const hasCalendarPart = json.payload ? !!findMimePart(json.payload, "text/calendar") : false;
  const precedence = (header("precedence") ?? "").toLowerCase();
  const autoSubmitted = (header("auto-submitted") ?? "").toLowerCase();
  return {
    id: json.id,
    threadId: json.threadId,
    from,
    fromEmail: parseEmail(from),
    toRecipients: parseRecipients(header("to")),
    inReplyTo: header("in-reply-to"),
    subject,
    snippet,
    body: body || snippet,
    calendarNotice: parseCalendarNotice({ from, subject, hasCalendarPart }),
    deliveryStatus: json.payload ? findMimePart(json.payload, "message/delivery-status") : null,
    labelIds: json.labelIds ?? [],
    // Gmail sends it as a string of epoch milliseconds.
    internalDate: json.internalDate ? Number(json.internalDate) : null,
    bulk: {
      listUnsubscribe: header("list-unsubscribe") !== null,
      listId: header("list-id") !== null,
      precedenceBulk: ["bulk", "list", "junk"].includes(precedence),
      autoSubmitted: autoSubmitted !== "" && autoSubmitted !== "no",
    },
    ccRecipients: parseRecipients(header("cc")),
  };
}
