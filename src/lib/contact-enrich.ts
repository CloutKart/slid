// Filling in a card that arrived with nothing but an email address.
//
// When the SENT capture creates a card from an Instantly send, all we know is
// the address and the subject — so the board fills with rows that read like
// mailboxes rather than people, and every AI prompt gets worse, because
// leadHeader() feeds `name · role_title · company` into all of them.
//
// Pure and client-safe, like lib/guardrail.ts and lib/deliverability.ts.

/**
 * Domains where the address says nothing about who someone works for.
 *
 * Guessing "Gmail" as a company is worse than leaving the field empty: an empty
 * field reads as unknown, whereas a wrong one looks like fact and will be
 * carried into an AI draft as though it were.
 */
const FREE_PROVIDERS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "hotmail.co.uk",
  "live.com",
  "msn.com",
  "yahoo.com",
  "yahoo.co.uk",
  "yahoo.co.in",
  "ymail.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "gmx.com",
  "gmx.de",
  "mail.com",
  "zoho.com",
  "yandex.com",
  "yandex.ru",
  "fastmail.com",
  "hey.com",
  "tutanota.com",
  "rediffmail.com",
]);

/** Second-level labels that are part of the suffix, not the company:
 *  `acme.co.uk` → Acme, not "Acme Co". */
const COMPOUND_SLDS = new Set(["co", "com", "net", "org", "gov", "edu", "ac"]);

/** Words that should read as an acronym rather than title case. */
const UPPERCASE_WORDS = new Set(["hq", "ai", "io", "uk", "usa", "it", "hr", "pr"]);

export function isFreeEmailProvider(domain: string): boolean {
  return FREE_PROVIDERS.has(domain.toLowerCase());
}

/**
 * A best-effort company name from an email domain:
 *   lucas@nordicstudio.co   → "Nordic Studio" is NOT inferred (see below)
 *   lucas@nordic-studio.co  → "Nordic Studio"
 *   sam@acme.co.uk          → "Acme"
 *   sam@gmail.com           → null
 *
 * Deliberately conservative: it splits on separators that are actually present
 * (`-`, `_`, `.`) and title-cases, but does NOT try to break a single run-on
 * label like "nordicstudio" into words — that needs a dictionary, and guessing
 * wrong ("Nordics Tudio") is worse than returning the label as-is.
 *
 * Returns null when the domain tells us nothing: a free provider, a bare
 * hostname with no dot, or an IP literal.
 */
export function companyFromEmail(email: string | null | undefined): string | null {
  if (!email || !email.includes("@")) return null;
  const domain = email.slice(email.lastIndexOf("@") + 1).trim().toLowerCase();
  if (!domain || !domain.includes(".")) return null;
  if (isFreeEmailProvider(domain)) return null;
  // IP-literal or numeric host — nothing to name.
  if (/^\d|^\[/.test(domain)) return null;

  const parts = domain.split(".").filter(Boolean);
  if (parts.length < 2) return null;

  // Drop the public suffix, allowing for compound ones (.co.uk, .ac.in).
  let labels = parts.slice(0, -1);
  if (labels.length > 1 && COMPOUND_SLDS.has(labels[labels.length - 1])) {
    labels = labels.slice(0, -1);
  }
  // Ignore a leading `mail.`/`www.` style prefix when there's something after it.
  const name = labels[labels.length - 1];
  if (!name) return null;

  const words = name
    .split(/[-_.]+/)
    .filter(Boolean)
    .map((w) => (UPPERCASE_WORDS.has(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)));

  const company = words.join(" ").trim();
  return company || null;
}
