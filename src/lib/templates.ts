import { withUser } from "@/lib/db";
import { identity, type AppSession } from "@/lib/session";
import type { Template } from "@/lib/types";

export async function listTemplates(session: AppSession): Promise<Template[]> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Template>(
      `SELECT id, name, body, created_at FROM template WHERE owner_id = $1 ORDER BY created_at DESC`,
      [session.userId],
    );
    return res.rows;
  });
}

export async function createTemplate(session: AppSession, name: string, body: string): Promise<Template> {
  return withUser(identity(session), async (client) => {
    const res = await client.query<Template>(
      `INSERT INTO template (owner_id, name, body) VALUES ($1, $2, $3) RETURNING id, name, body, created_at`,
      [session.userId, name, body],
    );
    return res.rows[0];
  });
}

export async function deleteTemplate(session: AppSession, id: string): Promise<void> {
  await withUser(identity(session), async (client) => {
    await client.query(`DELETE FROM template WHERE id = $1`, [id]);
  });
}
