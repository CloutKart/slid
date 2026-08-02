// How an organisation is named in the UI.
//
// A domain is not a brand: "tryonepatch.com" is how the mailbox is spelled, not
// what the team calls itself. This maps the domains sharing the instance to the
// label their people expect to see above their board. Dependency-free so client
// components can import it.

const ORG_LABELS: Record<string, string> = {
  "tryonepatch.com": "onepatch",
  "clout-kart.com": "cloutkart",
  // The demo/seed spelling, so a seeded database reads the same as production.
  "cloutkart.com": "cloutkart",
};

/**
 * What someone is called beside their name, where their title is shown.
 *
 * Display only — it changes no permission anywhere. `role` in the database
 * stays what it is: 'founder' is the read-across grant, and calling two people
 * co-founders in the UI must not hand either of them the other's access.
 *
 * Explicit rather than derived, for the same reason ORG_LABELS is: a title is
 * something a company decides, not something a role column knows.
 */
const TITLES: Record<string, string> = {
  "shivam@clout-kart.com": "co-founder",
  "rounak@clout-kart.com": "co-founder",
};

/** The title to show after a name, or null for none. */
export function titleFor(email?: string | null, role?: string | null): string | null {
  const explicit = email ? TITLES[email.toLowerCase()] : undefined;
  if (explicit) return explicit;
  return role === "founder" ? "founder" : null;
}

/** The domain half of an address, lowercased. */
export function domainOfEmail(email: string | null | undefined): string | null {
  if (!email || !email.includes("@")) return null;
  return email.slice(email.lastIndexOf("@") + 1).toLowerCase();
}

/**
 * The label to show above someone's own board, or null to fall back to the
 * generic "your board".
 *
 * Takes the email in preference to a stored org: a session issued before orgs
 * existed carries no org claim, and those users should still see their team's
 * name rather than waiting for a re-login to fix the header.
 */
export function orgLabel(email?: string | null, org?: string | null): string | null {
  const domain = domainOfEmail(email) ?? (org ? org.toLowerCase() : null);
  return domain ? (ORG_LABELS[domain] ?? null) : null;
}
