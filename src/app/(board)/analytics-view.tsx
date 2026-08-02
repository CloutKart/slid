"use client";

import { useEffect, useState } from "react";
import type { Analytics, Stage } from "@/lib/types";
import { PLACEMENTS, STAGES } from "@/lib/types";
import { BAND_LABEL, type Reputation, type ReputationBand } from "@/lib/deliverability";

import { useCountUp } from "./use-motion";
import styles from "./board.module.css";

/**
 * A figure that counts to its value.
 *
 * Takes the number and its formatter separately so it counts in the number's
 * own units — a percentage keeps its sign, an integer stays an integer, and a
 * value that is genuinely unknown stays "—" rather than counting up to zero and
 * claiming something false.
 */
function Num({ value, format }: { value: number | null; format?: (n: number) => string }) {
  const shown = useCountUp(value ?? 0);
  if (value === null) return <>—</>;
  return <>{(format ?? ((n: number) => String(Math.round(n))))(shown)}</>;
}

const STAGE_LABEL: Record<Stage, string> = {
  queued: "Queued",
  contacted: "Reached out",
  replied: "Replied",
  meeting: "In talks",
  won: "Closed",
};

const pct = (x: number) => `${Math.round(x * 100)}%`;

function Kpi({
  label,
  value,
  num,
  format,
  sub,
  accent,
}: {
  label: string;
  value: string;
  /** When given, the figure counts to this instead of appearing. `value` stays
   *  the fallback for anything that isn't a number ("—", "day 2"). */
  num?: number | null;
  format?: (n: number) => string;
  sub?: string;
  accent?: boolean;
}) {
  return (
    <div className={`${styles.kpi} ${accent ? styles.kpiAccent : ""}`}>
      <span className={styles.kpiLabel}>{label}</span>
      <span className={styles.kpiNum}>
        {num === undefined ? value : <Num value={num} format={format} />}
      </span>
      {sub && <span className={styles.kpiSub}>{sub}</span>}
    </div>
  );
}

type AuthCheckView = { status: "pass" | "warn" | "fail"; record: string | null; problem: string; advice: string };
type CaptureHealth = { status: "active" | "expired" | "not_enabled" | "unknown"; expiration: string | null };
type AnalyticsWithExcluded = Analytics & { excluded?: { tests: number; warmups: number; sends: number } };

type Deliverability = {
  connected: boolean;
  mailbox?: string;
  domain?: string;
  auth?: { spf: AuthCheckView; dkim: AuthCheckView; dmarc: AuthCheckView; checkedAt?: string | null } | null;
  capture?: CaptureHealth;
  /** "observed" means someone else's board: everything derived from their
   *  mailbox row (warmup, watch health) is unavailable by design. */
  scope?: "own" | "observed";
  warmup?: { label: string; cap: number; plateau?: number; startedAt: string | null; day: number | null };
  volume?: { level: "ok" | "near" | "over"; sent: number; cap: number; label: string };
  bounces?: { bounced: number; sent: number; replied?: number; rate: number; level: "ok" | "near" | "over" };
  reputation?: Reputation;
};

const BAND_COLOR: Record<ReputationBand, string> = {
  strong: "var(--stage-won)",
  fair: "var(--stage-contacted)",
  at_risk: "var(--stage-contacted)",
  poor: "var(--accent)",
};

/**
 * One number for the domain's health, above the signals it's derived from.
 *
 * Shows the breakdown rather than just a score: a bare number nobody can
 * interrogate gets ignored the first time it disagrees with intuition. A
 * component with no data yet reads "—", never a passing mark.
 */
