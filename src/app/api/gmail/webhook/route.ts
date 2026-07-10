import { NextResponse } from "next/server";
import {
  decodePubSub,
  getMessage,
  isInboundReply,
  listAddedMessages,
  refreshAccessToken,
  type GmailNotification,
} from "@/lib/gmail";
import {
  applyCalendarNotice,
  applyInboundReply,
  getEmailAccount,
  ownerForMailbox,
  updateHistoryId,
} from "@/lib/email-account";
import { enrichContact } from "@/lib/ai-enrich";
import { sendPushToOwner } from "@/lib/push";
import type { Identity } from "@/lib/db";
import type { AppSession } from "@/lib/session";

// Gmail Pub/Sub push receiver. Always acks (2xx) once the envelope is read, so a
// transient error on our side doesn't cause Pub/Sub to redeliver forever; real
// failures are logged. Never polls Gmail — Google pushes here on new mail.

async function processNotification(note: GmailNotification): Promise<void> {
  const ownerId = await ownerForMailbox(note.emailAddress);
  if (!ownerId) return; // mailbox not tracked by any user

  const id: Identity = { userId: ownerId, role: "member" };
  const account = await getEmailAccount(id);
  if (!account?.refreshToken) return; // not connected / no offline token

  const accessToken = await refreshAccessToken(account.refreshToken);
  const startHistoryId = account.historyId ?? note.historyId;

  let added;
  try {
    added = await listAddedMessages(accessToken, startHistoryId);
  } catch (err) {
    // A 404 means our stored historyId is too old; reset to the current one so
    // the next push syncs cleanly.
    if ((err as { status?: number }).status === 404) {
      await updateHistoryId(id, note.historyId);
      return;
    }
    throw err;
  }

  const matched = new Set<string>();
  for (const ref of added) {
    const msg = await getMessage(accessToken, ref.id);
    if (!isInboundReply(msg, account.email)) continue;
    // Calendar RSVP/invite notifications: log a one-line touch, never treat them
    // as a prospect reply (no unread, no stage move, no AI enrichment).
    if (msg.calendarNotice) {
      await applyCalendarNotice(ownerId, {
        senderEmail: msg.fromEmail!,
        threadId: msg.threadId,
        messageId: msg.id,
        summary: msg.calendarNotice.summary,
      });
      continue;
    }
    const result = await applyInboundReply(ownerId, {
      senderEmail: msg.fromEmail!,
      threadId: msg.threadId,
      messageId: msg.id,
      snippet: msg.body || msg.snippet,
      subject: msg.subject,
    });
    if (result.matched && !result.duplicate && result.contactId) {
      matched.add(result.contactId);
      // Browser push for a genuinely new reply. Best-effort: a push failure must
      // never break reply ingestion.
      await sendPushToOwner(ownerId, {
        title: `New reply — ${msg.from ? msg.from.replace(/<[^>]+>/, "").trim() || msg.fromEmail : msg.fromEmail}`,
        body: (msg.body || msg.snippet || "").slice(0, 160),
        url: "/",
        tag: `reply-${result.contactId}`,
      }).catch((err) => console.error("push failed:", err));
    }
  }

  await updateHistoryId(id, note.historyId);

  // Best-effort AI enrichment for freshly-replied cards (suggested move, drafts,
  // commitments, digest). Never blocks or breaks the reply itself.
  const session: AppSession = { userId: ownerId, role: "member" };
  for (const contactId of matched) {
    await enrichContact(session, contactId).catch((err) =>
      console.error("enrichContact failed:", err),
    );
  }
}

export async function POST(req: Request): Promise<NextResponse> {
  // Optional shared-secret guard: Pub/Sub push subscriptions can append
  // ?token=… to the endpoint. Unknown callers are quietly acked.
  const secret = process.env.GMAIL_WEBHOOK_SECRET;
  if (secret && new URL(req.url).searchParams.get("token") !== secret) {
    return NextResponse.json({ ok: true });
  }

  let note: GmailNotification | null = null;
  try {
    note = decodePubSub(await req.json());
  } catch {
    return NextResponse.json({ ok: true });
  }
  if (!note) return NextResponse.json({ ok: true });

  try {
    await processNotification(note);
  } catch (err) {
    console.error("gmail webhook processing error:", err);
  }
  return NextResponse.json({ ok: true });
}
