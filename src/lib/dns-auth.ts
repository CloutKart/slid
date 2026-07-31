import { resolveTxt, resolveMx } from "node:dns/promises";

// Email-authentication checks for the sending domain: SPF, DKIM, DMARC.
//
// These three decide whether a receiving server believes mail claiming to come
// from your domain. Get them wrong and warming the domain is wasted effort —
// which is why this is the first thing slid should tell you about.
//
// Hand-rolled over node's built-in DNS resolver, no dependency, the same
// posture as lib/gmail.ts and lib/calendar.ts. Record PARSING is pure and
// exported separately from the lookups, so the test suite can assert against
// captured TXT strings without touching the network.

export type AuthStatus = "pass" | "warn" | "fail";

export type AuthCheck = {
  /** pass = correct; warn = present but weak; fail = missing or broken. */
  status: AuthStatus;
  /** The record we found, for display. Null when there wasn't one. */
  record: string | null;
  /** What's wrong, in one line. Empty when status is "pass". */
  problem: string;
  /** The literal record to publish. An error that tells you what to paste is
   *  worth ten that only tell you something is wrong. */
  advice: string;
};

// ---- SPF (pure) -----------------------------------------------------------

/**
 * SPF lists who may send for the domain.
 *
 * Two records is a hard failure, not a warning — RFC 7208 says a receiver
 * seeing more than one SPF record must return permerror, which means NO sender
 * is authorised. It's a common and silent way to break a domain, so it's worth
 * calling out loudly.
 */
export function parseSpf(records: string[][]): AuthCheck {
  const flat = records.map((chunks) => chunks.join(""));
  const spf = flat.filter((r) => /^v=spf1\b/i.test(r.trim()));
  const advice = "v=spf1 include:_spf.google.com ~all";

  if (spf.length === 0) {
    return {
      status: "fail",
      record: null,
      problem: "no SPF record — receivers cannot verify who may send for this domain",
      advice,
    };
  }
  if (spf.length > 1) {
    return {
      status: "fail",
      record: spf.join("  |  "),
      problem: `${spf.length} SPF records — receivers treat this as an error and authorise NOBODY. Merge them into one.`,
      advice,
    };
  }

  const record = spf[0].trim();
  if (!/include:_spf\.google\.com/i.test(record)) {
    return {
      status: "warn",
      record,
      problem: "does not include Google Workspace — mail sent through Gmail will not be authorised",
      advice,
    };
  }
  // `+all` authorises the entire internet; `?all` expresses no opinion at all.
  if (/[+?]all\b/i.test(record)) {
    return {
      status: "warn",
      record,
      problem: "ends in +all or ?all, which lets anyone send as this domain — use ~all or -all",
      advice,
    };
  }
  if (!/[~\-]all\b/i.test(record)) {
    return {
      status: "warn",
      record,
      problem: "has no `all` mechanism, so receivers have no instruction for unlisted senders",
      advice,
    };
  }
  return { status: "pass", record, problem: "", advice };
}

// ---- DKIM (pure) ----------------------------------------------------------

/**
 * DKIM cryptographically signs outgoing mail. Google Workspace publishes under
 * the `google` selector by default, but it is NOT switched on automatically —
 * an admin has to generate the key and click Start Authentication, so a missing
 * record here is a very common real-world gap.
 */
export function parseDkim(records: string[][], selector: string, domain: string): AuthCheck {
  const flat = records.map((chunks) => chunks.join(""));
  const dkim = flat.find((r) => /(^|;)\s*v=DKIM1\b/i.test(r) || /\bp=/.test(r));
  const advice = `Generate the key in Google Admin (Apps → Gmail → Authenticate email) and publish it at ${selector}._domainkey.${domain}`;

  if (!dkim) {
    return {
      status: "fail",
      record: null,
      problem: `no DKIM record at ${selector}._domainkey.${domain} — outgoing mail is unsigned`,
      advice,
    };
  }
  const key = dkim.match(/\bp=([^;]*)/);
  if (!key || key[1].trim() === "") {
    return {
      status: "fail",
      record: dkim,
      problem: "DKIM record has an empty public key (p=), which revokes the key",
      advice,
    };
  }
  return { status: "pass", record: dkim, problem: "", advice };
}

