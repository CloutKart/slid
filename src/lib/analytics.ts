import { withUser } from "@/lib/db";
import { identity, type AppSession } from "@/lib/session";
import type { Analytics, Channel, ChannelStat, Stage, TagStat, WeekStat } from "@/lib/types";
import { STAGES } from "@/lib/types";

// Journal analytics, derived entirely from contact + journal_event (no new
// source). "Reached" = anything past queued; "replied" = replied/meeting/won.

// Deliverability seeds and warmup traffic are real sends — they belong in the
// deliverability panel, and they affect domain reputation. They are not
// prospects, so every pipeline figure below excludes them. Kept as one constant
// rather than repeated inline, so a new query can't quietly forget it.
const PIPELINE_ONLY = `NOT (tags && ARRAY['test','warmup','internal']::text[])`;
const PIPELINE_ONLY_C = `NOT (c.tags && ARRAY['test','warmup','internal']::text[])`;
/** journal_event has no tags of its own; scope it through its contact. */
const PIPELINE_EVENT = `EXISTS (SELECT 1 FROM contact pc WHERE pc.id = journal_event.contact_id AND NOT (pc.tags && ARRAY['test','warmup','internal']::text[]))`;

export async function getAnalytics(session: AppSession, ownerId: string): Promise<Analytics> {
  return withUser(identity(session), async (client) => {
    const stageRes = await client.query<{ stage: Stage; n: string }>(
      `SELECT stage, count(*)::int AS n FROM contact WHERE owner_id = $1 AND ${PIPELINE_ONLY} GROUP BY stage`,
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
       FROM contact WHERE owner_id = $1 AND ${PIPELINE_ONLY} GROUP BY channel`,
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
         FROM journal_event WHERE owner_id = $1 AND ${PIPELINE_EVENT} GROUP BY contact_id
       )
       SELECT percentile_cont(0.5) WITHIN GROUP (
                ORDER BY EXTRACT(EPOCH FROM (first_reply - first_sent)) / 3600.0
              ) AS median_hours
       FROM firsts
       WHERE first_sent IS NOT NULL AND first_reply IS NOT NULL AND first_reply >= first_sent`,
      [ownerId],
    );
    const median = medianRes.rows[0]?.median_hours;

    // Live signals: unread, active pipeline, upcoming meetings, follow-ups due
    // (per-stage cadence: queued 2d, contacted 3d, replied 2d, meeting 5d).
    const sig = await client.query<{ unread: number; active: number; meetings: number; due: number; touches: number }>(
      `SELECT
         count(*) FILTER (WHERE unread)::int AS unread,
         count(*) FILTER (WHERE stage IN ('contacted','replied','meeting'))::int AS active,
         count(*) FILTER (WHERE next_meeting_at >= now())::int AS meetings,
         count(*) FILTER (
           WHERE stage <> 'won' AND unread = false
             AND (snooze_until IS NULL OR snooze_until <= now())
             AND last_activity_at <= now() - (CASE stage
                   WHEN 'queued' THEN interval '2 days'
                   WHEN 'contacted' THEN interval '3 days'
                   WHEN 'replied' THEN interval '2 days'
                   WHEN 'meeting' THEN interval '5 days'
                   ELSE interval '9999 days' END)
         )::int AS due,
         (SELECT count(*)::int FROM journal_event WHERE owner_id = $1 AND ${PIPELINE_EVENT}) AS touches
       FROM contact WHERE owner_id = $1 AND ${PIPELINE_ONLY}`,
      [ownerId],
    );
    const s = sig.rows[0] ?? { unread: 0, active: 0, meetings: 0, due: 0, touches: 0 };

    const tagRes = await client.query<{ tag: string; n: number }>(
      `SELECT t AS tag, count(*)::int AS n
       FROM contact c, unnest(c.tags) AS t
       WHERE c.owner_id = $1 AND ${PIPELINE_ONLY_C}
       GROUP BY t ORDER BY n DESC, t ASC LIMIT 8`,
      [ownerId],
    );
    const topTags: TagStat[] = tagRes.rows.map((r) => ({ tag: r.tag, n: Number(r.n) }));

    const weekRes = await client.query<{ week_start: string; touches: number; replies: number }>(
      `WITH weeks AS (
         SELECT generate_series(date_trunc('week', now()) - interval '7 weeks',
                                date_trunc('week', now()), interval '1 week') AS wk
       )
       SELECT to_char(w.wk, 'YYYY-MM-DD') AS week_start,
              count(j.*)::int AS touches,
              count(j.*) FILTER (WHERE j.kind = 'reply')::int AS replies
       FROM weeks w
       LEFT JOIN journal_event j ON date_trunc('week', j.occurred_at) = w.wk AND j.owner_id = $1
         AND EXISTS (SELECT 1 FROM contact pc WHERE pc.id = j.contact_id AND NOT (pc.tags && ARRAY['test','warmup','internal']::text[]))
       GROUP BY w.wk ORDER BY w.wk`,
      [ownerId],
    );
    const weekly: WeekStat[] = weekRes.rows.map((r) => ({
      weekStart: r.week_start,
      touches: Number(r.touches),
      replies: Number(r.replies),
    }));

    // What the pipeline figures above deliberately leave out. Reported rather
    // than hidden: a card silently missing from the funnel is confusing, and
    // "47 prospects + 12 test sends" is more honest than either number alone.
    const excludedRes = await client.query<{ tests: number; warmups: number; internals: number; sends: number }>(
      `SELECT
         count(*) FILTER (WHERE 'test'   = ANY(tags))::int AS tests,
         count(*) FILTER (WHERE 'warmup' = ANY(tags))::int AS warmups,
         count(*) FILTER (WHERE NOT (tags && ARRAY['test','warmup']::text[])
                            AND 'internal' = ANY(tags))::int AS internals,
         (SELECT count(*)::int FROM journal_event je
           WHERE je.owner_id = $1 AND je.kind = 'sent' AND je.via = 'gmail'
             AND EXISTS (SELECT 1 FROM contact tc
                         WHERE tc.id = je.contact_id
                           AND tc.tags && ARRAY['test','warmup','internal']::text[])) AS sends
       FROM contact
       WHERE owner_id = $1 AND tags && ARRAY['test','warmup','internal']::text[]`,
      [ownerId],
    );
    const ex = excludedRes.rows[0] ?? { tests: 0, warmups: 0, internals: 0, sends: 0 };

    // Deliberately NOT filtered by PIPELINE_ONLY: placement is a deliverability
    // measure, and the deliverability tests are precisely the cards carrying it.
    const placeRes = await client.query<{ inbox: number; promotions: number; spam: number; recorded: number }>(
      `SELECT
         count(*) FILTER (WHERE placement = 'inbox')::int      AS inbox,
         count(*) FILTER (WHERE placement = 'promotions')::int AS promotions,
         count(*) FILTER (WHERE placement = 'spam')::int       AS spam,
         count(*) FILTER (WHERE placement IS NOT NULL)::int    AS recorded
       FROM contact WHERE owner_id = $1`,
      [ownerId],
    );
    const pl = placeRes.rows[0] ?? { inbox: 0, promotions: 0, spam: 0, recorded: 0 };

    const reached = byChannel.reduce((sum, c) => sum + c.reached, 0);
    const won = stageCounts.won;

    return {
      excluded: {
        tests: Number(ex.tests),
        warmups: Number(ex.warmups),
        internals: Number(ex.internals),
        sends: Number(ex.sends),
      },
      placement: {
        inbox: Number(pl.inbox),
        promotions: Number(pl.promotions),
        spam: Number(pl.spam),
        recorded: Number(pl.recorded),
      },
      totalContacts,
      stageCounts,
      byChannel,
      medianTimeToReplyHours: median == null ? null : Math.round(Number(median) * 10) / 10,
      activePipeline: Number(s.active),
      won,
      winRate: reached > 0 ? won / reached : 0,
      unread: Number(s.unread),
      dueNow: Number(s.due),
      meetingsUpcoming: Number(s.meetings),
      avgTouchesPerContact: totalContacts > 0 ? Math.round((Number(s.touches) / totalContacts) * 10) / 10 : 0,
      topTags,
      weekly,
    };
  });
}
