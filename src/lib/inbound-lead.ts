import { isMachineryAddress } from "@/lib/outbound-tags";
import type { ParsedMessage, Recipient } from "@/lib/gmail";

/**
 * Should an email from someone we have never contacted become a card?
 *
 * Until now the answer was always no: slid created cards only from mail you
 * SENT, so a genuine inbound lead — a referral, a form reply, someone who found
 * you — was invisible until typed in by hand.
 *
 * The cost of getting this wrong is asymmetric and worth stating. Missing a lead
 * loses one opportunity. Putting a Loom notification on the board costs a little
 * trust in every card, and a board you don't trust is a board you stop reading.
 * So this refuses by default and only accepts mail that looks like a person
 * writing to a person.
 *
 * Pure: the message and the configuration go in, a verdict comes out, so every
 * rule below is testable without a mailbox.
 */

/**
 * Products whose notification mail reads like a human wrote it.
 *
 * A blunt instrument, and deliberately the LAST line of defence rather than the
 * first — no list keeps up with the SaaS a company accumulates. The header and
 * category rules above it are what actually do the work; this catches the
 * stragglers that send from a real-looking address with no bulk headers at all.
 *
 * Extend per-deployment with IGNORE_SENDER_DOMAINS rather than editing this.
 */
const PRODUCT_DOMAINS = [
  // outreach + sales tooling (the ones that mail you about your own campaigns)
  "instantly.ai", "apollo.io", "lemlist.com", "smartlead.ai", "hunter.io",
  "clay.com", "outreach.io", "salesloft.com", "hubspot.com", "pipedrive.com",
  "mailchimp.com", "sendgrid.com", "klaviyo.com", "brevo.com", "activecampaign.com",
  // everyday work software
  "atlassian.com", "atlassian.net", "slack.com", "notion.so", "linear.app",
  "figma.com", "loom.com", "zoom.us", "calendly.com", "dropbox.com", "box.com",
  "asana.com", "trello.com", "monday.com", "clickup.com", "airtable.com",
  "github.com", "gitlab.com", "vercel.com", "netlify.com", "supabase.io",
  "supabase.com", "cloudflare.com", "digitalocean.com", "heroku.com",
  // platforms, media, social
  "youtube.com", "google.com", "googlemail.com", "accounts.google.com",
  "linkedin.com", "facebookmail.com", "twitter.com", "x.com", "instagram.com",
  "medium.com", "substack.com", "quora.com", "reddit.com", "pinterest.com",
  "spotify.com", "netflix.com", "apple.com", "microsoft.com", "adobe.com",
  // money + admin
  "stripe.com", "paypal.com", "razorpay.com", "quickbooks.com", "xero.com",
  "wise.com", "gusto.com", "deel.com", "rippling.com",
  // storefront / commerce
  "shopify.com", "wix.com", "squarespace.com", "godaddy.com", "namecheap.com",
];

/** Words that only ever appear in transactional mail, checked against the
 *  sender's display NAME rather than the subject — a real person's From name is
 *  their name, not "Billing" or "The Notion Team". */
const PRODUCT_SENDER_NAME =
  /\b(no ?reply|do ?not ?reply|notifications?|billing|invoices?|receipts?|support team|the .* team|newsletter|digest|alerts?|updates?)\b/i;

/** Subjects that are self-evidently machine output. Kept short on purpose: the
 *  more it guesses from wording, the more real mail it will refuse. */
const PRODUCT_SUBJECT =
  /\b(your (invoice|receipt|subscription|trial|plan|order)|payment (failed|succeeded|received)|verify your|confirm your email|password reset|weekly (digest|summary|report)|has expired|is expiring|welcome to)\b/i;

export type InboundConfig = {
  /** Our own domains — mail from a colleague is internal, not a lead. */
  teamDomains: string[];
  /** Extra sender domains to ignore (IGNORE_SENDER_DOMAINS). */
  ignoreDomains: string[];
  /** Off by default in the sense that an empty env disables nothing here; the
   *  webhook checks this before calling. */
  enabled: boolean;
};

export function inboundConfigFromEnv(): InboundConfig {
  const list = (v: string | undefined) =>
    [...new Set((v || "").split(",").map((s) => s.trim().toLowerCase().replace(/^@/, "")).filter(Boolean))];
  return {
    teamDomains: list(process.env.TEAM_DOMAIN),
    ignoreDomains: list(process.env.IGNORE_SENDER_DOMAINS),
    // A kill switch that needs no code change: this is the only path in the app
    // where unsolicited mail can write to the board.
    enabled: (process.env.INBOUND_CAPTURE ?? "true").toLowerCase() !== "false",
  };
}

