import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSession, requireWriter, AuthError, ReadOnlyError } from "@/lib/session";
import { ownsContact } from "@/lib/ai-store";
import {
  createAttachment,
  deleteAttachment,
  listPendingAttachments,
} from "@/lib/attachments";
import {
  MAX_ATTACHMENT_BYTES,
  attachmentPath,
  ensureBucket,
  removeObject,
  signedDownloadUrl,
  signedUploadUrl,
  storageEnabled,
} from "@/lib/storage";
import type { AttachmentPreview } from "@/lib/types";

// Staging files for an outbound email.
//   GET    ?contactId=  -> files still pending for that card
//   POST               -> reserve a row + hand back a SIGNED URL the browser PUTs
//                         the file straight to Supabase with (so big files never
//                         pass through this function — Vercel caps bodies at ~4.5MB)
//   DELETE ?id=        -> unstage (row + object)

function fail(err: unknown): NextResponse {
  if (err instanceof AuthError) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  // A read-only (observer) session. RLS would refuse the write anyway;
  // this says so plainly instead of returning an empty success.
  if (err instanceof ReadOnlyError)
    return NextResponse.json({ error: "read_only" }, { status: 403 });
  if (err instanceof z.ZodError) return NextResponse.json({ error: "invalid" }, { status: 400 });
  // Logged server-side only: this path surfaces raw Postgres / Supabase Storage
  // messages, which is more than the browser needs to know.
  console.error("attachments route error:", err);
  return NextResponse.json({ error: "server_error" }, { status: 500 });
}

const createSchema = z.object({
  contactId: z.uuid(),
  filename: z.string().trim().min(1).max(200),
  mimeType: z.string().trim().min(1).max(120).default("application/octet-stream"),
  size: z.number().int().min(0).max(MAX_ATTACHMENT_BYTES),
});

export async function GET(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    const contactId = z.uuid().parse(new URL(req.url).searchParams.get("contactId"));
    const rows = await listPendingAttachments(session, contactId);
    // Mint a short-lived signed URL per file so the composer can show a preview.
    // The bucket stays private; the service key never reaches the browser.
    const attachments: AttachmentPreview[] = await Promise.all(
      rows.map(async (a) => ({
        ...a,
        previewUrl: storageEnabled() ? await signedDownloadUrl(a.storage_path) : null,
      })),
    );
    return NextResponse.json({ attachments, enabled: storageEnabled() });
  } catch (err) {
    return fail(err);
  }
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    if (!storageEnabled()) {
      return NextResponse.json({ error: "storage_not_configured" }, { status: 503 });
    }
    const input = createSchema.parse(await req.json());
    if (!(await ownsContact(session, input.contactId))) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }

    await ensureBucket();
    // Mint the id up front so the owner-scoped storage path is known before insert.
    const id = crypto.randomUUID();
    const path = attachmentPath(session.userId, id, input.filename);
    const attachment = await createAttachment(session, {
      id,
      contactId: input.contactId,
      filename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: input.size,
      storagePath: path,
    });
    if (!attachment) return NextResponse.json({ error: "not_writable" }, { status: 404 });

    const uploadUrl = await signedUploadUrl(path);
    return NextResponse.json({ attachment, uploadUrl }, { status: 201 });
  } catch (err) {
    return fail(err);
  }
}

export async function DELETE(req: Request): Promise<NextResponse> {
  try {
    const session = await requireSession();
    requireWriter(session);
    const id = z.uuid().parse(new URL(req.url).searchParams.get("id"));
    const path = await deleteAttachment(session, id);
    if (path) await removeObject(path);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return fail(err);
  }
}
