import { withUser } from "@/lib/db";
import { identity, type AppSession } from "@/lib/session";
import type { Analytics, Channel, ChannelStat, Stage } from "@/lib/types";
import { STAGES } from "@/lib/types";

// Journal analytics, derived entirely from contact + journal_event (no new
// source). "Reached" = anything past queued; "replied" = replied/meeting/won.

export async function getAnalytics(session: AppSession, ownerId: string): Promise<Analytics> {
  return withUser(identity(session), async (client) => {
    const stageRes = await client.query<{ stage: Stage; n: string }>(
      `SELECT stage, count(*)::int AS n FROM contact WHERE owner_id = $1 GROUP BY stage`,
      [ownerId],
    );
    const stageCounts = Object.fromEntries(STAGES.map((s) => [s, 0])) as Record<Stage, number>;
    for (const r of stageRes.rows) stageCounts[r.stage] = Number(r.n);
    const totalContacts = Object.values(stageCounts).reduce((a, b) => a + b, 0);

    const chanRes = await client.query<{ channel: Channel; total: number; reached: number; replied: number }>(
      `SELECT channel,
              count(*)::int AS total,
              count(*) FILTER (WHERE stage <> 'queued')::int AS reached,
              count(*) FILTER (WHERE stage IN ('replied','meeting','won'))::int AS replied
       FROM contact WHERE owner_id = $1 GROUP BY channel`,
      [ownerId],
    );
    const byChannel: ChannelStat[] = chanRes.rows.map((r) => ({
      channel: r.channel,
      total: Number(r.total),
      reached: Number(r.reached),
      replied: Number(r.replied),
      replyRate: r.reached > 0 ? Number(r.replied) / Number(r.reached) : 0,
    }));

    const medianRes = await client.query<{ median_hours: number | null }>(
      `WITH firsts AS (
         SELECT contact_id,
                min(occurred_at) FILTER (WHERE kind = 'sent')  AS first_sent,
                min(occurred_at) FILTER (WHERE kind = 'reply') AS first_reply
         FROM journal_event WHERE owner_id = $1 GROUP BY contact_id
       )
       SELECT percentile_cont(0.5) WITHIN GROUP (
                ORDER BY EXTRACT(EPOCH FROM (first_reply - first_sent)) / 3600.0
              ) AS median_hours
       FROM firsts
       WHERE first_sent IS NOT NULL AND first_reply IS NOT NULL AND first_reply >= first_sent`,
      [ownerId],
    );
    const median = medianRes.rows[0]?.median_hours;

    return {
      totalContacts,
      stageCounts,
      byChannel,
      medianTimeToReplyHours: median == null ? null : Math.round(Number(median) * 10) / 10,
    };
  });
}
