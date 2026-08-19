import { NextResponse } from "next/server";
import {
  decodePubSub,
  getMessage,
  isBounceMessage,
  isInboundReply,
  isOutboundSend,
  isWarmupLabelledMessage,
  parseDeliveryStatus,
  listAddedMessages,
  outboundVerdict,
  parseName,
  placementOf,
  refreshAccessToken,
  type GmailNotification,
} from "@/lib/gmail";
import {
  applyCalendarNotice,
  applyBounce,
  applyInboundReply,
  applyOutboundSend,
  applyPlacement,
  getEmailAccount,
  noteInboundSpam,
  ownerForMailbox,
  updateHistoryId,
} from "@/lib/email-account";
import { enrichContact } from "@/lib/ai-enrich";
import { sendPushToOwner } from "@/lib/push";
import { authenticatePubSubPush } from "@/lib/pubsub-auth";
import { tagConfigFromEnv, tagsForCapturedSend } from "@/lib/outbound-tags";
import { inboundConfigFromEnv, inboundVerdict } from "@/lib/inbound-lead";
import type { Identity } from "@/lib/db";
import type { AppSession } from "@/lib/session";

// Gmail Pub/Sub push receiver. Authenticated callers are always acked (2xx) once
// the envelope is read, so a transient error on our side doesn't cause Pub/Sub to
// redeliver forever; real failures are logged. Unauthenticated callers get a 401.
// Never polls Gmail — Google pushes here on new mail.