export type InboundVerdict =
  | { create: true }
  | { create: false; reason: string };

const no = (reason: string): InboundVerdict => ({ create: false, reason });

function domainOf(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1).toLowerCase();
}

/** Does `domain` match `listed`, or is it a subdomain of it? */
function underDomain(domain: string, listed: string[]): boolean {
  return listed.some((d) => domain === d || domain.endsWith(`.${d}`));
}

/**
 * The verdict. Ordered cheapest-and-most-certain first, and every branch says
 * why so the decision is auditable from a log line rather than guessed at.
 */
export function inboundVerdict(
  msg: ParsedMessage,
  mailbox: string,
  config: InboundConfig,
): InboundVerdict {
  if (!config.enabled) return no("inbound capture disabled");

  const from = (msg.fromEmail ?? "").toLowerCase();
  if (!from) return no("no sender address");
  if (from === mailbox.toLowerCase()) return no("from ourselves");

  // 1. Gmail's own categories. Google classifies mail at a scale nothing here
  //    can match, and Promotions / Social / Forums / Updates is precisely where
  //    product notifications, receipts and newsletters land. A person writing to
  //    a person arrives in the primary inbox.
  const categories = ["CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_FORUMS", "CATEGORY_UPDATES"];
  const category = msg.labelIds.find((l) => categories.includes(l));
  if (category) return no(`gmail filed it under ${category.replace("CATEGORY_", "").toLowerCase()}`);
  if (msg.labelIds.includes("SPAM")) return no("in spam");
  if (!msg.labelIds.includes("INBOX")) return no("not in the inbox");

  // 2. The RFC markers of machine mail. Anything that can be unsubscribed from
  //    is, by definition, something you were subscribed to rather than written.
  if (msg.bulk.listUnsubscribe) return no("has List-Unsubscribe");
  if (msg.bulk.listId) return no("has List-Id");
  if (msg.bulk.precedenceBulk) return no("Precedence: bulk");
  if (msg.bulk.autoSubmitted) return no("auto-submitted");

  // 3. Infrastructure addresses — no-reply@, VERP return paths, ESP domains.
  if (isMachineryAddress(from)) return no("machinery address");

  // 4. Bounces and calendar notifications have their own handling upstream; if
  //    one reaches here it is still not a lead.
  if (msg.deliveryStatus) return no("delivery report");
  if (msg.calendarNotice) return no("calendar notification");

  // 5. Colleagues are not leads.
  const senderDomain = domainOf(from);
  if (underDomain(senderDomain, config.teamDomains)) return no("internal");

  // 6. The product-domain list, and anything the deployment added.
  if (underDomain(senderDomain, config.ignoreDomains)) return no("ignored domain");
  if (underDomain(senderDomain, PRODUCT_DOMAINS)) return no("product notification");

  // 7. Sender name and subject that only machines write.
  const name = (msg.from ?? "").replace(/<[^>]*>/, "").trim();
  if (name && PRODUCT_SENDER_NAME.test(name)) return no("transactional sender name");
  if (msg.subject && PRODUCT_SUBJECT.test(msg.subject)) return no("transactional subject");

  // 8. Was it actually addressed to us? A blast that reaches you via Bcc has
  //    your address in neither To nor Cc. Empty recipients means the headers
  //    weren't parsed, which is not itself evidence, so it passes.
  const addressed = (rs: Recipient[]) => rs.some((r) => r.email.toLowerCase() === mailbox.toLowerCase());
  const anyRecipients = msg.toRecipients.length > 0 || msg.ccRecipients.length > 0;
  if (anyRecipients && !addressed(msg.toRecipients) && !addressed(msg.ccRecipients)) {
    return no("not addressed to us");
  }

  // 9. A large To: line is a mailshot, not a message to you.
  if (msg.toRecipients.length > 5) return no("sent to many recipients");

  // 10. Nothing to read. A body of a few characters is a bounce fragment or an
  //     auto-acknowledgement more often than it is a lead.
  const text = (msg.body || msg.snippet || "").trim();
  if (text.length < 20) return no("no meaningful body");

  return { create: true };
}