function ReputationMeter({ rep, observed }: { rep: Reputation; observed: boolean }) {
  const color = BAND_COLOR[rep.band];
  return (
    <div className={styles.repMeter}>
      <div className={styles.repScore} style={{ color }}>
        <Num value={rep.score} />
        <span className={styles.repScoreOutOf}>/100</span>
      </div>
      <div className={styles.repBody}>
        <div className={styles.repBandRow}>
          <span className={styles.repBand} style={{ color }}>
            {BAND_LABEL[rep.band]}
          </span>
          <span className={styles.repHeadline}>{rep.headline}</span>
        </div>
        <div className={styles.repBar}>
          <div className={styles.repBarFill} style={{ width: `${rep.score}%`, background: color }} />
        </div>
        <div className={styles.repBreakdown}>
          {rep.components.map((c) => (
            <span key={c.key} title={c.note || `${c.label}: full marks`}>
              {c.label} {c.earned === null ? "—" : `${c.earned}/${c.max}`}
            </span>
          ))}
        </div>
        {/* Volume and bounces are only as good as the Gmail watch feeding them.
            Say so rather than presenting a confident number built on stale data. */}
        {rep.confidence === "partial" && (
          <span className={styles.repPartial}>
            {observed
              ? "partial — warmup and watch health live on their mailbox, which isn't visible from here"
              : "partial — the Gmail watch isn't active, so volume and bounce figures may be incomplete"}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Inbox placement — where mail to these addresses actually landed.
 *
 * The number that matters is the spam share, and its denominator is `recorded`
 * rather than the whole board. A placement rate computed over every card would
 * count "never checked" as "delivered", which is exactly the reassuring lie a
 * deliverability panel exists to prevent. With nothing recorded it says so and
 * shows no rate at all.
 */
function Placement({ p }: { p: Analytics["placement"] }) {
  if (!p) return null;
  if (p.recorded === 0) {
    return (
      <p className={styles.placeEmpty}>
        no inbox placement recorded yet — open a test card and mark where it landed, or run a spam
        test and copy the result across
      </p>
    );
  }
  const spamRate = p.spam / p.recorded;
  return (
    <div className={styles.placeBlock}>
      <div className={styles.placeHead}>
        <span className="eyebrow">inbox placement</span>
        <span className={styles.placeRate} style={{ color: spamRate > 0 ? "var(--accent)" : "var(--fg-dim)" }}>
          {Math.round(spamRate * 100)}% spam
        </span>
      </div>
      <div className={styles.placeBar}>
        {PLACEMENTS.map((seg) => {
          const n = p[seg.key];
          if (n === 0) return null;
          return (
            <span
              key={seg.key}
              className={styles.placeSeg}
              style={{ width: `${(n / p.recorded) * 100}%`, background: seg.color }}
              title={`${n} ${seg.label}`}
            />
          );
        })}
      </div>
      <div className={styles.placeLegend}>
        {PLACEMENTS.map((seg) => (
          <span key={seg.key}>
            <span className={styles.legendDot} style={{ background: seg.color }} />
            {seg.label} {p[seg.key]}
          </span>
        ))}
        <span className={styles.placeOf}>of {p.recorded} checked</span>
      </div>
    </div>
  );
}

const STATUS_COLOR: Record<string, string> = {
  pass: "var(--stage-won)",
  warn: "var(--stage-contacted)",
  fail: "var(--accent)",
  ok: "var(--stage-won)",
  near: "var(--stage-contacted)",
  over: "var(--accent)",
};

function dateInputValue(value: string | null | undefined): string {
  return value && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : "";
}

function readableTime(value: string | null | undefined): string | null {
  if (!value || Number.isNaN(new Date(value).getTime())) return null;
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

async function getDeliverability(owner: string, refresh = false): Promise<Deliverability | null> {
  const qs = new URLSearchParams({ owner });
  if (refresh) qs.set("refresh", "1");
  const res = await fetch(`/api/deliverability?${qs}`);
  return res.ok ? (res.json() as Promise<Deliverability>) : null;
}

/** One authentication record: what it is, whether it's right, and — when it
 *  isn't — the literal record to publish. An error that tells you what to paste
 *  is worth ten that only say something is wrong. */
function AuthRow({ label, check, hint }: { label: string; check: AuthCheckView; hint: string }) {
  return (
    <div className={styles.statRow} style={{ alignItems: "flex-start", flexWrap: "wrap" }}>
      <span style={{ width: 60, fontSize: 12, color: "var(--fg-dim)" }}>{label}</span>
      <span
        style={{ width: 52, fontSize: 12, fontWeight: 600, color: STATUS_COLOR[check.status] }}
      >
        {check.status}
      </span>
      <span style={{ flex: 1, minWidth: 200, fontSize: 12, color: "var(--fg-dim)" }}>
        {check.problem || hint}
        {check.status !== "pass" && (
          <>
            <br />
            <code style={{ fontSize: 11, color: "var(--fg-faint)", wordBreak: "break-all" }}>
              {check.advice}
            </code>
          </>
        )}
      </span>
    </div>
  );
}

function CaptureRow({ capture }: { capture?: CaptureHealth }) {
  const status = capture?.status ?? "not_enabled";
  const expiration = readableTime(capture?.expiration);
  const active = status === "active";
  const copy = active
    ? `Gmail capture is live${expiration ? ` · watch ends ${expiration}` : ""}`
    : status === "expired"
      ? `Gmail watch expired${expiration ? ` ${expiration}` : ""} · sent and reply counts may be stale`
      // "unknown" is not "off": watch health lives on their mailbox row, which
      // stays private. Claiming it is disabled would be inventing a fact.
      : status === "unknown"
        ? "watch health is on their mailbox, which isn't visible from here · counts may be incomplete"
        : capture
          ? "Gmail watch is not enabled · sent and reply counts may be incomplete"
          : "Gmail watch status is unavailable";

  return (
    <div className={styles.statRow} style={{ alignItems: "flex-start", flexWrap: "wrap" }}>
      <span style={{ width: 60, fontSize: 12, color: "var(--fg-dim)" }}>capture</span>
      <span
        style={{ width: 76, fontSize: 12, fontWeight: 600, color: active ? STATUS_COLOR.ok : STATUS_COLOR.near }}
      >
        {active ? "active" : status === "expired" ? "expired" : status === "unknown" ? "—" : "off"}
      </span>
      <span style={{ flex: 1, minWidth: 200, fontSize: 12, color: "var(--fg-dim)" }}>{copy}</span>
    </div>
  );
}

export default function AnalyticsView({ owner }: { owner: string }) {
  const [a, setA] = useState<AnalyticsWithExcluded | null>(null);
  const [d, setD] = useState<Deliverability | null>(null);
  const [warmupStartedAt, setWarmupStartedAt] = useState("");
  const [plateau, setPlateau] = useState("");
  const [warmupState, setWarmupState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [refreshing, setRefreshing] = useState(false);

  function syncWarmupFields(deliverability: Deliverability) {
    setWarmupStartedAt(dateInputValue(deliverability.warmup?.startedAt));
    setPlateau(deliverability.warmup?.plateau != null ? String(deliverability.warmup.plateau) : "");
  }

  // Follows the board being viewed. On someone else's board the route returns
  // the "observed" scope: DNS, volume and bounces, but nothing read from their
  // mailbox row.
  useEffect(() => {
    let active = true;
    getDeliverability(owner)
      .then((x) => {
        if (!active || !x) return;
        setD(x);
        syncWarmupFields(x);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
    // Refetches when the viewed board changes — the panel now describes THAT
    // board's domain, so leaving it stale would attribute one team's
    // reputation to another.
  }, [owner]);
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

  async function refreshDeliverability() {
    setRefreshing(true);
    try {
      const next = await getDeliverability(owner, true);
      if (next) setD(next);
    } finally {
      setRefreshing(false);
    }
  }

  async function saveWarmup(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const parsedPlateau = plateau.trim() === "" ? null : Number(plateau);
    const start = warmupStartedAt ? new Date(`${warmupStartedAt}T00:00:00.000Z`) : null;

    if (
      (start && Number.isNaN(start.getTime())) ||
      (parsedPlateau !== null && (!Number.isInteger(parsedPlateau) || parsedPlateau < 1 || parsedPlateau > 2000))
    ) {
      setWarmupState("error");
      return;
    }

    setWarmupState("saving");
    try {
      const res = await fetch("/api/deliverability", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ warmupStartedAt: start?.toISOString() ?? null, plateau: parsedPlateau }),
      });
      if (!res.ok) throw new Error("Could not save warmup settings");

      const next = await getDeliverability(owner);
      if (next) {
        setD(next);
        syncWarmupFields(next);
      }
      setWarmupState("saved");
    } catch {
      setWarmupState("error");
    }
  }

  if (!a) return <div className={styles.stats}><div className={styles.todayEmpty}>loading analytics…</div></div>;

  const reached = a.byChannel.reduce((s, c) => s + c.reached, 0);
  const replied = a.byChannel.reduce((s, c) => s + c.replied, 0);
  const replyRate = reached ? replied / reached : 0;
  const maxStage = Math.max(1, ...STAGES.map((s) => a.stageCounts[s]));
  const maxTag = Math.max(1, ...a.topTags.map((t) => t.n));
  const maxWeek = Math.max(1, ...a.weekly.map((w) => w.touches));

  return (
    <div className={styles.stats}>
      {/* Deliverability first: if the sending domain is unhealthy, none of the
          pipeline numbers below are going to improve. */}
      {d?.connected && (
        <div className={styles.statsSection} style={{ marginBottom: 18 }}>
          <div className={styles.deliverabilityHeader}>
            <p className="eyebrow">
              deliverability · {d.domain}
            </p>
            <button
              className={`btn ${styles.deliverabilityRefresh}`}
              type="button"
              onClick={() => void refreshDeliverability()}
              disabled={refreshing}
            >
              {refreshing ? "refreshing…" : "refresh"}
            </button>
          </div>

          {d.reputation && <ReputationMeter rep={d.reputation} observed={d.scope === "observed"} />}

          <div className={styles.kpiGrid} style={{ marginBottom: 10 }}>
            <Kpi
              label="sent · 24h"
              value={String(d.volume?.sent ?? 0)}
              num={d.volume?.sent ?? 0}
              sub={`ceiling ${d.volume?.cap ?? "—"}`}
              accent={d.volume?.level === "over"}
            />
            <Kpi
              label="warmup"
              value={d.scope === "observed" ? "—" : d.warmup?.day != null ? `day ${d.warmup.day}` : "—"}
              sub={
                d.scope === "observed"
                  ? "on their mailbox"
                  : d.warmup?.startedAt
                    ? `ceiling ${d.warmup.cap}/day`
                    : "start date not set"
              }
            />
            <Kpi
              label="bounce rate"
              // Null, not zero, when nothing has been sent: a bounce rate
              // counting up to 0% would claim a clean record nobody earned.
              value={d.bounces && d.bounces.sent > 0 ? pct(d.bounces.rate) : "—"}
              num={d.bounces && d.bounces.sent > 0 ? d.bounces.rate : null}
              format={pct}
              sub={d.bounces ? `${d.bounces.bounced}/${d.bounces.sent} · 30d` : undefined}
              accent={d.bounces?.level === "over"}
            />
          </div>

          {d.volume && (
            <div
              style={{
                fontSize: 12,
                marginBottom: 10,
                color: d.volume.level === "ok" ? "var(--fg-dim)" : STATUS_COLOR[d.volume.level],
              }}
            >
              {d.scope === "observed"
                ? `${d.volume.sent} sent in the last 24h · their ceiling isn't visible, so this is measured against the default of ${d.volume.cap}`
                : `${d.warmup?.label} · ${d.volume.label}`}
            </div>
          )}

          <Placement p={a.placement} />

          {/* Writing to someone else's mailbox settings is not a thing an
              observer or a colleague may do — the route refuses it, and showing
              the control anyway would just be a button that always errors. */}
          {d.scope !== "observed" && (
          <form className={styles.warmupForm} onSubmit={(e) => void saveWarmup(e)}>
            <div className={styles.warmupFormHead}>
              <span className="eyebrow">sending settings</span>
              <span className={styles.warmupFormHint}>leave blank to reset</span>
            </div>
            <div className={styles.warmupControls}>
              <label className={styles.warmupField}>
                <span>warmup started</span>
                <input
                  className={styles.warmupInput}
                  type="date"
                  value={warmupStartedAt}
                  onChange={(e) => {
                    setWarmupStartedAt(e.target.value);
                    setWarmupState("idle");
                  }}
                />
              </label>
              <label className={styles.warmupField}>
                <span>daily ceiling</span>
                <input
                  className={styles.warmupInput}
                  type="number"
                  min="1"
                  max="2000"
                  inputMode="numeric"
                  value={plateau}
                  onChange={(e) => {
                    setPlateau(e.target.value);
                    setWarmupState("idle");
                  }}
                />
              </label>
              <button className="btn btn--primary" type="submit" disabled={warmupState === "saving"}>
                {warmupState === "saving" ? "saving…" : "save"}
              </button>
              <span
                className={styles.warmupSaveState}
                aria-live="polite"
                style={{ color: warmupState === "error" ? "var(--accent)" : undefined }}
              >
                {warmupState === "saved"
                  ? "saved"
                  : warmupState === "error"
                    ? "use a valid date and ceiling from 1–2000"
                    : ""}
              </span>
            </div>
          </form>
          )}

          {d.auth ? (
            <>
              <div className={styles.dnsCheckedAt}>
                DNS checked {readableTime(d.auth.checkedAt) ?? "time unavailable"}
              </div>
              <div className={styles.statTable}>
                <CaptureRow capture={d.capture} />
                <AuthRow label="SPF" check={d.auth.spf} hint="who may send as this domain" />
                <AuthRow label="DKIM" check={d.auth.dkim} hint="outgoing mail is signed" />
                <AuthRow label="DMARC" check={d.auth.dmarc} hint="what receivers do when checks fail" />
              </div>
            </>
          ) : (
            <>
              <div className={styles.dnsCheckedAt}>DNS check time unavailable</div>
              <div className={styles.statTable}>
                <CaptureRow capture={d.capture} />
              </div>
              <div className={styles.cardMeta} style={{ marginTop: 8 }}>couldn&apos;t read DNS records just now</div>
            </>
          )}
        </div>
      )}

      <p className="eyebrow" style={{ marginBottom: 10 }}>
        pipeline analytics
      </p>
      {/* Say what these numbers exclude. A seed inbox silently missing from the
          funnel is more confusing than a line explaining it isn't a prospect. */}
      {a.excluded && a.excluded.tests + a.excluded.warmups > 0 && (
        <p style={{ fontSize: 11, color: "var(--fg-faint)", margin: "-4px 0 10px" }}>
          excludes{" "}
          {a.excluded.tests > 0 && (
            <>
              <b>{a.excluded.tests}</b> deliverability test{a.excluded.tests === 1 ? "" : "s"}
            </>
          )}
          {a.excluded.tests > 0 && a.excluded.warmups > 0 && " and "}
          {a.excluded.warmups > 0 && (
            <>
              <b>{a.excluded.warmups}</b> warmup card{a.excluded.warmups === 1 ? "" : "s"}
            </>
          )}
          {a.excluded.sends > 0 && <> · {a.excluded.sends} sends</>} — real mail that counts toward
          the domain above, but isn&apos;t pipeline
        </p>
      )}
      <div className={styles.kpiGrid}>
        <Kpi label="contacts" value={String(a.totalContacts)} num={a.totalContacts} />
        <Kpi label="active pipeline" value={String(a.activePipeline)} num={a.activePipeline} sub="in flight" />
        <Kpi label="reply rate" value={pct(replyRate)} num={replyRate} format={pct} sub={`${replied}/${reached}`} />
        <Kpi label="win rate" value={pct(a.winRate)} num={a.winRate} format={pct} sub={`${a.won} won`} />
        <Kpi label="median reply" value={a.medianTimeToReplyHours == null ? "—" : `${a.medianTimeToReplyHours}h`} />
        <Kpi label="follow-ups due" value={String(a.dueNow)} num={a.dueNow} accent={a.dueNow > 0} />
        <Kpi label="replies to handle" value={String(a.unread)} num={a.unread} accent={a.unread > 0} />
        <Kpi label="meetings ahead" value={String(a.meetingsUpcoming)} num={a.meetingsUpcoming} />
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
