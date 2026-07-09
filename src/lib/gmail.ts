// Minimal Gmail client — hand-rolled over fetch to keep the dependency surface
// small (brief §5). Read-only usage: watch/stop, history.list, messages.get. We
// never send or scrape. Pure helpers (decode/parse/match) are exported for tests.

const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GMAIL_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";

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
  subject: string | null;
  snippet: string;
  labelIds: string[];
};

/** Extract a bare address from a `From` header ("Name <a@b.com>" → "a@b.com"). */
export function parseEmail(from: string | null): string | null {
  if (!from) return null;
  const angle = from.match(/<([^>]+)>/);
  const raw = (angle ? angle[1] : from).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) ? raw : null;
}

/** True if a message is an inbound reply (not our own send/draft, not from us). */
export function isInboundReply(msg: ParsedMessage, mailbox: string): boolean {
  if (msg.labelIds.includes("SENT") || msg.labelIds.includes("DRAFT")) return false;
  if (!msg.fromEmail) return false;
  return msg.fromEmail !== mailbox.toLowerCase();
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
    const err = new Error(`gmail ${path} -> ${res.status}`);
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }
  return res.json() as Promise<T>;
}

/** Register a mailbox watch against a Pub/Sub topic. Expires within 7 days. */
export async function watchMailbox(
  accessToken: string,
  topicName: string,
): Promise<{ historyId: string; expiration: string }> {
  return gapi(accessToken, "/watch", {
    method: "POST",
    body: JSON.stringify({ topicName, labelIds: ["INBOX"], labelFilterBehavior: "include" }),
  });
}

export async function stopWatch(accessToken: string): Promise<void> {
  await gapi(accessToken, "/stop", { method: "POST", body: "{}" });
}

export type HistoryRef = { id: string; threadId: string };

/** All messageAdded ids since startHistoryId (paginated, deduped). */
export async function listAddedMessages(
  accessToken: string,
  startHistoryId: string,
): Promise<HistoryRef[]> {
  type HistoryResp = {
    history?: { messagesAdded?: { message?: { id: string; threadId: string } }[] }[];
    nextPageToken?: string;
  };
  const out: HistoryRef[] = [];
  let pageToken: string | undefined;
  do {
    const q = new URLSearchParams({ startHistoryId, historyTypes: "messageAdded" });
    if (pageToken) q.set("pageToken", pageToken);
    const json = await gapi<HistoryResp>(accessToken, `/history?${q.toString()}`);
    for (const h of json.history ?? []) {
      for (const m of h.messagesAdded ?? []) {
        if (m.message?.id) out.push({ id: m.message.id, threadId: m.message.threadId });
      }
    }
    pageToken = json.nextPageToken;
  } while (pageToken);
  const seen = new Set<string>();
  return out.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
}

/** Fetch header metadata + snippet for one message (no body scraping). */
export async function getMessage(accessToken: string, id: string): Promise<ParsedMessage> {
  type MsgResp = {
    id: string;
    threadId: string;
    snippet?: string;
    labelIds?: string[];
    payload?: { headers?: { name: string; value: string }[] };
  };
  const q = new URLSearchParams({ format: "metadata" });
  for (const h of ["From", "Subject", "In-Reply-To", "References"]) q.append("metadataHeaders", h);
  const json = await gapi<MsgResp>(accessToken, `/messages/${id}?${q.toString()}`);
  const headers = json.payload?.headers ?? [];
  const header = (name: string) =>
    headers.find((h) => h.name.toLowerCase() === name)?.value ?? null;
  const from = header("from");
  return {
    id: json.id,
    threadId: json.threadId,
    from,
    fromEmail: parseEmail(from),
    subject: header("subject"),
    snippet: json.snippet ?? "",
    labelIds: json.labelIds ?? [],
  };
}
