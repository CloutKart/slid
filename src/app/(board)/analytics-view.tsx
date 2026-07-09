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

function pct(x: number): string {
  return `${Math.round(x * 100)}%`;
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

  if (!a) return <div className={styles.today}><div className={styles.todayEmpty}>loading analytics…</div></div>;

  const overallReached = a.byChannel.reduce((s, c) => s + c.reached, 0);
  const overallReplied = a.byChannel.reduce((s, c) => s + c.replied, 0);
  const overallRate = overallReached ? overallReplied / overallReached : 0;
  const maxStage = Math.max(1, ...STAGES.map((s) => a.stageCounts[s]));

  return (
    <div className={styles.today}>
      <div className={styles.kpiRow}>
        <div className={styles.kpi}>
          <span className={styles.kpiLabel}>contacts</span>
          <span className={styles.kpiNum}>{a.totalContacts}</span>
        </div>
        <div className={styles.kpi}>
          <span className={styles.kpiLabel}>reply rate</span>
          <span className={styles.kpiNum}>{pct(overallRate)}</span>
        </div>
        <div className={styles.kpi}>
          <span className={styles.kpiLabel}>median time-to-reply</span>
          <span className={styles.kpiNum}>
            {a.medianTimeToReplyHours == null ? "—" : `${a.medianTimeToReplyHours}h`}
          </span>
        </div>
      </div>

      <p className="eyebrow" style={{ margin: "22px 0 8px" }}>
        reply rate by channel
      </p>
      <div className={styles.statTable}>
        {a.byChannel.length === 0 && <div className={styles.cardMeta}>No contacts yet.</div>}
        {a.byChannel.map((c) => (
          <div key={c.channel} className={styles.statRow}>
            <span className={c.channel === "email" ? "tag tag--email" : "tag tag--linkedin"}>
              {c.channel === "email" ? "mail" : "in"}
            </span>
            <span style={{ flex: 1 }}>
              {c.replied}/{c.reached} replied
            </span>
            <span className={styles.kpiNum} style={{ fontSize: 16 }}>
              {pct(c.replyRate)}
            </span>
          </div>
        ))}
      </div>

      <p className="eyebrow" style={{ margin: "22px 0 8px" }}>
        stage funnel
      </p>
      <div className={styles.funnel}>
        {STAGES.map((s, i) => (
          <div key={s} className={styles.funnelRow}>
            <span className={styles.funnelLabel}>
              {String(i + 1).padStart(2, "0")} {STAGE_LABEL[s]}
            </span>
            <span className={styles.funnelBar} style={{ width: `${(a.stageCounts[s] / maxStage) * 100}%` }} />
            <span className={styles.funnelNum}>{a.stageCounts[s]}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
