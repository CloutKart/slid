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
