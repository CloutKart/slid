import { withUser } from "@/lib/db";
import { identity, type AppSession } from "@/lib/session";
import type { Attachment } from "@/lib/types";

// Attachment metadata. Bytes live in Supabase Storage (lib/storage.ts); these rows
// are the ownership record. RLS is own-only, so every query here is already scoped
// to the caller — a founder cannot read a member's files.

const COLS = `id, contact_id, filename, mime_type, size_bytes, storage_path, sent, created_at`;

/** The caller supplies the id so the storage path can be derived before insert. */
export async function createAttachment(
  session: AppSession,
  input: {
    id: string;
    contactId: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    storagePath: string;
  },
): Promise<Attachment | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Attachment>(
      `INSERT INTO attachment (id, owner_id, contact_id, filename, mime_type, size_bytes, storage_path)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLS}`,
      [input.id, session.userId, input.contactId, input.filename, input.mimeType, input.sizeBytes, input.storagePath],
    );
    return res.rows[0] ?? null;
  });
}

/** Files still staged (not yet sent) for a contact — what the composer shows. */
export async function listPendingAttachments(session: AppSession, contactId: string): Promise<Attachment[]> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Attachment>(
      `SELECT ${COLS} FROM attachment
       WHERE contact_id = $1 AND sent = false ORDER BY created_at ASC`,
      [contactId],
    );
    return res.rows;
  });
}

/** Resolve the given ids — but only the caller's own, still-pending files that
 *  were staged for THIS card, so a file attached to one thread can't be sent out
 *  on another. */
export async function getAttachmentsByIds(
  session: AppSession,
  contactId: string,
  ids: string[],
): Promise<Attachment[]> {
  if (ids.length === 0) return [];
  return withUser(identity(session), async (client) => {
    const res = await client.query<Attachment>(
      `SELECT ${COLS} FROM attachment
       WHERE id = ANY($1::uuid[]) AND contact_id = $2 AND sent = false`,
      [ids, contactId],
    );
    return res.rows;
  });
}

/** Returns the storage path so the caller can delete the object too. */
export async function deleteAttachment(session: AppSession, id: string): Promise<string | null> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<{ storage_path: string }>(
      `DELETE FROM attachment WHERE id = $1 RETURNING storage_path`,
      [id],
    );
    return res.rows[0]?.storage_path ?? null;
  });
}

export async function markAttachmentsSent(session: AppSession, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await withUser(identity(session), async (client) => {
    await client.query(`UPDATE attachment SET sent = true WHERE id = ANY($1::uuid[])`, [ids]);
  });
}
