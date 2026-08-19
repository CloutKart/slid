// Classifying a captured outbound send.
//
// Once Instantly's volume flows through the SENT capture, the board receives
// everything the mailbox sends — real prospects, deliverability seeds, warmup
// traffic, notes to colleagues, and a certain amount of pure machinery. Two
// mechanisms keep that usable:
//
//   SKIP     — addresses that are infrastructure, not people. A card named
//              "1axcmogun3vzc9lg6ijxng83z3yf72ok1vl4l1 Rounak=clout Kart Com"
//              is not a lead under any filter, so it should never exist.
//   TAG      — everything else is created, but labelled, so the board's existing
//              tag filters can separate tests from real pipeline.
//
// Pure and client-safe: configuration arrives as an argument rather than being
// read from env here, so the rules are testable without any environment.

/** Bulk-mail infrastructure and deliverability tooling. Mail addressed to these
 *  is a machine talking to a machine — an unsubscribe callback, a bounce
 *  return-path, a seed-test probe — never a person to follow up with. */
const MACHINERY_DOMAINS = [
  "hubspotemail.net",
  "sendgrid.net",
  "sendgrid.com",
  "mailgun.org",
  "mailgun.net",
  "amazonses.com",
  "sparkpostmail.com",
  "mcsv.net",
  "mailchimpapp.net",
  "rsgsv.net",
  "mandrillapp.com",
  "postmarkapp.com",
  "mail-tester.com",
  "glockapps.com",
  "inboxally.com",
  "bounces.email",
];

/** Local-parts that are plainly machinery rather than a person. */
const AUTOMATED_LOCALPART =
  /^(no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|bounce[s]?|notifications?|automated|alerts?|unsubscribe|remove|abuse)$/i;

/**
 * Is this address infrastructure rather than a human?
 *
 * Three signals, each independently sufficient:
 *  - a known ESP / deliverability-tool domain (or a subdomain of one)
 *  - a VERP return-path, which encodes the original recipient and so always
 *    contains an `=` in the local part
 *  - a long opaque token for a local part, which no person has
 */
export function isMachineryAddress(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at < 0) return false;
  const local = email.slice(0, at).toLowerCase();
  const domain = email.slice(at + 1).toLowerCase();

  if (MACHINERY_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) return true;
  if (AUTOMATED_LOCALPART.test(local)) return true;
  // VERP: "1axcmo…-rounak=clout-kart.com@bounce.example"
  if (local.includes("=")) return true;
  // An opaque token: long, and all one run of letters/digits.
  if (local.length >= 25 && /^[a-z0-9]+$/.test(local)) return true;
  return false;
}

export type TagConfig = {
  /** Subject substrings marking a deliverability test (case-insensitive). */
  testSubjects: string[];
  /** Subject substrings marking warmup traffic, for pools that do not label
   *  their mail. Like warmupLabels these SKIP the message entirely — see
   *  isWarmupSubject. */
  warmupSubjects: string[];
  /** Domains belonging to us — mail to these is internal, not outreach. */
  teamDomains: string[];
  /** Gmail label NAMES that mark warmup traffic — "Apollo Mailwarming",
   *  "375.15K". Matched exactly (case- and space-insensitive), never as a
   *  substring: a label called "Warm" must not swallow "Warm leads". */
  warmupLabels: string[];
};

/** Label names compare on case and surrounding space only. Gmail preserves the
 *  capitalisation you typed, and a nested label arrives as "Parent/Child". */
const normaliseLabel = (s: string) => s.trim().toLowerCase();

/**
 * Is this message part of a mail-warming pool?
 *
 * The LABEL is the signal, not the subject, and that is the whole point of this
 * function. Warmup subjects are randomised and rotate on purpose — a fixed
 * subject list cannot catch them — whereas the label is the warmup tool's own
 * marker and does not move. It is also the only signal that covers both
 * directions: warmup is a conversation between two robots, so the sends and the
 * replies both need catching, and a subject rule only ever saw the sends.
 *
 * Takes label NAMES rather than ids because a message carries opaque ids
 * ("Label_9") that mean nothing without the mailbox's own label list.
 */
export function isWarmupLabelled(labelNames: string[], config: TagConfig): boolean {
  if (config.warmupLabels.length === 0) return false;
  const want = new Set(config.warmupLabels.map(normaliseLabel));
  return labelNames.some((n) => want.has(normaliseLabel(n)));
}

/**
 * The other kind of warmup pool: the one Gmail does not label.
 *
 * Apollo files its traffic under a label, so isWarmupLabelled catches it. A
 * second network in the same mailbox carried NOTHING but `SENT` — no user
 * label, nothing to match on — and marked itself only with a token in the
 * subject ("Planned for Saturday - wbx yfl"). A label rule cannot see that, so
 * those land as cards however well WARMUP_LABELS is configured.
 *
 * Substring rather than exact, because the token sits inside a sentence that
 * changes every time; that is the opposite of the label rule, and deliberately
 * so — the two match different shapes of evidence. Keep the marker distinctive
 * enough that no real subject contains it.
 */
export function isWarmupSubject(subject: string | null, config: TagConfig): boolean {
  if (config.warmupSubjects.length === 0 || !subject) return false;
  const lower = subject.toLowerCase();
  return config.warmupSubjects.some((m) => lower.includes(m));
}

/** Comma-separated env list → lowercased, trimmed, de-duped. Shared shape with
 *  the domain lists in lib/auth.ts. */
export function envList(value: string | undefined): string[] {
  return [
    ...new Set(
      (value || "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

export function tagConfigFromEnv(): TagConfig {
  return {
    testSubjects: envList(process.env.TEST_SUBJECTS),
    warmupSubjects: envList(process.env.WARMUP_SUBJECTS),
    teamDomains: envList(process.env.TEAM_DOMAIN),
    warmupLabels: envList(process.env.WARMUP_LABELS),
  };
}

/**
 * Tags for a card created from a captured send.
 *
 * `auto` is always present: it records that a machine created this card rather
 * than a person choosing the lead, which is exactly the distinction the board's
 * filters need once campaign volume starts arriving.
 *
 * Test and warmup are matched on the SUBJECT, because a deliverability test
 * reuses one fixed template across a rotating seed list — the recipients change,
 * the copy doesn't. That does mean a real campaign reusing a configured subject
 * would also be tagged, which is why the lists are explicit rather than guessed.
 */
export function tagsForCapturedSend(
  input: { subject: string | null; recipientEmail: string },
  config: TagConfig,
): string[] {
  const tags = ["auto"];
  const subject = (input.subject ?? "").toLowerCase();

  if (config.testSubjects.some((s) => subject.includes(s))) tags.push("test");
  else if (config.warmupSubjects.some((s) => subject.includes(s))) tags.push("warmup");

  const domain = input.recipientEmail.slice(input.recipientEmail.lastIndexOf("@") + 1).toLowerCase();
  if (config.teamDomains.includes(domain)) tags.push("internal");

  // Same normalisation setTags applies, so these behave like hand-added tags.
  return [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))];
}
