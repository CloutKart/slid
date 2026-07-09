"use client";

import { useEffect, useState } from "react";
import type { Analytics, Stage } from "@/lib/types";
import { STAGES } from "@/lib/types";
import styles from "./board.module.css";

const STAGE_LABEL: Record<Stage, string> = {
  queued: "Queued",
  contacted: "Reached out",
  replied: "Replied",
  meeting: "In talks",
  won: "Closed",
};

const pct = (x: number) => `${Math.round(x * 100)}%`;

function Kpi({ label, value, sub, accent }: { label: string; value: string; sub?: string; accent?: boolean }) {
  return (
    <div className={`${styles.kpi} ${accent ? styles.kpiAccent : ""}`}>
      <span className={styles.kpiLabel}>{label}</span>
      <span className={styles.kpiNum}>{value}</span>
      {sub && <span className={styles.kpiSub}>{sub}</span>}
    </div>
  );
}

export default function AnalyticsView({ owner }: { owner: string }) {
  const [a, setA] = useState<Analytics | null>(null);
  useEffect(() => {
    let active = true;
    fetch(`/api/analytics?owner=${owner}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => active && d && setA(d.analytics))
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [owner]);

  if (!a) return <div className={styles.stats}><div className={styles.todayEmpty}>loading analytics…</div></div>;

  const reached = a.byChannel.reduce((s, c) => s + c.reached, 0);
  const replied = a.byChannel.reduce((s, c) => s + c.replied, 0);
  const replyRate = reached ? replied / reached : 0;
  const maxStage = Math.max(1, ...STAGES.map((s) => a.stageCounts[s]));
  const maxTag = Math.max(1, ...a.topTags.map((t) => t.n));
  const maxWeek = Math.max(1, ...a.weekly.map((w) => w.touches));

  return (
    <div className={styles.stats}>
      <p className="eyebrow" style={{ marginBottom: 10 }}>
        pipeline analytics
      </p>
      <div className={styles.kpiGrid}>
        <Kpi label="contacts" value={String(a.totalContacts)} />
        <Kpi label="active pipeline" value={String(a.activePipeline)} sub="in flight" />
        <Kpi label="reply rate" value={pct(replyRate)} sub={`${replied}/${reached}`} />
        <Kpi label="win rate" value={pct(a.winRate)} sub={`${a.won} won`} />
        <Kpi label="median reply" value={a.medianTimeToReplyHours == null ? "—" : `${a.medianTimeToReplyHours}h`} />
        <Kpi label="follow-ups due" value={String(a.dueNow)} accent={a.dueNow > 0} />
        <Kpi label="replies to handle" value={String(a.unread)} accent={a.unread > 0} />
        <Kpi label="meetings ahead" value={String(a.meetingsUpcoming)} />
      </div>

      <div className={styles.statsSection}>
        <p className="eyebrow" style={{ marginBottom: 8 }}>reply rate by channel</p>
        <div className={styles.statTable}>
          {a.byChannel.length === 0 && <div className={styles.cardMeta} style={{ padding: 12 }}>No contacts yet.</div>}
          {a.byChannel.map((c) => (
            <div key={c.channel} className={styles.statRow}>
              <span className={c.channel === "email" ? "tag tag--email" : "tag tag--linkedin"} style={{ width: 44 }}>
                {c.channel === "email" ? "mail" : "in"}
              </span>
              <div className={styles.barTrack}>
                <div className={styles.barFill} style={{ width: pct(c.replyRate) }} />
              </div>
              <span style={{ width: 96, textAlign: "right", fontSize: 12, color: "var(--fg-dim)" }}>
                {c.replied}/{c.reached}
              </span>
              <span className={styles.kpiNum} style={{ fontSize: 15, width: 48, textAlign: "right" }}>
                {pct(c.replyRate)}
              </span>
            </div>
          ))}
        </div>
      </div>

      <div className={styles.statsSection}>
        <p className="eyebrow" style={{ marginBottom: 8 }}>stage funnel</p>
        <div className={styles.funnel}>
          {STAGES.map((s, i) => (
            <div key={s} className={styles.funnelRow}>
              <span className={styles.funnelLabel}>
                {String(i + 1).padStart(2, "0")} {STAGE_LABEL[s]}
              </span>
              <span className={styles.funnelBar} style={{ width: `${(a.stageCounts[s] / maxStage) * 100}%` }} />
              <span className={styles.funnelNum}>
                {a.stageCounts[s]}
                {a.totalContacts > 0 && (
                  <span style={{ color: "var(--fg-faint)" }}> · {pct(a.stageCounts[s] / a.totalContacts)}</span>
                )}
              </span>
            </div>
          ))}
        </div>
      </div>

      {a.topTags.length > 0 && (
        <div className={styles.statsSection}>
          <p className="eyebrow" style={{ marginBottom: 8 }}>top tags</p>
          {a.topTags.map((t) => (
            <div key={t.tag} className={styles.tagBarRow}>
              <span className={styles.tagBarLabel}>#{t.tag}</span>
              <div className={styles.barTrack}>
                <div className={styles.barFill} style={{ width: `${(t.n / maxTag) * 100}%`, opacity: 0.5 }} />
              </div>
              <span className={styles.tagBarNum}>{t.n}</span>
            </div>
          ))}
        </div>
      )}

      <div className={styles.statsSection}>
        <p className="eyebrow" style={{ marginBottom: 8 }}>
          activity · last 8 weeks{" "}
          <span style={{ color: "var(--fg-faint)" }}>· {a.avgTouchesPerContact} touches/contact</span>
        </p>
        <div className={styles.weekBars}>
          {a.weekly.map((w) => {
            const h = (w.touches / maxWeek) * 100;
            const replyShare = w.touches ? (w.replies / w.touches) * 100 : 0;
            const [, m, d] = w.weekStart.split("-");
            return (
              <div key={w.weekStart} className={styles.weekCol} title={`${w.touches} touches · ${w.replies} replies`}>
                <div className={styles.weekStack}>
                  <div style={{ height: `${h}%`, width: "100%", display: "flex", flexDirection: "column", justifyContent: "flex-end" }}>
                    <div className={styles.weekTouches} style={{ flex: 1 }} />
                    <div className={styles.weekReplies} style={{ height: `${replyShare}%` }} />
                  </div>
                </div>
                <span className={styles.weekLabel}>{`${Number(m)}/${Number(d)}`}</span>
              </div>
            );
          })}
        </div>
        <div className={styles.legendRow}>
          <span><span className={styles.legendDot} style={{ background: "var(--border)" }} />touches</span>
          <span><span className={styles.legendDot} style={{ background: "var(--accent)" }} />replies</span>
        </div>
      </div>
    </div>
  );
}
