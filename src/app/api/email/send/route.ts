import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, requireWriter, AuthError, ReadOnlyError } from "@/lib/session";
import { ownsContact } from "@/lib/ai-store";
import { getEmailAccount } from "@/lib/email-account";
import { getAttachmentsByIds, markAttachmentsSent } from "@/lib/attachments";
import { downloadObject, MAX_ATTACHMENT_BYTES } from "@/lib/storage";
import {
  buildMimeMessage,
  getThreadReplyHeaders,
  refreshAccessToken,
  replyHeaders,
  sendGmailMessage,
  type MailAttachment,
} from "@/lib/gmail";
import { addEvent, getContact, moveCard, setGmailThread } from "@/lib/queries";
import { mdToEmailHtml, mdToPlain } from "@/lib/markdown";
import type { Identity } from "@/lib/db";

// POST /api/email/send — send a real email from the user's connected Gmail.
//
// Only ever reached because a human clicked Send in the composer; slid never
// sends on its own. Replies thread onto the card's existing Gmail conversation
// (Re: subject + In-Reply-To/References) so the prospect sees one continuous
// thread. The send is journaled as a `sent` touch.

const schema = z.object({
  contactId: z.guid(),
  to: z.email(),
  subject: z.string().trim().max(400).default(""),
  body: z.string().trim().min(1).max(50_000),
  attachmentIds: z.array(z.guid()).max(20).default([]),
});

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const input = schema.parse(await req.json());
    if (!(await ownsContact(session, input.contactId))) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }

    const id: Identity = { userId: session.userId, role: session.role };
    const account = await getEmailAccount(id);
    if (!account?.refreshToken) {
      return NextResponse.json({ error: "not_connected" }, { status: 400 });
    }
    const accessToken = await refreshAccessToken(account.refreshToken);

    const contact = await getContact(session, input.contactId);
    if (!contact) return NextResponse.json({ error: "not_found" }, { status: 404 });

    // Thread onto the existing conversation when there is one.
    let subject = input.subject.trim() || "(no subject)";
    let inReplyTo: string | null = null;
    let references: string | null = null;
    if (contact.gmail_thread_id) {
      try {
        const head = await getThreadReplyHeaders(accessToken, contact.gmail_thread_id);
        const r = replyHeaders(head.subject, head.messageId, head.references);
        if (!input.subject.trim()) subject = r.subject;
        inReplyTo = r.inReplyTo;
        references = r.references;
      } catch (err) {
        console.error("thread headers lookup failed (sending as a new message):", err);
      }
    }

    // Pull the staged files back out of storage to build the MIME body. Check
    // the recorded sizes BEFORE downloading: the browser uploads straight to
    // Supabase, so this function would otherwise pull an oversized payload fully
    // into memory only for Gmail to reject it.
    const staged = await getAttachmentsByIds(session, input.contactId, input.attachmentIds);
    const totalBytes = staged.reduce((n, a) => n + Number(a.size_bytes), 0);
    if (totalBytes > MAX_ATTACHMENT_BYTES) {
      return NextResponse.json(
        { error: "attachments_too_large", detail: `${totalBytes} bytes exceeds the ${MAX_ATTACHMENT_BYTES} limit` },
        { status: 413 },
      );
    }
    const attachments: MailAttachment[] = [];
    for (const a of staged) {
      attachments.push({
        filename: a.filename,
        mimeType: a.mime_type,
        content: await downloadObject(a.storage_path),
      });
    }

    // Drafts come back as Markdown ("**Signed NDA**"). Send BOTH halves so mail
    // clients render real bold/lists, and plain-text readers get clean prose —
    // never literal asterisks.
    const plain = mdToPlain(input.body);
    const mime = buildMimeMessage({
      from: account.email,
      to: input.to,
      subject,
      text: plain,
      html: mdToEmailHtml(input.body),
      inReplyTo,
      references,
      attachments,
    });

    const sent = await sendGmailMessage(accessToken, mime, contact.gmail_thread_id);

    // Journal the touch, remember the thread so their reply matches this card, and
    // mark the files consumed.
    const note = attachments.length
      ? `${plain}\n\n[attached: ${attachments.map((a) => a.filename).join(", ")}]`
      : plain;
    // Stamped with the Gmail message id so the SENT copy the webhook picks up
    // recognises this as already journaled (see applyOutboundSend), and with
    // via='gmail' so it counts toward the daily sending volume.
    await addEvent(session, input.contactId, "sent", note, sent.id, "gmail");
    if (sent.threadId && sent.threadId !== contact.gmail_thread_id) {
      await setGmailThread(session, input.contactId, sent.threadId);
    }
    await markAttachmentsSent(session, staged.map((a) => a.id));

    // A real outbound IS "reached out" — advance a queued card. Later stages are
    // left alone (we never silently move a live conversation).
    let updated = contact;
    if (contact.stage === "queued") {
      updated = (await moveCard(session, input.contactId, "contacted")) ?? contact;
    }

    return NextResponse.json({ sent, contact: updated });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    // A read-only (observer) session. RLS would refuse the write anyway;
    // this says so plainly instead of returning an empty success.
    if (err instanceof ReadOnlyError)
      return NextResponse.json({ error: "read_only" }, { status: 403 });
    if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
    const status = (err as { status?: number }).status;
    const detail = err instanceof Error ? err.message : "server_error";
    // 403 from Gmail almost always means the send scope was never granted.
    if (status === 403 || /insufficient|scope/i.test(detail)) {
      return NextResponse.json({ error: "reconnect_required", detail }, { status: 403 });
    }
    console.error("email send error:", err);
    return NextResponse.json({ error: "send_failed", detail }, { status: 502 });
  }
}
