import { pool } from "@/lib/db";
import { getBoard } from "@/lib/queries";
import { listOwnerTasks } from "@/lib/ai-store";
import { buildNotifications } from "@/lib/followup";
import { sendPushToOwner } from "@/lib/push";
import type { AppSession } from "@/lib/session";

// The morning digest. Without this, a lead can go cold and you'd only find out
// by opening slid — which is exactly the failure mode the app exists to prevent.
// Runs once a day (vercel.json) and pushes a one-line summary to each user's
// devices. Read-only apart from the push itself.

export type DigestResult = {
  ownerId: string;
  email: string;
  counts: { replies: number; meetings: number; promises: number; followUps: number; quiet: number };
  pushed: number;
};

/** "2 replies · 3 follow-ups due · 1 gone quiet" — only the parts that apply. */
export function digestLine(c: DigestResult["counts"]): string {
  const parts: string[] = [];
  if (c.replies) parts.push(`${c.replies} ${c.replies === 1 ? "reply" : "replies"}`);
  if (c.meetings) parts.push(`${c.meetings} meeting${c.meetings === 1 ? "" : "s"} today`);
  if (c.promises) parts.push(`${c.promises} overdue promise${c.promises === 1 ? "" : "s"}`);
  if (c.followUps) parts.push(`${c.followUps} follow-up${c.followUps === 1 ? "" : "s"} due`);
  if (c.quiet) parts.push(`${c.quiet} gone quiet`);
  return parts.join(" · ");
}

/**
 * Build every user's digest and push it. No session exists here, so we enumerate
 * owners via app_user (not RLS-scoped) and then act AS each owner through
 * withUser — the same pattern the Gmail webhook and watch-renewal use.
 * Each user is isolated: one failure never aborts the rest.
 */
export async function sendDailyDigests(now = Date.now()): Promise<DigestResult[]> {
  const users = await pool().query<{ id: string; email: string; name: string | null }>(
    `SELECT id, email, name FROM app_user`,
  );
  const results: DigestResult[] = [];

  for (const u of users.rows) {
    try {
      const session: AppSession = { userId: u.id, role: "member", name: u.name ?? u.email, email: u.email };
      const [board, tasks] = await Promise.all([getBoard(session, u.id), listOwnerTasks(session, u.id)]);
      const n = buildNotifications(board, tasks, now);
      const counts = {
        replies: n.replies.length,
        meetings: n.meetings.length,
        promises: n.promises.length,
        followUps: n.followUps.length,
        quiet: n.quiet.length,
      };

      let pushed = 0;
      if (n.total > 0) {
        pushed = await sendPushToOwner(u.id, {
          title: "slid · today",
          body: digestLine(counts),
          url: "/",
          tag: "daily-digest", // replaces yesterday's rather than stacking
        });
      }
      results.push({ ownerId: u.id, email: u.email, counts, pushed });
    } catch (err) {
      console.error(`digest failed for ${u.email}:`, err);
    }
  }
  return results;
}