async function processNotification(note: GmailNotification): Promise<void> {
  const ownerId = await ownerForMailbox(note.emailAddress);
  if (!ownerId) return; // mailbox not tracked by any user

  const id: Identity = { userId: ownerId, role: "member" };
  const account = await getEmailAccount(id);
  if (!account?.refreshToken) return; // not connected / no offline token

  const accessToken = await refreshAccessToken(account.refreshToken);
  const startHistoryId = account.historyId ?? note.historyId;

  let batch;
  try {
    batch = await listAddedMessages(accessToken, startHistoryId);
  } catch (err) {
    // A 404 means our stored historyId is too old; reset to the current one so
    // the next push syncs cleanly.
    if ((err as { status?: number }).status === 404) {
      await updateHistoryId(id, note.historyId);
      return;
    }
    throw err;
  }

  const tagConfig = tagConfigFromEnv();
  const inboundConfig = inboundConfigFromEnv();
  const matched = new Set<string>();
  // Set when a message couldn't be read for a reason that might succeed later.
  // Only then do we hold the cursor back; see the updateHistoryId call below.
  let transientFailure = false;

  if (batch.more) {
    // Said out loud, because a mailbox quietly draining a backlog looks exactly
    // like a mailbox that is up to date.
    console.warn(
      `[gmail/webhook] ${note.emailAddress}: batch capped at ${batch.refs.length}; more waiting, cursor advances to ${batch.cursor}`,
    );
  }

  for (const ref of batch.refs) {
    let msg;
    try {
      msg = await getMessage(accessToken, ref.id);
    } catch (err) {
      const status = (err as { status?: number }).status;
      // 404 means the message no longer exists — deleted, or a draft discarded
      // between Gmail recording the history entry and us reading it. 403 means
      // we may never read it. Both are permanent, so skip and move on.
      //
      // This guard is the difference between losing ONE message and losing
      // ingestion entirely: an unhandled throw here escapes the loop, so
      // updateHistoryId below never runs, the cursor never advances, and every
      // later push replays the same window and dies on the same message. One
      // unreadable message would silently wedge the mailbox forever.
      if (status === 404 || status === 403) {
        console.warn(`[gmail/webhook] skipping unreadable message ${ref.id} (${status})`);
      } else {
        console.error(`[gmail/webhook] transient failure reading ${ref.id}:`, err);
        transientFailure = true;
      }
      continue;
    }

    // Mail-warming pools, dropped before anything else looks at the message.
    //
    // Apollo and Instantly warm a domain by trading mail between their own
    // accounts and filing it under a label — "Apollo Mailwarming", "375.15K".
    // It is robots talking to robots at a volume nobody reads, and every part
    // of it is misleading here: the sends would become cards and count as
    // pipeline, the replies would move those cards to Replied, and the whole
    // lot would skew the stats it is supposed to protect.
    //
    // Deliberately ahead of the outbound, bounce, spam and reply branches,
    // because warmup produces mail on all four paths and one gate is easier to
    // trust than four. Best-effort inside: a label list that can't be read
    // processes the message as before rather than dropping mail.
    if (await isWarmupLabelledMessage(accessToken, account.email, msg.labelIds, tagConfig)) continue;

    // Mail the user sent themselves, from Gmail rather than from slid. Journal
    // it onto the matching card — and when it's a fresh thread to someone new,
    // create that card already in `contacted`, since they have been reached out
    // to. outboundVerdict is what keeps colleagues, group mail and robots out.
    if (isOutboundSend(msg, account.email)) {
      const verdict = outboundVerdict(msg, account.email);
      const recipients = verdict.capture ? verdict.recipients : msg.toRecipients.slice(0, 1);
      for (const recipient of recipients) {
        await applyOutboundSend(ownerId, {
          recipient,
          threadId: msg.threadId,
          messageId: verdict.capture && recipients.length > 1 ? `${msg.id}:${recipient.email}` : msg.id,
          snippet: msg.body || msg.snippet,
          subject: msg.subject,
          mayCreate: verdict.capture,
          // Labels the card so campaign traffic, deliverability seeds and notes
          // to colleagues stay separable from real pipeline on the board.
          tags: tagsForCapturedSend({ subject: msg.subject, recipientEmail: recipient.email }, tagConfig),
        }).catch((err) => console.error("applyOutboundSend failed:", err));

        // A seed test addressed to the connected mailbox itself: the message we
        // sent and the message that arrived are one message, so its labels are
        // the real answer to "did this land in spam". This is the ONLY placement
        // slid can read for itself — every other recipient's mailbox is one we
        // are not authorised on, which is why the rest is entered by hand.
        if (recipient.email.toLowerCase() === account.email.toLowerCase()) {
          const landed = placementOf(msg.labelIds.filter((l) => l !== "SENT"));
          if (landed) {
            await applyPlacement(ownerId, {
              recipientEmail: recipient.email,
              threadId: msg.threadId,
              placement: landed,
              source: "auto",
            }).catch((err) => console.error("applyPlacement failed:", err));
          }
        }
      }
      continue;
    }

    // A bounce arrives as ordinary inbound mail, so it must be caught BEFORE
    // the reply path — otherwise mailer-daemon gets treated as a prospect
    // writing back, moving the card to Replied and flagging it unread.
    if (isBounceMessage(msg)) {
      const bounce = msg.deliveryStatus ? parseDeliveryStatus(msg.deliveryStatus) : null;
      if (bounce) {
        await applyBounce(ownerId, { ...bounce, messageId: msg.id }).catch((err) =>
          console.error("applyBounce failed:", err),
        );
      }
      continue;
    }

    // Gmail filed an inbound message into spam. Note it against an existing card
    // and stop — after the bounce check, so a spam-foldered delivery report is
    // still parsed as the bounce it is.
    //
    // Deliberately terminal: mail the provider judged to be spam must not move a
    // card to Replied or raise an unread badge you didn't earn, and a spam
    // folder full of strangers must never become leads. It is still worth
    // recording — a reply you never saw looks exactly like no reply, and the
    // card would go stale in silence.
    //
    // This is NOT a placement. The direction is inbound; `placement` means where
    // OUR mail landed in THEIR mailbox, which Gmail cannot tell us about a
    // mailbox we aren't authorised on.
    if (placementOf(msg.labelIds) === "spam" && msg.fromEmail) {
      await noteInboundSpam(ownerId, {
        senderEmail: msg.fromEmail,
        threadId: msg.threadId,
        messageId: msg.id,
        subject: msg.subject,
      }).catch((err) => console.error("noteInboundSpam failed:", err));
      continue;
    }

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
    // A message from someone with no card is dropped unless it looks like a
    // person writing to a person. inboundVerdict refuses by default and says
    // why, because the cost is lopsided: missing a lead loses one opportunity,
    // while a Loom notification on the board costs trust in every card.
    const lead = inboundVerdict(msg, account.email, inboundConfig);
    const result = await applyInboundReply(ownerId, {
      senderEmail: msg.fromEmail!,
      senderName: parseName(msg.from),
      threadId: msg.threadId,
      messageId: msg.id,
      snippet: msg.body || msg.snippet,
      subject: msg.subject,
      mayCreate: lead.create,
      // `auto` records that a machine made this card; `inbound` records that
      // THEY started it, which the board's tag filters can separate from
      // outreach we chose to send.
      tags: ["auto", "inbound"],
    });
    if (!result.matched && !lead.create) {
      console.log(`[gmail/webhook] not a lead (${lead.reason}): ${msg.fromEmail}`);
    }
    if (result.matched && !result.duplicate && result.contactId) {
      matched.add(result.contactId);
      const who = msg.from ? msg.from.replace(/<[^>]+>/, "").trim() || msg.fromEmail : msg.fromEmail;
      // Browser push for a genuinely new reply. Best-effort: a push failure must
      // never break reply ingestion.
      await sendPushToOwner(ownerId, {
        title: result.created ? `New enquiry — ${who}` : `New reply — ${who}`,
        body: (msg.body || msg.snippet || "").slice(0, 160),
        url: "/",
        tag: `reply-${result.contactId}`,
      }).catch((err) => console.error("push failed:", err));
    }
  }

  // Advance the cursor unless something transient (a 5xx, a network blip) means
  // a message might still be readable next time — holding back lets Gmail's next
  // push retry it. A PERMANENTLY unreadable message never blocks this, which is
  // the whole point: a stuck cursor stops every future message, not just one.
  //
  // To the batch's OWN cursor, never to note.historyId: when the cap left
  // messages behind, the notification's id is ahead of everything this run
  // handled, and using it would mark that remainder as done. Advancing to what
  // was actually covered is what lets a backlog drain over successive pushes
  // instead of being skipped in one.
  if (transientFailure) {
    console.warn("[gmail/webhook] holding historyId back to retry a transient read failure");
  } else {
    await updateHistoryId(id, batch.cursor);
  }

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
  // Fail CLOSED. An unauthenticated caller who knows a user's email address can
  // otherwise push a forged envelope and drive that mailbox's stored historyId
  // past their unread replies, which are then never ingested. Unlike a genuine
  // Pub/Sub delivery failure, a rejected caller gets a 401 rather than an ack —
  // Google's own retries only ever see 2xx because its token verifies.
  const auth = await authenticatePubSubPush(req);
  if (!auth.ok) {
    console.warn("[gmail/webhook] rejected:", auth.reason);
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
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