// ---- DMARC (pure) ---------------------------------------------------------

/**
 * DMARC tells receivers what to do when SPF/DKIM fail, and is what makes the
 * other two enforceable.
 *
 * `p=none` is reported as a WARNING rather than a pass on purpose: it is
 * monitor-only, so a spoofed message is still delivered. It's the right place
 * to start, and the wrong place to stay.
 */
export function parseDmarc(records: string[][]): AuthCheck {
  const flat = records.map((chunks) => chunks.join(""));
  const dmarc = flat.find((r) => /^v=DMARC1\b/i.test(r.trim()));
  const advice = "v=DMARC1; p=quarantine; rua=mailto:dmarc@your-domain; adkim=s; aspf=s";

  if (!dmarc) {
    return {
      status: "fail",
      record: null,
      problem: "no DMARC record — receivers have no policy to apply when authentication fails",
      advice,
    };
  }
  const record = dmarc.trim();
  const policy = record.match(/\bp=\s*(none|quarantine|reject)\b/i)?.[1]?.toLowerCase();
  if (!policy) {
    return { status: "fail", record, problem: "DMARC record has no p= policy", advice };
  }
  if (policy === "none") {
    return {
      status: "warn",
      record,
      problem: "policy is p=none (monitor only) — spoofed mail is still delivered. Move to quarantine once reports look clean.",
      advice,
    };
  }
  if (!/\brua=/i.test(record)) {
    return {
      status: "warn",
      record,
      problem: `policy is p=${policy} but no rua= address, so you receive no reports and cannot see failures`,
      advice,
    };
  }
  return { status: "pass", record, problem: "", advice };
}

// ---- Lookups (network) ----------------------------------------------------

export type DomainAuth = {
  domain: string;
  spf: AuthCheck;
  dkim: AuthCheck;
  dmarc: AuthCheck;
  checkedAt: string;
};

/** ENODATA/ENOTFOUND simply mean "no such record", which the parsers handle as
 *  an empty list. Anything else (a resolver outage) is worth surfacing. */
async function txt(name: string): Promise<string[][]> {
  try {
    return await resolveTxt(name);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENODATA" || code === "ENOTFOUND") return [];
    throw err;
  }
}

// DNS records change rarely and the stats view re-requests on every visit, so
// results are cached for an hour. Same lazy shape as pool() in lib/db.ts.
const CACHE_MS = 60 * 60 * 1000;
const cache = new Map<string, { at: number; value: DomainAuth }>();

export type CheckDomainAuthOptions = {
  /** Ignore a cached result and ask DNS again. The fresh result still replaces
   *  the cache, so the next ordinary read benefits from the refresh. */
  bypassCache?: boolean;
};

export async function checkDomainAuth(
  domain: string,
  selector = "google",
  options: CheckDomainAuthOptions = {},
): Promise<DomainAuth> {
  const key = `${domain}|${selector}`;
  const hit = cache.get(key);
  if (!options.bypassCache && hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  const [spfTxt, dkimTxt, dmarcTxt] = await Promise.all([
    txt(domain),
    txt(`${selector}._domainkey.${domain}`),
    txt(`_dmarc.${domain}`),
  ]);

  const value: DomainAuth = {
    domain,
    spf: parseSpf(spfTxt),
    dkim: parseDkim(dkimTxt, selector, domain),
    dmarc: parseDmarc(dmarcTxt),
    checkedAt: new Date().toISOString(),
  };
  cache.set(key, { at: Date.now(), value });
  return value;
}

/**
 * Can this domain receive mail at all? No MX means every send to it bounces,
 * and bounces are the fastest way to damage a sending reputation — so this is
 * worth knowing BEFORE the first send rather than after.
 */
const mxCache = new Map<string, { at: number; value: boolean }>();

export async function domainAcceptsMail(domain: string): Promise<boolean> {
  const hit = mxCache.get(domain);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  let value = false;
  try {
    value = (await resolveMx(domain)).some((r) => r.exchange);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // A genuine resolver failure must not be reported as "address is dead" —
    // fail open, since this only ever produces an advisory warning.
    value = code !== "ENODATA" && code !== "ENOTFOUND";
  }
  mxCache.set(domain, { at: Date.now(), value });
  return value;
}
