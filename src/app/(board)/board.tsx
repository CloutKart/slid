"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { useRouter } from "next/navigation";
import type { Contact, JournalEvent, OwnerTask, Placement, Stage, TeamMember } from "@/lib/types";
import { ASIDE_COLUMNS, PLACEMENTS, STAGES, asideColumnFor, isNonPipeline, placementMeta, type AsideColumnKey } from "@/lib/types";
import { bucketToday, buildNotifications, countdownTo, isDueForFollowup, isSnoozed, relationshipHealth, todayCount, type Health, type NotificationItem, type TodayBuckets } from "@/lib/followup";
import { subscribeToPush, hasLocalPushSubscription } from "./push-client";
import { useEscape } from "./use-escape";
import { toast, Toasts } from "./toast";
import { titleFor } from "@/lib/org";
import { checkTemplated } from "@/lib/guardrail";
import { COMMAND_HELP, parseCommand } from "@/lib/journal-commands";
import AIPanel from "./ai-panel";
import AnalyticsView from "./analytics-view";
import AiLogView from "./ai-log-view";
import TasksView from "./tasks-view";
import EmailComposer from "./email-composer";
import VoiceModal from "./voice-modal";
import { CalendarAgenda, CalendarPicker } from "./calendar-popup";
import Palette from "./palette";
import ImportModal from "./import-modal";
import TemplatesModal from "./templates-modal";
import StageTabs, { type TabItem } from "./stage-tabs";
import ActionSheet from "./action-sheet";
import { useIsMobile, usePressHold } from "./use-mobile";
import { useArrivals, useLeaving, useRise } from "./use-motion";
import styles from "./board.module.css";

type SessionInfo = {
  userId: string;
  role: "founder" | "member" | "observer";
  name: string;
  /** What this person's org is called, shown above their own board in place of
   *  the generic "your board". Null for orgs without a name of their own. */
  orgLabel: string | null;
};

let clockSnapshot = Date.now();

function subscribeClock(callback: () => void): () => void {
  const update = () => {
    clockSnapshot = Date.now();
    callback();
  };
  update();
  window.addEventListener("focus", update);
  const interval = window.setInterval(update, 60_000);
  return () => {
    window.removeEventListener("focus", update);
    window.clearInterval(interval);
  };
}

function getClockSnapshot(): number {
  return clockSnapshot;
}

/**
 * The clock, as a store rather than state, so every relative time on the board
 * ticks off one subscription.
 *
 * The server snapshot is the server's own `Date.now()`, handed down as a prop —
 * NOT this module's. React renders the hydrating pass from getServerSnapshot,
 * so if that read the client's clock it would disagree with the HTML by however
 * long the request took, and every "19m ago" on the board would be a hydration
 * mismatch that throws the whole tree away and re-renders it.
 */
function useNow(serverNow: number): number {
  const server = useCallback(() => serverNow, [serverNow]);
  return useSyncExternalStore(subscribeClock, getClockSnapshot, server);
}

const STAGE_META: Record<Stage, { label: string; num: string; tick: string }> = {
  queued: { label: "Queued", num: "01", tick: "var(--stage-queued)" },
  contacted: { label: "Reached out", num: "02", tick: "var(--stage-contacted)" },
  replied: { label: "Replied", num: "03", tick: "var(--stage-replied)" },
  meeting: { label: "In talks", num: "04", tick: "var(--stage-meeting)" },
  won: { label: "Closed", num: "05", tick: "var(--stage-won)" },
};

const HEALTH_META: Record<Health, { label: string; color: string }> = {
  active: { label: "active", color: "var(--health-active)" },
  warm: { label: "warm", color: "var(--health-warm)" },
  cold: { label: "cold", color: "var(--health-cold)" },
  dormant: { label: "dormant", color: "var(--health-dormant)" },
};

const HEALTH_ORDER: Health[] = ["active", "warm", "cold", "dormant"];

// The four milestones a thread passes through. A node is "reached" once the card
// has advanced to (or past) its stage — derived from the stage alone, no fetch.
const TIMELINE: { stage: Stage; label: string }[] = [
  { stage: "contacted", label: "Sent" },
  { stage: "replied", label: "Replied" },
  { stage: "meeting", label: "Meeting" },
  { stage: "won", label: "Closed" },
];

function CardTimeline({ stage }: { stage: Stage }) {
  const reachedIdx = STAGES.indexOf(stage);
  return (
    <div className={styles.timelineRail} aria-hidden="true">
      {TIMELINE.map((node, i) => {
        const reached = reachedIdx >= STAGES.indexOf(node.stage);
        return (
          <Fragment key={node.stage}>
            {i > 0 && (
              <span className={`${styles.timelineSeg} ${reached ? styles.timelineSegOn : ""}`} />
            )}
            <span
              className={styles.timelineNode}
              style={reached ? { background: STAGE_META[node.stage].tick } : undefined}
              title={`${node.label}${reached ? " ✓" : ""}`}
            />
          </Fragment>
        );
      })}
    </div>
  );
}

const DIGEST_FALLBACK: Record<Stage, string> = {
  queued: "Why we're reaching out",
  contacted: "Sent — awaiting reply",
  replied: "They replied — review the ask",
  meeting: "In conversation — next step pending",
  won: "Closed",
};

function digestOf(c: Contact): string {
  return c.digest?.trim() || DIGEST_FALLBACK[c.stage];
}

function relativeTime(iso: string, now: number): string {
  const s = Math.max(0, (now - new Date(iso).getTime()) / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  const d = Math.round(s / 86_400);
  return d < 14 ? `${d}d ago` : `${Math.round(d / 7)}w ago`;
}

function snoozePresets(): { label: string; until: Date }[] {
  const d = (days: number) => new Date(Date.now() + days * 86_400_000);
  const nextMonday = () => {
    const m = new Date();
    m.setHours(9, 0, 0, 0);
    m.setDate(m.getDate() + ((8 - m.getDay()) % 7 || 7));
    return m;
  };
  return [
    { label: "3 days", until: d(3) },
    { label: "1 week", until: d(7) },
    { label: "next Monday", until: nextMonday() },
  ];
}

function wait(ms: number) {
  return new Promise<void>((resolve) => window.setTimeout(resolve, ms));
}

function waitLayout() {
  return new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

function usePrefersReducedMotion(): boolean {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduce(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return reduce;
}

type GmailStatus = { connected: boolean; email: string | null; watching: boolean };

export default function Board({
  initialContacts,
  viewOwner,
  viewOwnerName,
  session,
  observing,
  autoMove: autoMoveInitial,
  serverNow,
  team,
  onSignOut,
  onReconnect,
}: {
  initialContacts: Contact[];
  viewOwner: string;
  viewOwnerName: string;
  session: SessionInfo;
  /** The org label when this is a PIN-gated observer session, else null. */
  observing: string | null;
  /** Whether slid applies the AI's stage suggestions without being asked. */
  autoMove: boolean;
  /** The server's clock at render time. Every relative time on the board is
   *  measured from it until the client's own clock takes over. */
  serverNow: number;
  team: TeamMember[];
  onSignOut: () => Promise<void>;
  onReconnect: () => Promise<void>;
}) {
  const router = useRouter();
  const [contacts, setContacts] = useState<Contact[]>(initialContacts);
  const [openId, setOpenId] = useState<string | null>(null);
  const [openRect, setOpenRect] = useState<DOMRect | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [showBell, setShowBell] = useState(false);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [overStage, setOverStage] = useState<Stage | null>(null);
  const [gmail, setGmail] = useState<GmailStatus | null>(null);
  const [gmailBusy, setGmailBusy] = useState(false);
  const [view, setView] = useState<"board" | "today" | "tasks" | "stats" | "ai">("board");
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [showCapture, setShowCapture] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const [showAgenda, setShowAgenda] = useState(false);
  const [showVoice, setShowVoice] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const [ownerTasks, setOwnerTasks] = useState<OwnerTask[]>([]);
  const [pushState, setPushState] = useState<"unknown" | "off" | "on" | "unavailable">("unknown");
  const [pushError, setPushError] = useState<string | null>(null);
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [healthFilter, setHealthFilter] = useState<Health | null>(null);
  const [choreoHideId, setChoreoHideId] = useState<string | null>(null);
  const [highlightStage, setHighlightStage] = useState<Stage | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [sheetId, setSheetId] = useState<string | null>(null);
  // Set when someone tries to change something they may only look at. Without
  // it the attempt simply does nothing, which reads as the app being broken
  // rather than as a boundary being enforced.
  const [blocked, setBlocked] = useState<"move" | "edit" | "add" | null>(null);
  const [autoMove, setAutoMove] = useState(autoMoveInitial);
  const [editContact, setEditContact] = useState<Contact | null>(null);
  const choreoSkipFlipRef = useRef<string | null>(null);

  const canWrite = viewOwner === session.userId;
  const isMobile = useIsMobile();
  // Which cards just became interesting. The board replaces its whole list every
  // 15s, so without this a reply landing is a silent reshuffle — you see that
  // something moved, never what.
  const arrived = useArrivals(contacts);
  // In observer mode the app is narrating somebody else's board, so the second
  // person is simply false: "you already emailed Alena" was never true of the
  // person reading it. Null everywhere else, where "you" is correct — including
  // for a colleague viewing a peer, who is still a member of this board's world.
  const ownerFirst = observing ? viewOwnerName.split(" ")[0] || viewOwnerName : null;
  const now = useNow(serverNow);
  const notif = buildNotifications(contacts, ownerTasks, now);
  // Pops only when the count RISES: a badge celebrating you clearing your
  // unreads is confetti for doing the washing up.
  const bellRising = useRise(notif.total);
  const snoozed = contacts.filter((c) => isSnoozed(c, now));
  const today = bucketToday(contacts, now);
  const allTags = [...new Set(contacts.flatMap((c) => c.tags ?? []))].sort();

  // ---- FLIP: animate any card whose position changed since last render ----
  const reduceMotion = usePrefersReducedMotion();
  const boardRef = useRef<HTMLDivElement>(null);
  const prevRects = useRef<Map<string, DOMRect>>(new Map());
  useLayoutEffect(() => {
    const container = boardRef.current;
    if (!container) return;
    const cards = container.querySelectorAll<HTMLElement>("[data-card-id]");
    const present = new Set<string>();
    cards.forEach((el) => {
      const id = el.dataset.cardId!;
      present.add(id);
      const next = el.getBoundingClientRect();
      const prev = prevRects.current.get(id);
      if (choreoSkipFlipRef.current === id) {
        prevRects.current.set(id, next);
        return;
      }
      if (prev && !reduceMotion) {
        const dx = prev.left - next.left;
        const dy = prev.top - next.top;
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
          el.animate(
            [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0, 0)" }],
            { duration: 280, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
          );
        }
      }
      prevRects.current.set(id, next);
    });
    for (const key of [...prevRects.current.keys()]) {
      if (!present.has(key)) prevRects.current.delete(key);
    }
  }, [contacts, reduceMotion]);

  // ---- Mutations ----
  async function patch(body: Record<string, unknown>) {
    const res = await fetch("/api/contacts", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    // The server refuses every write from a read-only session (requireWriter →
    // 403 read_only). Catching it here means any path that slips past the UI
    // still says why, instead of failing silently.
    if (res.status === 403) {
      const body = await res.json().catch(() => null);
      if (body?.error === "read_only") {
        setBlocked("edit");
        throw new Error("read_only");
      }
    }
    if (!res.ok) throw new Error("request failed");
    return res.json();
  }

  async function moveStage(id: string, toStage: Stage) {
    if (!canWrite) return;
    const snapshot = contacts;
    setContacts((cs) =>
      cs.map((c) => (c.id === id ? { ...c, stage: toStage, last_activity_at: new Date().toISOString() } : c)),
    );
    try {
      const { contact } = await patch({ action: "move", contactId: id, toStage });
      setContacts((cs) => cs.map((c) => (c.id === id ? contact : c)));
    } catch {
      setContacts(snapshot);
      toast("couldn't save — change reverted", "error");
    }
  }

  function advance(id: string) {
    const c = contacts.find((x) => x.id === id);
    if (!c) return;
    const idx = STAGES.indexOf(c.stage);
    if (idx < STAGES.length - 1) moveStage(id, STAGES[idx + 1]);
  }

  async function applyPatch(id: string, body: Record<string, unknown>, optimistic: Partial<Contact>) {
    if (!canWrite) return;
    const snapshot = contacts;
    setContacts((cs) => cs.map((c) => (c.id === id ? { ...c, ...optimistic } : c)));
    try {
      const { contact } = await patch({ ...body, contactId: id });
      if (contact) setContacts((cs) => cs.map((c) => (c.id === id ? contact : c)));
    } catch {
      setContacts(snapshot);
      toast("couldn't save — change reverted", "error");
    }
  }

  const snooze = (id: string, until: Date) =>
    applyPatch(id, { action: "snooze", until: until.toISOString() }, { snooze_until: until.toISOString() });
  const unsnooze = (id: string) =>
    applyPatch(id, { action: "unsnooze" }, { snooze_until: null });
  const scheduleMeeting = (id: string, at: Date | null) =>
    applyPatch(
      id,
      { action: "schedule_meeting", at: at ? at.toISOString() : null },
      { next_meeting_at: at ? at.toISOString() : null },
    );
  const setContactTags = (id: string, tags: string[]) => applyPatch(id, { action: "tags", tags }, { tags });
  const setPlacement = (id: string, placement: Placement | null) =>
    applyPatch(
      id,
      { action: "placement", placement },
      { placement, placement_source: placement ? "manual" : null },
    );

  async function deleteCard(id: string) {
    if (!canWrite) return;
    const snapshot = contacts;
    setContacts((cs) => cs.filter((c) => c.id !== id));
    if (openId === id) {
      setOpenId(null);
      setOpenRect(null);
    }
    if (editContact?.id === id) {
      setEditContact(null);
    }
    try {
      const res = await fetch(`/api/contacts?id=${id}`, { method: "DELETE" });
      if (!res.ok) throw new Error("delete failed");
      toast("card deleted", "info");
      router.refresh();
    } catch {
      setContacts(snapshot);
      toast("couldn't delete — change reverted", "error");
    }
  }

  // `rect` (the clicked tile's bounds) lets the expanded card grow out of it.
  // Openers without a tile (bell, palette, today/tasks rows) pass none → a plain pop.
  async function openCard(id: string, rect?: DOMRect) {
    setOpenId(id);
    setOpenRect(rect ?? null);
    setShowBell(false);
    const c = contacts.find((x) => x.id === id);
    if (c?.unread && canWrite) {
      setContacts((cs) => cs.map((x) => (x.id === id ? { ...x, unread: false } : x)));
      try {
        await patch({ action: "read", contactId: id });
      } catch {
        /* non-critical */
      }
    }
  }

  function upsertContact(contact: Contact) {
    setContacts((cs) => {
      const exists = cs.some((c) => c.id === contact.id);
      return exists ? cs.map((c) => (c.id === contact.id ? contact : c)) : [contact, ...cs];
    });
  }

  // ---- Live updates: poll our own board so webhook-driven replies surface
  // (and animate to Replied via FLIP) without a manual refresh. This polls the
  // app, never Gmail. Paused while the user is actively interacting. ----
  const interacting = draggingId !== null || showAdd || openId !== null;
  const interactingRef = useRef(interacting);
  useEffect(() => {
    interactingRef.current = interacting;
  }, [interacting]);
  useEffect(() => {
    if (!canWrite) return;
    let cancelled = false;
    async function refresh() {
      if (interactingRef.current) return;
      try {
        const res = await fetch(`/api/contacts?owner=${viewOwner}`);
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled && Array.isArray(data.contacts)) setContacts(data.contacts);
      } catch {
        /* transient */
      }
    }
    const iv = setInterval(refresh, 15000);
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      clearInterval(iv);
      window.removeEventListener("focus", refresh);
    };
  }, [canWrite, viewOwner]);

  // ---- Viewed board's tasks: power the bell's "overdue promises" group ----
  // Not gated on canWrite: the bell already reflects the *viewed* board's replies
  // and meetings, so its promises should too. RLS decides what's readable — a
  // founder sees a member's tasks; a member asking for another owner gets none.
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetch(`/api/tasks?owner=${viewOwner}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (!cancelled && d) setOwnerTasks(d.tasks ?? []);
        })
        .catch(() => {});
    };
    load();
    const iv = setInterval(load, 60_000);
    window.addEventListener("focus", load);
    return () => {
      cancelled = true;
      clearInterval(iv);
      window.removeEventListener("focus", load);
    };
  }, [viewOwner]);

  // ---- Web Push availability + whether this browser is subscribed ----
  useEffect(() => {
    if (!canWrite) return;
    let cancelled = false;
    (async () => {
      const d = await fetch("/api/push").then((r) => (r.ok ? r.json() : null));
      if (cancelled || !d) return;
      if (!d.enabled) return setPushState("unavailable");
      const granted = typeof Notification !== "undefined" && Notification.permission === "granted";
      if (!granted) return setPushState("off");
      const local = await hasLocalPushSubscription();
      if (!cancelled) setPushState(local ? "on" : "off");
    })().catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [canWrite]);

  async function enablePush() {
    setPushError(null);
    const r = await subscribeToPush();
    setPushState(r.ok ? "on" : "off");
    if (!r.ok) setPushError(r.reason ?? "could not enable notifications");
  }

  async function testPush() {
    setPushError(null);
    const res = await fetch("/api/push/test", { method: "POST" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) setPushError(data.error ?? "test push failed");
    else if (data.sent === 0) setPushError("no devices registered — try enabling again");
  }

  // ---- Gmail connection status (own board only) ----
  useEffect(() => {
    if (!canWrite) return;
    let cancelled = false;
    fetch("/api/gmail")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled && d) setGmail(d);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [canWrite]);

  // ⌘K / Ctrl-K opens the command palette.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setShowPalette((s) => !s);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Header popovers (bell / zzz / ···) close on Escape and on any click outside.
  useEscape(showBell, () => setShowBell(false));
  useEscape(showSnoozed, () => setShowSnoozed(false));
  useEscape(showMore, () => setShowMore(false));
  useEffect(() => {
    if (!showBell && !showSnoozed && !showMore) return;
    const onDown = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest?.("[data-pop]")) return;
      setShowBell(false);
      setShowSnoozed(false);
      setShowMore(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [showBell, showSnoozed, showMore]);

  /** Download the viewed board as a CSV. Navigating to the route rather than
   *  fetching it lets the browser handle the save dialog and the filename from
   *  Content-Disposition; the cookie goes along, so the route still authenticates. */
  function exportBoard() {
    const count = contacts.length;
    if (count === 0) {
      toast("nothing to export — this board is empty", "error");
      return;
    }
    window.location.href = `/api/export?owner=${encodeURIComponent(viewOwner)}`;
    toast(`exporting ${count} ${count === 1 ? "card" : "cards"}…`);
  }

  /**
   * Apply suggestions that were already waiting.
   *
   * Runs on load and again the moment auto-move is switched on, because turning
   * it on should clear the pile it was turned on for rather than only affecting
   * the next reply. Silent when it moves nothing — a toast saying "0" on every
   * board visit is noise.
   */
  async function sweepAutoMoves() {
    try {
      const res = await fetch("/api/auto-move", { method: "POST" });
      if (!res.ok) return;
      const { moved } = (await res.json()) as { moved: number };
      if (!moved) return;
      toast(`auto-move: ${moved} card${moved === 1 ? "" : "s"} moved forward`);
      const board = await fetch(`/api/contacts?owner=${viewOwner}`);
      if (board.ok) {
        const data = await board.json();
        if (Array.isArray(data.contacts)) setContacts(data.contacts);
      }
    } catch {
      /* best effort — never let this break the board */
    }
  }

  // On arrival, once. Not on every 15s poll: the sweep is idempotent, but
  // repeating a write every quarter-minute to do nothing is still a write.
  //
  // Deferred a frame so the board paints before any of this runs — the point is
  // to catch up quietly in the background, not to hold up the first render, and
  // it keeps the sweep's setState out of the effect's own commit.
  useEffect(() => {
    if (!canWrite || !autoMove) return;
    const t = requestAnimationFrame(() => void sweepAutoMoves());
    return () => cancelAnimationFrame(t);
    // autoMove is deliberately absent: switching it ON runs the sweep itself,
    // and re-running here would do it twice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canWrite, viewOwner]);

  async function toggleAutoMove() {
    const next = !autoMove;
    setAutoMove(next);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autoMove: next }),
      });
      if (!res.ok) throw new Error("failed");
      if (next) {
        toast("auto-move on — applying suggestions already on the board…");
        await sweepAutoMoves();
      } else {
        toast("auto-move off — suggestions wait for you again");
      }
    } catch {
      setAutoMove(!next);
      toast("couldn't save — auto-move unchanged", "error");
    }
  }

  async function enableGmail() {
    setGmailBusy(true);
    try {
      const res = await fetch("/api/gmail", { method: "POST" });
      if (res.ok) {
        const data = await res.json();
        setGmail((g) => ({ connected: true, email: g?.email ?? null, watching: !!data.watching }));
      }
    } finally {
      setGmailBusy(false);
    }
  }

  const openContact = contacts.find((c) => c.id === openId) ?? null;
  const sheetContact = contacts.find((c) => c.id === sheetId) ?? null;

  // What the board actually shows, filtered once. The columns and the mobile
  // tab counts both read these, so a count can never disagree with the column
  // it labels. Aside columns ignore the health filter: "dormant" means nothing
  // for a seed inbox.
  const pipelineVisible = contacts.filter(
    (c) =>
      !isNonPipeline(c.tags) &&
      !isSnoozed(c, now) &&
      (!tagFilter || (c.tags ?? []).includes(tagFilter)) &&
      (!healthFilter || relationshipHealth(c, now) === healthFilter),
  );
  const asideVisible = (key: AsideColumnKey) =>
    contacts.filter(
      (c) =>
        asideColumnFor(c.tags) === key &&
        !isSnoozed(c, now) &&
        (!tagFilter || (c.tags ?? []).includes(tagFilter)),
    );

  // Tests first, Personals last — the same order the row renders in.
  const tabItems: TabItem[] = [
    { key: "tests", num: ASIDE_COLUMNS[0].num, label: ASIDE_COLUMNS[0].label, count: asideVisible("tests").length },
    ...STAGES.map((s) => ({
      key: s,
      num: STAGE_META[s].num,
      label: STAGE_META[s].label,
      count: pipelineVisible.filter((c) => c.stage === s).length,
    })),
    {
      key: "personals",
      num: ASIDE_COLUMNS[1].num,
      label: ASIDE_COLUMNS[1].label,
      count: asideVisible("personals").length,
    },
  ];

  // ---- Phone board: column registry, tabs, long-press ----

  // Live element handles for the columns, so the tab strip can scroll one into
  // view and watch which one the swipe landed on. A Map rather than state: it
  // changes during commit and nothing renders from it.
  const columnEls = useRef<Map<string, HTMLElement>>(new Map());
  const registerColumn = useCallback((key: string, el: HTMLElement | null) => {
    if (el) columnEls.current.set(key, el);
    else columnEls.current.delete(key);
  }, []);
  const getColumn = useCallback((key: string) => columnEls.current.get(key) ?? null, []);

  /** Long-press → action sheet. One hook for the whole board; the card being
   *  pressed is recorded on pointerdown, since hooks can't live inside a map. */
  const pressIdRef = useRef<string | null>(null);
  const hold = usePressHold(() => {
    const id = pressIdRef.current;
    if (!id) return;
    // The touch equivalent of right-click, and the same reasoning: a long press
    // that produces nothing is indistinguishable from a bug.
    if (!canWrite) {
      setBlocked("edit");
      return;
    }
    setSheetId(id);
  });
  const holdProps = (id: string) => ({
    ...hold.holdProps,
    onPointerDown: (e: React.PointerEvent) => {
      pressIdRef.current = id;
      hold.holdProps.onPointerDown(e);
    },
  });

  /**
   * One of the non-pipeline columns, rendered inside the funnel row but set
   * apart from it — Tests on the far left, Personals on the far right, each
   * separated by a gap and a hairline.
   *
   * Always rendered, even at zero, so the funnel keeps a fixed position on the
   * board; a column that appears and disappears shifts everything sideways.
   * Deliberately quieter than a stage column — no drop target, no timeline rail
   * — because these cards are records of sends, not work to be picked up.
   */
  function renderAside(key: AsideColumnKey, side: "left" | "right") {
    const col = ASIDE_COLUMNS.find((c) => c.key === key)!;
    const items = asideVisible(key);
    return (
      <section
        key={col.key}
        data-col={col.key}
        ref={(el) => registerColumn(col.key, el)}
        className={`${styles.column} ${styles.asideColumn} ${
          side === "left" ? styles.asideLeft : styles.asideRight
        }`}
      >
        <div className={styles.columnHead}>
          <span className={styles.columnNum}>{col.num}</span>
          <span className={styles.columnLabel}>{col.label}</span>
          <span className={styles.columnCount}>{items.length}</span>
        </div>
        <p className={styles.asideBlurb}>{col.blurb}</p>
        <div className={styles.asideBody}>
          {items.map((c) => (
            <article
              key={c.id}
              className={`${styles.card} ${styles.asideCard}`}
              {...holdProps(c.id)}
              onClick={(e) => {
                if (hold.shouldSuppressClick()) return;
                openCard(c.id, e.currentTarget.getBoundingClientRect());
              }}
              // Edit is how a mis-tagged card gets back into the funnel, so the
              // menu matters more here than on a pipeline card, not less.
              onContextMenu={(e) => {
                e.preventDefault();
                if (!canWrite) {
                  setBlocked("edit");
                  return;
                }
                setCtxMenu({ x: e.clientX, y: e.clientY, id: c.id });
              }}
            >
              <div className={styles.cardTop}>
                <span className="tag tag--email">mail</span>
                <span className={styles.cardMeta} style={{ marginBottom: 0 }}>
                  {relativeTime(c.last_activity_at, now)}
                </span>
                {/* The reason this column exists: a seed test is run to find out
                    exactly this, so it belongs on the tile. */}
                {c.placement && (
                  <span
                    className={styles.placeChip}
                    style={{ color: placementMeta(c.placement)?.color }}
                    title={`Landed in ${c.placement}`}
                  >
                    {c.placement}
                  </span>
                )}
              </div>
              <div className={styles.cardName}>{c.name}</div>
              <div className={styles.cardMeta}>{c.email ?? c.company ?? ""}</div>
            </article>
          ))}
        </div>
      </section>
    );
  }

  return (
    <div className={styles.shell}>
      <header className={styles.header}>
        <div className={styles.brand}>
          {/* The logo is the whole wordmark now, so there is no text half to
              set beside it — a "lid" span here would read ">sl:dlid". */}
          <div className={styles.wordmarkWrap}>
            <img src="/logo.png" alt="slid" className={styles.wordmark} />
          </div>
          <span className="eyebrow">
            {canWrite ? (session.orgLabel ?? "your board") : `${viewOwnerName}'s board`}
          </span>
        </div>

        <div className={styles.viewToggle}>
          <button
            className={view === "board" ? styles.viewActive : styles.viewBtn}
            onClick={() => setView("board")}
          >
            board
          </button>
          <button
            className={view === "today" ? styles.viewActive : styles.viewBtn}
            onClick={() => setView("today")}
          >
            today{todayCount(today) > 0 ? ` · ${todayCount(today)}` : ""}
          </button>
          <button
            className={view === "tasks" ? styles.viewActive : styles.viewBtn}
            onClick={() => setView("tasks")}
          >
            tasks{ownerTasks.filter((t) => !t.done).length > 0 ? ` · ${ownerTasks.filter((t) => !t.done).length}` : ""}
          </button>
          <button
            className={view === "stats" ? styles.viewActive : styles.viewBtn}
            onClick={() => setView("stats")}
          >
            stats
          </button>
          <button
            className={view === "ai" ? styles.viewActive : styles.viewBtn}
            onClick={() => setView("ai")}
            title="What braincell did"
          >
            braincell
          </button>
        </div>

        <div className={styles.spacer} />

        <div className={styles.headerControls}>
          {/* An observer can't be told apart from a colleague viewing a peer's
              board by "read-only" alone, and they need a way back to the picker
              — the ··· menu's board switcher is a signed-in person's control. */}
          {observing ? (
            <a href="/observer/members" className={styles.observerPill} title="Choose another board">
              observing · {observing}
            </a>
          ) : (
            !canWrite && <span className={styles.readonlyPill}>read-only</span>
          )}

          {/* Only actionable gmail states live in the header; the healthy
              "gmail live ✓" status moved into the ··· menu. */}
          {canWrite &&
            gmail &&
            !gmail.connected && (
              <form action={onReconnect}>
                <button className="btn" type="submit">
                  connect gmail
                </button>
              </form>
            )}
          {canWrite && gmail?.connected && !gmail.watching && (
            <button className="btn" disabled={gmailBusy} onClick={enableGmail}>
              {gmailBusy ? "enabling…" : isMobile ? "enable replies" : "enable gmail replies"}
            </button>
          )}

          {/* Shown whenever there's more than one board to look at — the founder
              sees everyone, an org with read-across sees its own people. */}
          {/* Hidden on a phone, where 130px of header truncated every name to
              "You · found⌄" and pushed ··· off the edge. The same list lives in
              the ··· menu at full width — see below. */}
          {team.length > 1 && (
            <select
              className={`${styles.select} ${styles.hideOnMobile}`}
              value={viewOwner}
              onChange={(e) => router.push(`/?owner=${e.target.value}`)}
              aria-label="Whose board to view"
            >
              {team.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id === session.userId ? "You" : m.name ?? m.email}
                  {titleFor(m.email, m.role) ? ` · ${titleFor(m.email, m.role)}` : ""}
                </option>
              ))}
            </select>
          )}

          {canWrite && snoozed.length > 0 && (
            <div className={styles.bellWrap} data-pop>
              <button className={styles.bell} onClick={() => setShowSnoozed((s) => !s)}>
                zzz {snoozed.length}
              </button>
              {showSnoozed && (
                <div className={styles.bellMenu}>
                  {snoozed.map((c) => (
                    <div key={c.id} className={styles.snoozeItem}>
                      <button
                        className={styles.snoozeItemMain}
                        onClick={() => {
                          openCard(c.id);
                          setShowSnoozed(false);
                        }}
                      >
                        <div className={styles.cardName}>{c.name}</div>
                        <div className={styles.cardMeta}>
                          wakes {new Date(c.snooze_until!).toLocaleDateString()}
                        </div>
                      </button>
                      <button className="btn" onClick={() => unsnooze(c.id)}>
                        wake
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className={styles.bellWrap} data-pop>
            <button
              className={styles.bell}
              onClick={() => setShowBell((s) => !s)}
              aria-label="Notifications"
            >
              bell
              {notif.total > 0 && (
                <span className={`${styles.bellDot} ${bellRising ? styles.bellDotPop : ""}`}>
                  {notif.total}
                </span>
              )}
            </button>
            {showBell && (
              <div className={styles.bellMenu}>
                {notif.total === 0 && (
                  <div className={styles.bellEmpty}>Nothing needs {ownerFirst ?? "you"}.</div>
                )}
                <NotifGroup label="replies" items={notif.replies} onOpen={openCard} />
                <NotifGroup label="meetings soon" items={notif.meetings} onOpen={openCard} />
                <NotifGroup label="overdue promises" items={notif.promises} onOpen={openCard} />
                <NotifGroup label="follow-ups due" items={notif.followUps} onOpen={openCard} />
                <NotifGroup label="gone quiet" items={notif.quiet} onOpen={openCard} />
                {canWrite && pushState !== "unavailable" && (
                  <div className={styles.bellFoot}>
                    {pushState === "on" ? (
                      <>
                        <span className={styles.cardMeta} style={{ marginBottom: 0 }}>
                          browser notifications on ✓
                        </span>
                        <button className="btn" onClick={testPush} style={{ marginTop: 6 }}>
                          send test notification
                        </button>
                      </>
                    ) : (
                      <button className="btn" onClick={enablePush}>
                        enable browser notifications
                      </button>
                    )}
                    {pushError && (
                      <span className={styles.cardMeta} style={{ marginTop: 6, color: "var(--accent)" }}>
                        {pushError}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Both move into the ··· menu on a phone — see below. The header only
              has room for what you reach for constantly. */}
          <button
            className={`btn ${styles.hideOnMobile}`}
            onClick={() => setShowAgenda(true)}
            title="Meetings calendar"
          >
            calendar
          </button>

          <button
            className={`btn ${styles.hideOnMobile}`}
            onClick={() => setShowPalette(true)}
            title="Search (⌘K)"
          >
            search ⌘K
          </button>

          {/* Shown to a read-only session as well: hiding it answers "can I add
              someone here?" with silence, where a click can answer it properly. */}
          <button
            className="btn btn--primary"
            onClick={() => (canWrite ? setShowAdd(true) : setBlocked("add"))}
            aria-label="Add outreach"
            title="Add outreach"
          >
            {isMobile ? "+" : "+ outreach"}
          </button>

          {/* Everything you don't need daily lives here. */}
          <div className={styles.bellWrap} data-pop>
            <button
              className={styles.bell}
              onClick={() => setShowMore((s) => !s)}
              aria-label="More"
              title="More"
            >
              ···
            </button>
            {showMore && (
              <div className={styles.bellMenu}>
                {canWrite && gmail?.connected && gmail.watching && (
                  <div className={styles.menuStatus}>
                    gmail live ✓{gmail.email ? ` · ${gmail.email}` : ""}
                  </div>
                )}
                {/* On a phone these two are hidden from the header; they live
                    here instead rather than being lost. The menu only ever
                    opens on a tap, long after `isMobile` has resolved. */}
                {isMobile && (
                  <>
                    <button
                      className={styles.menuItem}
                      onClick={() => {
                        setShowPalette(true);
                        setShowMore(false);
                      }}
                    >
                      search
                    </button>
                    <button
                      className={styles.menuItem}
                      onClick={() => {
                        setShowAgenda(true);
                        setShowMore(false);
                      }}
                    >
                      calendar
                    </button>
                    {/* Full-width rows rather than a squeezed <select>: these
                        are people's names, and half a name is no name. */}
                    {team.length > 1 && (
                      <>
                        <div className={styles.bellGroup}>whose board</div>
                        {team.map((m) => (
                          <button
                            key={m.id}
                            className={m.id === viewOwner ? styles.menuItemOn : styles.menuItem}
                            onClick={() => {
                              setShowMore(false);
                              router.push(`/?owner=${m.id}`);
                            }}
                          >
                            {m.id === session.userId ? "You" : m.name ?? m.email}
                            {titleFor(m.email, m.role) ? ` · ${titleFor(m.email, m.role)}` : ""}
                            {m.id === viewOwner ? " ✓" : ""}
                          </button>
                        ))}
                        <div className={styles.bellGroup}>more</div>
                      </>
                    )}
                  </>
                )}
                {canWrite && (
                  <button
                    className={styles.menuItem}
                    onClick={() => {
                      setShowImport(true);
                      setShowMore(false);
                    }}
                  >
                    import csv
                  </button>
                )}
                {/* Not gated on canWrite: if you can read the board you can take
                    a copy of it, and RLS decides what the file contains. */}
                <button
                  className={styles.menuItem}
                  onClick={() => {
                    exportBoard();
                    setShowMore(false);
                  }}
                >
                  export to excel
                </button>
                {canWrite && (
                  <button
                    className={styles.menuItem}
                    // Stays open on click: this is a switch, and the state you
                    // just set is the thing worth seeing.
                    onClick={() => void toggleAutoMove()}
                    title="Apply the AI's suggested stage without asking"
                  >
                    auto-move{" "}
                    <span style={{ color: autoMove ? "var(--accent)" : "var(--fg-faint)" }}>
                      {autoMove ? "on" : "off"}
                    </span>
                  </button>
                )}
                {canWrite && (
                  <button
                    className={styles.menuItem}
                    onClick={() => {
                      setShowVoice(true);
                      setShowMore(false);
                    }}
                    title="Teach the AI how you write"
                  >
                    your voice
                  </button>
                )}
                {canWrite && (
                  <button
                    className={styles.menuItem}
                    onClick={() => {
                      setShowCapture(true);
                      setShowMore(false);
                    }}
                  >
                    linkedin capture
                  </button>
                )}
                <form action={onSignOut}>
                  <button type="submit" className={styles.menuItem}>
                    logout
                  </button>
                </form>
              </div>
            )}
          </div>
        </div>
      </header>

      {view === "board" && contacts.length === 0 ? (
        <div className={styles.emptyBoard}>
          <span className="eyebrow">
            {ownerFirst ? `${ownerFirst}'s board is empty` : "your board is empty"}
          </span>
          <span>
            {ownerFirst
              ? `Nothing here yet — ${ownerFirst} hasn't added a lead.`
              : "Add your first lead and slid starts keeping the story for you."}
          </span>
          {canWrite && (
            <div className={styles.emptyActions}>
              <button className="btn btn--primary" onClick={() => setShowAdd(true)}>
                + outreach
              </button>
              <button className="btn" onClick={() => setShowImport(true)}>
                import csv
              </button>
            </div>
          )}
        </div>
      ) : view === "board" ? (
      <>
        <div className={styles.filterRow}>
          <button
            className={!healthFilter ? styles.tagPillActive : styles.tagPill}
            onClick={() => setHealthFilter(null)}
          >
            all
          </button>
          {HEALTH_ORDER.map((h) => (
            <button
              key={h}
              className={healthFilter === h ? styles.tagPillActive : styles.tagPill}
              onClick={() => setHealthFilter((cur) => (cur === h ? null : h))}
            >
              <span className={styles.healthDot} style={{ background: HEALTH_META[h].color }} />
              {h}
            </button>
          ))}
          {allTags.length > 0 && <span className={styles.filterDiv} />}
          {allTags.map((t) => (
            <button
              key={t}
              className={tagFilter === t ? styles.tagPillActive : styles.tagPill}
              onClick={() => setTagFilter((cur) => (cur === t ? null : t))}
            >
              #{t}
            </button>
          ))}
        </div>
        {/* Hidden above the breakpoint by CSS rather than by `isMobile`: the
            hook resolves after hydration, and a strip that pops in on first
            paint would shove the board down under the user's thumb. */}
        <StageTabs items={tabItems} getColumn={getColumn} />
        <div className={styles.board} ref={boardRef}>
          {renderAside("tests", "left")}
          {STAGES.map((stage) => {
            const meta = STAGE_META[stage];
            // Seeds, warmup and internal mail are excluded upstream in
            // `pipelineVisible` — each card appears exactly once, and the
            // funnel stays a funnel.
            const items = pipelineVisible.filter((c) => c.stage === stage);
          return (
            <section
              key={stage}
              data-col={stage}
              ref={(el) => registerColumn(stage, el)}
              className={`${styles.column} ${overStage === stage ? styles.columnOver : ""} ${
                highlightStage === stage ? styles.columnHighlight : ""
              }`}
              onDragOver={(e) => {
                if (!canWrite || !draggingId) return;
                e.preventDefault();
                setOverStage(stage);
              }}
              onDragLeave={() => setOverStage((s) => (s === stage ? null : s))}
              onDrop={(e) => {
                e.preventDefault();
                if (draggingId) moveStage(draggingId, stage);
                setDraggingId(null);
                setOverStage(null);
              }}
            >
              <div className={styles.columnHead}>
                <span className={styles.columnNum}>{meta.num}</span>
                <span className={styles.columnLabel}>{meta.label}</span>
                <span className={styles.columnCount}>{items.length}</span>
              </div>
              <div className={styles.columnBody}>
                {items.map((c) => (
                  <article
                    key={c.id}
                    data-card-id={c.id}
                    // Draggable even when read-only, so the attempt is caught
                    // and explained rather than doing nothing at all.
                    draggable
                    onDragStart={(e) => {
                      if (!canWrite) {
                        e.preventDefault();
                        setBlocked("move");
                        return;
                      }
                      setDraggingId(c.id);
                    }}
                    onDragEnd={() => {
                      setDraggingId(null);
                      setOverStage(null);
                    }}
                    {...holdProps(c.id)}
                    onClick={(e) => {
                      // A long-press already opened the sheet; the click it
                      // trails must not also open the card behind it.
                      if (hold.shouldSuppressClick()) return;
                      openCard(c.id, e.currentTarget.getBoundingClientRect());
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      if (!canWrite) {
                        setBlocked("edit");
                        return;
                      }
                      setCtxMenu({ x: e.clientX, y: e.clientY, id: c.id });
                    }}
                    className={[
                      styles.card,
                      canWrite ? styles.cardDrag : "",
                      draggingId === c.id ? styles.cardDragging : "",
                      choreoHideId === c.id ? styles.cardChoreoHidden : "",
                      arrived.has(c.id) ? styles.cardArrived : "",
                    ].join(" ")}
                  >
                    <div className={styles.cardTop}>
                      <span className={c.channel === "email" ? "tag tag--email" : "tag tag--linkedin"}>
                        {c.channel === "email" ? "mail" : "in"}
                      </span>
                      {(() => {
                        const h = relationshipHealth(c, now);
                        return (
                          <span
                            className={styles.healthDot}
                            style={{ background: HEALTH_META[h].color }}
                            title={`${HEALTH_META[h].label} relationship`}
                          />
                        );
                      })()}
                      {/* A send that reached the spam folder is, for every
                          practical purpose, a send that didn't happen — so it
                          shows on the tile rather than only inside the card. */}
                      {c.placement && c.placement !== "inbox" && (
                        <span
                          className={styles.placeChip}
                          style={{ color: placementMeta(c.placement)?.color }}
                          title={`Our mail to them landed in ${c.placement}`}
                        >
                          {c.placement}
                        </span>
                      )}
                      {/* The same figure Today and the aside columns show, from
                          the same helper, so the board agrees with itself. */}
                      <span className={styles.cardAge}>{relativeTime(c.last_activity_at, now)}</span>
                      {c.unread ? (
                        <span className={styles.unreadDot} title="Unread reply" />
                      ) : isDueForFollowup(c, now) ? (
                        <span className={styles.stale}>due</span>
                      ) : null}
                    </div>
                    <div className={styles.cardName}>{c.name}</div>
                    <div className={styles.cardMeta}>
                      {[c.role_title, c.company].filter(Boolean).join(" · ")}
                    </div>
                    <div className={styles.digest}>
                      <span className={styles.tick} style={{ background: meta.tick }} />
                      <span>{digestOf(c)}</span>
                    </div>
                    {(c.tags?.length ?? 0) > 0 && (
                      <div className={styles.cardTags}>
                        {c.tags.map((t) => (
                          <span key={t} className={styles.cardTag}>
                            #{t}
                          </span>
                        ))}
                      </div>
                    )}
                    <CardTimeline stage={c.stage} />
                  </article>
                ))}
              </div>
            </section>
          );
          })}
          {renderAside("personals", "right")}
        </div>
      </>
      ) : view === "today" ? (
        <TodayView
          buckets={today}
          canWrite={canWrite}
          ownerFirst={ownerFirst}
          now={now}
          onOpen={openCard}
          onSnooze={snooze}
        />
      ) : view === "tasks" ? (
        <TasksView owner={viewOwner} canWrite={canWrite} now={now} onOpen={openCard} />
      ) : view === "ai" ? (
        <AiLogView owner={viewOwner} now={now} onOpen={openCard} />
      ) : (
        <AnalyticsView owner={viewOwner} />
      )}

      {openContact && (
        <CardExpand
          contact={openContact}
          canWrite={canWrite}
          now={now}
          originRect={openRect}
          boardRef={boardRef}
          boardVisible={view === "board"}
          onClose={() => {
            setOpenId(null);
            setOpenRect(null);
          }}
          onEditDetails={(c) => setEditContact(c)}
          onAdvance={() => advance(openContact.id)}
          onEvent={upsertContact}
          onAcceptStage={(stage) => moveStage(openContact.id, stage)}
          onChoreoStart={(id, stage) => {
            choreoSkipFlipRef.current = id;
            setChoreoHideId(id);
            setHighlightStage(stage);
            window.setTimeout(() => setHighlightStage(null), 700);
          }}
          onChoreoEnd={(id) => {
            choreoSkipFlipRef.current = null;
            setChoreoHideId(null);
            if (!reduceMotion) {
              requestAnimationFrame(() => {
                const tile = boardRef.current?.querySelector<HTMLElement>(`[data-card-id="${id}"]`);
                tile?.animate(
                  [
                    { transform: "scale(1.05)", boxShadow: "0 0 0 1px var(--accent)" },
                    { transform: "scale(1)", boxShadow: "0 0 0 0px transparent" },
                  ],
                  { duration: 360, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
                );
              });
            }
          }}
          onSnooze={snooze}
          onUnsnooze={unsnooze}
          onScheduleMeeting={scheduleMeeting}
          onSetTags={setContactTags}
          onSetPlacement={setPlacement}
          ownerFirst={ownerFirst}
          autoMove={autoMove}
          patch={patch}
        />
      )}

      {showAdd && (
        <AddModal
          onClose={() => setShowAdd(false)}
          onCreated={(c) => {
            upsertContact(c);
            setShowAdd(false);
          }}
        />
      )}

      {editContact && (
        <EditModal
          contact={editContact}
          onClose={() => setEditContact(null)}
          onUpdated={(updated) => {
            upsertContact(updated);
            setEditContact(null);
          }}
        />
      )}

      {showAgenda && (
        <CalendarAgenda
          contacts={contacts}
          now={now}
          ownerFirst={ownerFirst}
          onClose={() => setShowAgenda(false)}
          onOpen={openCard}
        />
      )}

      {showVoice && <VoiceModal onClose={() => setShowVoice(false)} />}

      {showCapture && <CaptureModal onClose={() => setShowCapture(false)} />}

      {showImport && (
        <ImportModal
          onClose={() => setShowImport(false)}
          onImported={() => {
            fetch(`/api/contacts?owner=${viewOwner}`)
              .then((r) => r.json())
              .then((d) => d.contacts && setContacts(d.contacts))
              .catch(() => {});
          }}
        />
      )}

      {showPalette && (
        <Palette
          owner={viewOwner}
          onClose={() => setShowPalette(false)}
          onOpen={openCard}
          commands={[
            { label: "board", run: () => setView("board") },
            { label: "today", run: () => setView("today") },
            { label: "braincell", run: () => setView("ai") },
            { label: "tasks", run: () => setView("tasks") },
            { label: "stats", run: () => setView("stats") },
            { label: "export to excel", run: exportBoard },
            ...(canWrite
              ? [
                  { label: "new outreach", run: () => setShowAdd(true) },
                  { label: "import csv", run: () => setShowImport(true) },
                  { label: "your voice", run: () => setShowVoice(true) },
                ]
              : []),
          ]}
        />
      )}

      {ctxMenu && (
        <CardContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          onEdit={() => {
            const c = contacts.find((x) => x.id === ctxMenu.id);
            setCtxMenu(null);
            if (c) setEditContact(c);
          }}
          onDelete={() => { setCtxMenu(null); deleteCard(ctxMenu.id); }}
          onClose={() => setCtxMenu(null)}
        />
      )}

      {blocked && (
        <ReadOnlyNotice
          attempt={blocked}
          observing={observing}
          ownerName={viewOwnerName}
          onClose={() => setBlocked(null)}
        />
      )}

      {sheetContact && (
        <ActionSheet
          contact={sheetContact}
          stageLabels={STAGE_META}
          snoozePresets={snoozePresets()}
          onMove={(stage) => moveStage(sheetContact.id, stage)}
          onEdit={() => setEditContact(sheetContact)}
          onSnooze={(until) => snooze(sheetContact.id, until)}
          onUnsnooze={() => unsnooze(sheetContact.id)}
          onDelete={() => deleteCard(sheetContact.id)}
          onClose={() => setSheetId(null)}
        />
      )}

      <Toasts />
    </div>
  );
}

/* ---------------- Notification bell groups ---------------- */

function NotifGroup({
  label,
  items,
  onOpen,
}: {
  label: string;
  items: NotificationItem[];
  onOpen: (id: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <>
      <div className={styles.bellGroup}>
        {label} · {items.length}
      </div>
      {items.map((n, i) => (
        <button
          key={`${n.kind}-${n.contactId}-${i}`}
          className={styles.bellItem}
          onClick={() => onOpen(n.contactId)}
        >
          <div className={styles.cardName}>{n.title}</div>
          <div className={styles.cardMeta}>{n.detail}</div>
        </button>
      ))}
    </>
  );
}

/* ---------------- LinkedIn capture settings ---------------- */

function CaptureModal({ onClose }: { onClose: () => void }) {
  useEscape(true, onClose);
  const [token, setToken] = useState<string | null>(null);
  const [endpoint] = useState(() =>
    typeof window === "undefined" ? "" : `${window.location.origin}/api/linkedin`,
  );
  const [copied, setCopied] = useState("");

  useEffect(() => {
    fetch("/api/linkedin/token")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setToken(d.token))
      .catch(() => {});
  }, []);

  async function rotate() {
    const res = await fetch("/api/linkedin/token", { method: "POST" });
    if (res.ok) setToken((await res.json()).token);
  }

  function copy(value: string, which: string) {
    navigator.clipboard?.writeText(value);
    setCopied(which);
    setTimeout(() => setCopied(""), 1200);
  }

  return (
    <div className={styles.modal} onClick={onClose}>
      <div className={styles.modalCard} onClick={(e) => e.stopPropagation()}>
        <p className="eyebrow" style={{ marginBottom: 12 }}>
          linkedin capture
        </p>
        <p style={{ color: "var(--fg-dim)", fontSize: 12, marginTop: 0, marginBottom: 16 }}>
          Passive logging only — the extension journals messages you send/receive in
          your own LinkedIn session. It never sends, scrapes, or automates anything.
          You can also log any touch by hand from a card.
        </p>

        <div className={styles.field}>
          <label className={styles.label}>Ingest endpoint</label>
          <div className={styles.actionRow}>
            <input className="input" readOnly value={endpoint} />
            <button className="btn" onClick={() => copy(endpoint, "url")}>
              {copied === "url" ? "✓" : "copy"}
            </button>
          </div>
        </div>

        <div className={styles.field}>
          <label className={styles.label}>Ingest token (bearer)</label>
          <div className={styles.actionRow}>
            <input className="input" readOnly value={token ?? "…"} />
            <button className="btn" onClick={() => token && copy(token, "tok")}>
              {copied === "tok" ? "✓" : "copy"}
            </button>
            <button className="btn" onClick={rotate}>
              rotate
            </button>
          </div>
        </div>

        <p style={{ color: "var(--fg-faint)", fontSize: 11, marginTop: 8 }}>
          Load the unpacked extension in <code>/extension</code>, then paste this
          endpoint + token into its options. Rotating invalidates the old token.
        </p>
        <div className={styles.actionRow} style={{ marginTop: 12, justifyContent: "flex-end" }}>
          <button className="btn btn--primary" onClick={onClose}>
            done
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------- Expanded card ---------------- */

// The card the user clicked grows into a large centered card holding everything
// (digest, AI panel, journal, actions) — instead of a side drawer. When opened
// from a board tile we FLIP-expand from that tile's rect; otherwise a plain pop.
function CardExpand({
  contact,
  canWrite,
  now,
  originRect,
  boardRef,
  boardVisible,
  onClose,
  onEditDetails,
  onAdvance,
  onEvent,
  onAcceptStage,
  onChoreoStart,
  onChoreoEnd,
  onSnooze,
  onUnsnooze,
  onScheduleMeeting,
  onSetTags,
  onSetPlacement,
  ownerFirst,
  autoMove,
  patch,
}: {
  contact: Contact;
  canWrite: boolean;
  now: number;
  originRect: DOMRect | null;
  boardRef: RefObject<HTMLDivElement | null>;
  boardVisible: boolean;
  onClose: () => void;
  onEditDetails?: (c: Contact) => void;
  onAdvance: () => void;
  onEvent: (c: Contact) => void;
  onAcceptStage: (stage: Stage) => void;
  onChoreoStart: (id: string, stage: Stage) => void;
  onChoreoEnd: (id: string) => void;
  onSnooze: (id: string, until: Date) => void;
  onUnsnooze: (id: string) => void;
  onScheduleMeeting: (id: string, at: Date | null) => void;
  onSetTags: (id: string, tags: string[]) => void;
  onSetPlacement: (id: string, p: Placement | null) => void;
  /** First name of the board's owner when observing, else null for "you". */
  ownerFirst: string | null;
  autoMove: boolean;
  patch: (body: Record<string, unknown>) => Promise<{ contact?: Contact; event?: JournalEvent }>;
}) {
  const [events, setEvents] = useState<JournalEvent[]>([]);
  const [draft, setDraft] = useState("");
  const [showPicker, setShowPicker] = useState(false);
  const [tagInput, setTagInput] = useState("");
  const [showTemplates, setShowTemplates] = useState(false);
  const [busy, setBusy] = useState(false);
  const [meetingBusy, setMeetingBusy] = useState(false);
  const [accepting, setAccepting] = useState<Stage | null>(null);
  const [choreoBusy, setChoreoBusy] = useState(false);
  // Esc closes the card — unless a nested layer (picker, templates, lightbox)
  // is open; those registered later, so the stack closes them first.
  useEscape(!choreoBusy, onClose);
  const snoozedUntil = isSnoozed(contact, now) ? contact.snooze_until : null;
  const cmd = parseCommand(draft, now);
  const draftWarning = !cmd && draft.trim().length > 20 ? checkTemplated(draft) : null;
  // Emailable cards get the second block: a real composer. LinkedIn-only cards
  // keep the copy-paste draft in the AI panel.
  const showCompose = !!contact.email;
  // The journal is newest-first, so the first `sent` touch is the latest one —
  // that's what tells you, on reopening, that you've already emailed them.
  const lastSentEvent = events.find((e) => e.kind === "sent");
  const lastSent = lastSentEvent ? { at: lastSentEvent.occurred_at, body: lastSentEvent.body } : null;
  // Do we owe them a reply, or are we the ones waiting? Mirrors `needsFollowUp`
  // in lib/ai.ts exactly, so the button label can't disagree with what the model
  // actually writes.
  const lastMeaningful = events.find((e) => e.kind === "sent" || e.kind === "reply");
  const followUpMode = lastMeaningful?.kind === "sent" || !events.some((e) => e.kind === "reply");

  function refreshJournal() {
    fetch(`/api/journal?contactId=${contact.id}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setEvents(d.events ?? []))
      .catch(() => {});
  }

  // Grow the card out of the tile that was clicked (FLIP): start scaled+shifted
  // to the tile's rect, animate to its natural centered size. Plain fade/scale
  // when there's no origin tile or motion is reduced.
  const cardRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const reduceMotion = usePrefersReducedMotion();
  const isMobile = useIsMobile();
  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el || reduceMotion) return;
    // On a phone the card fills the screen, so growing it from a tile is a
    // distorted stretch rather than a grow. It rises from the bottom instead,
    // matching the action sheet.
    if (isMobile) {
      el.animate([{ transform: "translateY(100%)" }, { transform: "none" }], {
        duration: 220,
        easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
      });
      return;
    }
    const target = el.getBoundingClientRect();
    const from = originRect
      ? {
          transform: `translate(${originRect.left - target.left}px, ${originRect.top - target.top}px) scale(${Math.max(
            0.05,
            originRect.width / target.width,
          )}, ${Math.max(0.05, originRect.height / target.height)})`,
          opacity: 0.35,
        }
      : { transform: "scale(0.96)", opacity: 0 };
    el.animate([from, { transform: "none", opacity: 1 }], {
      duration: originRect ? 260 : 150,
      easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
    });
  }, [originRect, reduceMotion, isMobile]);

  /** Accept stage → suggestion pulse → board update → reverse-FLIP → toast → done. */
  async function handleAcceptStage(stage: Stage) {
    if (choreoBusy) return;
    setChoreoBusy(true);
    setAccepting(stage);

    const label = STAGE_META[stage].label.toLowerCase();

    if (reduceMotion) {
      onChoreoStart(contact.id, stage);
      onAcceptStage(stage);
      onChoreoEnd(contact.id);
      toast(`moved to ${label} ✓`);
      onClose();
      setChoreoBusy(false);
      return;
    }

    // 1. Suggestion acknowledges the choice.
    await wait(200);

    // 2. Optimistic board move; hide the tile so it won't double-render.
    onChoreoStart(contact.id, stage);
    onAcceptStage(stage);
    await waitLayout();

    const el = cardRef.current;
    const overlay = overlayRef.current;
    if (!el) {
      onChoreoEnd(contact.id);
      toast(`moved to ${label} ✓`);
      onClose();
      setChoreoBusy(false);
      return;
    }

    // 3. Fly the expanded card back to its tile in the new column.
    const tile =
      boardVisible && boardRef.current
        ? boardRef.current.querySelector<HTMLElement>(`[data-card-id="${contact.id}"]`)
        : null;
    const targetRect = tile?.getBoundingClientRect() ?? originRect;
    const current = el.getBoundingClientRect();

    const anims: Promise<unknown>[] = [];

    if (isMobile) {
      // Mirror of the open: it falls back the way it rose, since shrinking a
      // full-screen sheet into a tile off-screen reads as a glitch.
      anims.push(
        el
          .animate([{ transform: "none" }, { transform: "translateY(100%)" }], {
            duration: 240,
            easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
            fill: "forwards",
          })
          .finished,
      );
    } else if (targetRect) {
      const dx = targetRect.left + targetRect.width / 2 - (current.left + current.width / 2);
      const dy = targetRect.top + targetRect.height / 2 - (current.top + current.height / 2);
      const sx = targetRect.width / current.width;
      const sy = targetRect.height / current.height;
      anims.push(
        el
          .animate(
            [
              { transform: "none", opacity: 1 },
              { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`, opacity: 0.25 },
            ],
            { duration: 300, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)", fill: "forwards" },
          )
          .finished,
      );
    } else {
      anims.push(
        el
          .animate(
            [{ transform: "none", opacity: 1 }, { transform: "scale(0.94)", opacity: 0 }],
            { duration: 220, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)", fill: "forwards" },
          )
          .finished,
      );
    }

    if (overlay) {
      anims.push(
        overlay
          .animate([{ opacity: 1 }, { opacity: 0 }], { duration: 280, easing: "ease-out", fill: "forwards" })
          .finished,
      );
    }

    await Promise.all(anims);

    // 4. Reveal tile, confirm, close.
    onChoreoEnd(contact.id);
    toast(`moved to ${label} ✓`);
    onClose();
    setChoreoBusy(false);
  }

  useEffect(() => {
    let active = true;
    fetch(`/api/journal?contactId=${contact.id}`)
      .then((r) => r.json())
      .then((d) => {
        if (active) setEvents(d.events ?? []);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [contact.id]);

  async function log(kind: "sent" | "meeting" | "note" | "call") {
    if (!draft.trim() || busy) return;
    setBusy(true);
    try {
      const { event } = await patch({ action: "log", contactId: contact.id, kind, body: draft.trim() });
      if (event) setEvents((e) => [event, ...e]);
      setDraft("");
    } finally {
      setBusy(false);
    }
  }

  /** Run a `/note` `/meeting` `/call` `/promise` fast-command from the log box. */
  async function runCommand() {
    if (!cmd || busy) return;
    setBusy(true);
    try {
      if (cmd.kind === "promise") {
        const res = await fetch("/api/tasks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            contactId: contact.id,
            body: cmd.body,
            dueAt: cmd.dueAt ? cmd.dueAt.toISOString() : null,
          }),
        });
        if (res.ok) setDraft("");
      } else {
        const { event } = await patch({ action: "log", contactId: contact.id, kind: cmd.kind, body: cmd.body });
        if (event) setEvents((e) => [event, ...e]);
        setDraft("");
      }
    } finally {
      setBusy(false);
    }
  }

  // Manual inbound logging (the only way to record a LinkedIn reply — no API).
  // Moves the card to Replied, same as an auto-logged email reply.
  async function logTheirReply() {
    if (!draft.trim() || busy) return;
    setBusy(true);
    try {
      const { contact: updated } = await patch({ action: "reply", contactId: contact.id, body: draft.trim() });
      if (updated) onEvent(updated);
      setEvents((e) => [
        {
          id: crypto.randomUUID(),
          contact_id: contact.id,
          owner_id: contact.owner_id,
          kind: "reply",
          body: draft.trim(),
          occurred_at: new Date().toISOString(),
        },
        ...e,
      ]);
      setDraft("");
    } finally {
      setBusy(false);
    }
  }

  /**
   * Set or move the meeting. When the card is emailable we go through
   * /api/calendar so the real Google event moves with it (and the join link
   * stays valid); otherwise there's no event to sync and the local-only PATCH
   * is all a LinkedIn card needs.
   */
  async function setMeeting(at: Date) {
    if (!contact.email) return onScheduleMeeting(contact.id, at);
    setMeetingBusy(true);
    try {
      const res = await fetch("/api/calendar", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contactId: contact.id,
          title: `Call with ${contact.name}`,
          startISO: at.toISOString(),
          attendeeEmail: contact.email,
          description: `slid — thread with ${contact.name}`,
        }),
      });
      if (!res.ok) {
        // Calendar is unreachable / not consented — still record the time locally
        // so the card and Today aren't left wrong.
        onScheduleMeeting(contact.id, at);
        toast("meeting set — couldn't reach google calendar", "error");
        return;
      }
      const { contact: updated } = await res.json();
      if (updated) onEvent(updated);
      toast(contact.next_meeting_at ? "meeting moved ✓" : "meeting added to calendar ✓");
    } catch {
      onScheduleMeeting(contact.id, at);
      toast("meeting set — couldn't reach google calendar", "error");
    } finally {
      setMeetingBusy(false);
    }
  }

  /** Clear the meeting, deleting the Calendar event when there is one. */
  async function clearMeeting() {
    if (!contact.email) return onScheduleMeeting(contact.id, null);
    setMeetingBusy(true);
    try {
      const res = await fetch(`/api/calendar?contactId=${contact.id}`, { method: "DELETE" });
      if (!res.ok) {
        onScheduleMeeting(contact.id, null);
        toast("meeting cleared — the calendar event may remain", "error");
        return;
      }
      const { contact: updated, eventDeleted } = await res.json();
      if (updated) onEvent(updated);
      toast(eventDeleted ? "meeting cleared ✓" : "meeting cleared — the calendar event may remain", eventDeleted ? "info" : "error");
    } catch {
      onScheduleMeeting(contact.id, null);
      toast("meeting cleared — the calendar event may remain", "error");
    } finally {
      setMeetingBusy(false);
    }
  }

  const meta = STAGE_META[contact.stage];

  return (
    <>
      <div
        className={styles.overlay}
        ref={overlayRef}
        onClick={choreoBusy ? undefined : onClose}
      />
      <div className={styles.cardExpandWrap} onClick={choreoBusy ? undefined : onClose}>
        <div
          className={`${styles.cardExpand} ${showCompose ? styles.cardExpandWide : ""} ${
            choreoBusy ? styles.cardExpandChoreo : ""
          }`}
          ref={cardRef}
          onClick={(e) => e.stopPropagation()}
        >
        <div className={styles.drawerHead}>
          <button className={styles.drawerClose} onClick={onClose} aria-label="Close" disabled={choreoBusy}>
            ✕
          </button>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <div>
              <div className={styles.cardName} style={{ fontSize: 18 }}>
                {contact.name}
              </div>
              <div className={styles.cardMeta}>
                {[contact.role_title, contact.company].filter(Boolean).join(" · ")}
              </div>
            </div>
            {canWrite && (
              <button
                className="btn"
                onClick={() => onEditDetails && onEditDetails(contact)}
                style={{ fontSize: 11, padding: "4px 8px" }}
              >
                ✎ edit details
              </button>
            )}
          </div>
        </div>

        <div className={styles.cardCols}>
        <div className={styles.drawerBody}>
          <p className={styles.colLabel}>context</p>

          <div className={styles.digestMeta}>
            <p className="eyebrow" style={{ marginBottom: 0, display: "flex", alignItems: "center", gap: 6 }}>
              <span>digest · {meta.label.toLowerCase()}</span>
              <span
                className={styles.healthDot}
                style={{ background: HEALTH_META[relationshipHealth(contact, now)].color }}
              />
              <span>{HEALTH_META[relationshipHealth(contact, now)].label}</span>
            </p>
          </div>
          <div className={styles.digestBlock}>{digestOf(contact)}</div>

          <div className={styles.tagEditor}>
            {(contact.tags ?? []).map((t) => (
              <span key={t} className={styles.cardTag}>
                #{t}
                {canWrite && (
                  <button
                    className={styles.tagX}
                    onClick={() => onSetTags(contact.id, (contact.tags ?? []).filter((x) => x !== t))}
                  >
                    ×
                  </button>
                )}
              </span>
            ))}
            {canWrite && (
              <input
                className={styles.tagInput}
                placeholder="+ tag"
                value={tagInput}
                onChange={(e) => setTagInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && tagInput.trim()) {
                    onSetTags(contact.id, [...(contact.tags ?? []), tagInput.trim()]);
                    setTagInput("");
                  }
                }}
              />
            )}
          </div>

          <AIPanel
            contact={contact}
            canWrite={canWrite}
            ownerFirst={ownerFirst}
            autoMove={autoMove}
            now={now}
            hideDrafts={showCompose}
            acceptingStage={accepting}
            onAcceptStage={handleAcceptStage}
            onContactUpdate={onEvent}
          />

          <div className={styles.journalSection}>
            <p className="eyebrow" style={{ marginBottom: 6 }}>
              journal
            </p>
            <div className={styles.timeline}>
              {events.length === 0 && <div className={styles.bellEmpty}>No events yet.</div>}
              {events.map((e) => (
                <div key={e.id} className={styles.event}>
                  <div>
                    <div className={styles.eventKind}>{e.kind}</div>
                    <div className={styles.eventTime}>
                      {new Date(e.occurred_at).toLocaleString()}
                    </div>
                  </div>
                  <div className={styles.eventBody}>{e.body}</div>
                </div>
              ))}
            </div>

            {canWrite && (
              <div className={styles.journalContinue}>
                <p className="eyebrow" style={{ marginBottom: 0 }}>
                  continue
                </p>
                <textarea
                  className="input"
                  rows={2}
                  placeholder="Log a message, meeting, or note… — or type /note, /meeting, /call, /promise"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                />
                {draftWarning?.tooTemplated && (
                  <span className={styles.chipAccent} title={draftWarning.reasons.join("; ")}>
                    too templated — {draftWarning.reasons[0]}
                  </span>
                )}
                {draft.trim().startsWith("/") && !cmd && (
                  <span className={styles.cardMeta} style={{ marginBottom: 0 }}>
                    commands: {COMMAND_HELP}
                  </span>
                )}

                {cmd ? (
                  <div className={styles.actionRow}>
                    <span className={styles.chipAccent}>
                      /{cmd.kind}
                      {cmd.dueAt ? ` · due ${cmd.dueAt.toLocaleDateString()}` : ""}
                    </span>
                    <span className={styles.cardMeta} style={{ marginBottom: 0, flex: 1, minWidth: 0 }}>
                      {cmd.body}
                    </span>
                    <button className="btn btn--primary" disabled={busy} onClick={runCommand}>
                      {cmd.kind === "promise" ? "add promise" : `log ${cmd.kind}`}
                    </button>
                  </div>
                ) : (
                  <div className={styles.actionRow}>
                    <button className="btn" disabled={busy} onClick={() => setShowTemplates(true)}>
                      templates
                    </button>
                    <button className="btn" disabled={busy} onClick={() => log("sent")}>
                      {contact.channel === "linkedin" ? "log LinkedIn msg" : "log message"}
                    </button>
                    <button className="btn" disabled={busy} onClick={logTheirReply}>
                      log their reply
                    </button>
                    <button className="btn" disabled={busy} onClick={() => log("meeting")}>
                      log meeting
                    </button>
                    <button className="btn" disabled={busy} onClick={() => log("note")}>
                      add note
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {showCompose && (
          <div className={styles.cardCompose}>
            <EmailComposer
              contact={contact}
              canWrite={canWrite}
              ownerFirst={ownerFirst}
              now={now}
              lastSent={lastSent}
              followUpMode={followUpMode}
              onSent={(c) => {
                onEvent(c);
                refreshJournal();
              }}
            />
          </div>
        )}
        </div>

        {canWrite && (
          <div className={styles.actions}>
            {contact.stage !== "won" && (
              <div className={styles.actionRow}>
                <button
                  className="btn btn--primary"
                  onClick={() => {
                    onAdvance();
                    onClose();
                  }}
                >
                  advance stage →
                </button>
              </div>
            )}

            {/* Where our mail to them landed. Only offered for email cards —
                there is no spam folder on LinkedIn. Clicking the current value
                clears it: a wrong click must not become a permanent claim. */}
            {contact.channel === "email" && (
              <div className={styles.followupRow}>
                <span className={styles.followupLabel}>landed in</span>
                {PLACEMENTS.map((p) => (
                  <button
                    key={p.key}
                    className={contact.placement === p.key ? styles.placeBtnOn : styles.placeBtn}
                    style={contact.placement === p.key ? { borderColor: p.color, color: p.color } : undefined}
                    onClick={() => onSetPlacement(contact.id, contact.placement === p.key ? null : p.key)}
                  >
                    {p.label}
                  </button>
                ))}
                <span className={styles.cardMeta} style={{ marginBottom: 0 }}>
                  {contact.placement
                    ? contact.placement_source === "auto"
                      ? "read from gmail"
                      : "set by you"
                    : "not known"}
                </span>
              </div>
            )}

            <div className={styles.followupRow}>
              <span className={styles.followupLabel}>snooze</span>
              {snoozedUntil ? (
                <>
                  <span className={styles.cardMeta}>
                    until {new Date(snoozedUntil).toLocaleDateString()}
                  </span>
                  <button className="btn" onClick={() => onUnsnooze(contact.id)}>
                    wake now
                  </button>
                </>
              ) : (
                snoozePresets().map((p) => (
                  <button key={p.label} className="btn" onClick={() => onSnooze(contact.id, p.until)}>
                    {p.label}
                  </button>
                ))
              )}
            </div>

            <div className={styles.followupRow}>
              <span className={styles.followupLabel}>meeting</span>
              <button className="btn" disabled={meetingBusy} onClick={() => setShowPicker(true)}>
                {contact.next_meeting_at ? "reschedule" : "set a time"}
              </button>
              {contact.next_meeting_at && (
                <button className="btn" disabled={meetingBusy} onClick={clearMeeting}>
                  {meetingBusy ? "…" : "clear"}
                </button>
              )}
            </div>
          </div>
        )}
        </div>
      </div>
      {showPicker && (
        <CalendarPicker
          initial={contact.next_meeting_at ? new Date(contact.next_meeting_at) : null}
          title={`meeting with ${contact.name}`}
          onCancel={() => setShowPicker(false)}
          onConfirm={(d) => {
            setShowPicker(false);
            setMeeting(d);
          }}
        />
      )}
      {showTemplates && (
        <TemplatesModal
          onClose={() => setShowTemplates(false)}
          onInsert={(b) => setDraft(b)}
          initialBody={draft}
        />
      )}
    </>
  );
}

/* ---------------- Add modal ---------------- */

function AddModal({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (c: Contact) => void;
}) {
  useEscape(true, onClose);
  const [name, setName] = useState("");
  const [company, setCompany] = useState("");
  const [roleTitle, setRoleTitle] = useState("");
  const [channel, setChannel] = useState<"email" | "linkedin">("email");
  const [email, setEmail] = useState("");
  const [linkedinUrl, setLinkedinUrl] = useState("");
  const [hook, setHook] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/contacts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          company: company.trim() || null,
          role_title: roleTitle.trim() || null,
          channel,
          email: email.trim() || null,
          linkedin_url: linkedinUrl.trim() || null,
          hook: hook.trim() || null,
        }),
      });
      if (!res.ok) throw new Error("failed");
      const { contact } = await res.json();
      onCreated(contact);
    } catch {
      setError("Could not add. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.modal} onClick={onClose}>
      <div className={styles.modalCard} onClick={(e) => e.stopPropagation()}>
        <p className="eyebrow" style={{ marginBottom: 14 }}>
          new outreach
        </p>
        <div className={styles.field}>
          <label className={styles.label}>Name</label>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </div>
        <div className={styles.field}>
          <label className={styles.label}>Company</label>
          <input className="input" value={company} onChange={(e) => setCompany(e.target.value)} />
        </div>
        <div className={styles.field}>
          <label className={styles.label}>Role</label>
          <input className="input" value={roleTitle} onChange={(e) => setRoleTitle(e.target.value)} />
        </div>
        <div className={styles.field}>
          <label className={styles.label}>Channel</label>
          <div className={styles.segmented}>
            <button
              className={`${styles.seg} ${channel === "email" ? styles.segActive : ""}`}
              onClick={() => setChannel("email")}
            >
              [mail]
            </button>
            <button
              className={`${styles.seg} ${channel === "linkedin" ? styles.segActive : ""}`}
              onClick={() => setChannel("linkedin")}
            >
              [in]
            </button>
          </div>
        </div>
        {channel === "email" && (
          <div className={styles.field}>
            <label className={styles.label}>Email — used to match their reply</label>
            <input
              className="input"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@company.com"
            />
          </div>
        )}
        {channel === "linkedin" && (
          <div className={styles.field}>
            <label className={styles.label}>LinkedIn URL — used by capture to match</label>
            <input
              className="input"
              value={linkedinUrl}
              onChange={(e) => setLinkedinUrl(e.target.value)}
              placeholder="https://www.linkedin.com/in/…"
            />
          </div>
        )}
        <div className={styles.field}>
          <label className={styles.label}>Hook — why you&apos;re reaching out</label>
          <input className="input" value={hook} onChange={(e) => setHook(e.target.value)} />
        </div>
        {error && <p style={{ color: "var(--accent)", fontSize: 12 }}>{error}</p>}
        <div className={styles.actionRow} style={{ marginTop: 8, justifyContent: "flex-end" }}>
          <button className="btn" onClick={onClose}>
            cancel
          </button>
          <button className="btn btn--primary" disabled={busy || !name.trim()} onClick={submit}>
            add card
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------- Edit modal ---------------- */

function EditModal({
  contact,
  onClose,
  onUpdated,
}: {
  contact: Contact;
  onClose: () => void;
  onUpdated: (c: Contact) => void;
}) {
  useEscape(true, onClose);
  const [name, setName] = useState(contact.name);
  const [company, setCompany] = useState(contact.company ?? "");
  const [roleTitle, setRoleTitle] = useState(contact.role_title ?? "");
  const [channel, setChannel] = useState<"email" | "linkedin">(contact.channel);
  const [email, setEmail] = useState(contact.email ?? "");
  const [linkedinUrl, setLinkedinUrl] = useState(contact.linkedin_url ?? "");
  const [hook, setHook] = useState(contact.digest ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/contacts", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "update",
          contactId: contact.id,
          name: name.trim(),
          company: company.trim() || null,
          role_title: roleTitle.trim() || null,
          channel,
          email: email.trim() || null,
          linkedin_url: linkedinUrl.trim() || null,
          digest: hook.trim() || null,
        }),
      });
      if (!res.ok) throw new Error("failed");
      const { contact: updated } = await res.json();
      if (updated) {
        onUpdated(updated);
        toast("card details updated ✓");
        onClose();
      }
    } catch {
      setError("Could not update details. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.modal} onClick={onClose}>
      <div className={styles.modalCard} onClick={(e) => e.stopPropagation()}>
        <p className="eyebrow" style={{ marginBottom: 14 }}>
          {/* Braced so this reads as the terminal-style label it is, matching
              "// new outreach" — bare `//` in JSX children is a lint error. */}
          {"// edit details"}
        </p>
        <div className={styles.field}>
          <label className={styles.label}>Name</label>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </div>
        <div className={styles.field}>
          <label className={styles.label}>Company</label>
          <input className="input" value={company} onChange={(e) => setCompany(e.target.value)} />
        </div>
        <div className={styles.field}>
          <label className={styles.label}>Role</label>
          <input className="input" value={roleTitle} onChange={(e) => setRoleTitle(e.target.value)} />
        </div>
        <div className={styles.field}>
          <label className={styles.label}>Channel</label>
          <div className={styles.segmented}>
            <button
              className={`${styles.seg} ${channel === "email" ? styles.segActive : ""}`}
              onClick={() => setChannel("email")}
            >
              [mail]
            </button>
            <button
              className={`${styles.seg} ${channel === "linkedin" ? styles.segActive : ""}`}
              onClick={() => setChannel("linkedin")}
            >
              [in]
            </button>
          </div>
        </div>
        {channel === "email" && (
          <div className={styles.field}>
            <label className={styles.label}>Email — used to match their reply</label>
            <input
              className="input"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@company.com"
            />
          </div>
        )}
        {channel === "linkedin" && (
          <div className={styles.field}>
            <label className={styles.label}>LinkedIn URL — used by capture to match</label>
            <input
              className="input"
              value={linkedinUrl}
              onChange={(e) => setLinkedinUrl(e.target.value)}
              placeholder="https://www.linkedin.com/in/…"
            />
          </div>
        )}
        <div className={styles.field}>
          <label className={styles.label}>Hook — why you&apos;re reaching out</label>
          <input className="input" value={hook} onChange={(e) => setHook(e.target.value)} />
        </div>
        {error && <p style={{ color: "var(--accent)", fontSize: 12 }}>{error}</p>}
        <div className={styles.actionRow} style={{ marginTop: 8, justifyContent: "flex-end" }}>
          <button className="btn" onClick={onClose}>
            cancel
          </button>
          <button className="btn btn--primary" disabled={busy || !name.trim()} onClick={submit}>
            save changes
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------- Today view ---------------- */

function TodayView({
  buckets,
  canWrite,
  ownerFirst,
  now,
  onOpen,
  onSnooze,
}: {
  buckets: TodayBuckets;
  canWrite: boolean;
  /** First name of the board's owner when observing, else null for "you". */
  ownerFirst: string | null;
  now: number;
  onOpen: (id: string) => void;
  onSnooze: (id: string, until: Date) => void;
}) {
  const empty = todayCount(buckets) === 0;
  const dateStr = new Date(now).toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
  return (
    <div className={styles.today}>
      <div className={styles.todayHead}>
        <span className={styles.todayDate}>{dateStr}</span>
        <div className={styles.summaryChips}>
          <span className={`${styles.summaryChip} ${buckets.replies.length ? styles.summaryChipAccent : ""}`}>
            <b>{buckets.replies.length}</b> to handle
          </span>
          {buckets.quickAck.length > 0 && (
            <span className={styles.summaryChip}>
              <b>{buckets.quickAck.length}</b> quick ack
            </span>
          )}
          <span className={styles.summaryChip}>
            <b>{buckets.meetings.length}</b> meetings
          </span>
          <span className={styles.summaryChip}>
            <b>{buckets.due.length}</b> due
          </span>
          {buckets.quiet.length > 0 && (
            <span className={styles.summaryChip}>
              <b>{buckets.quiet.length}</b> quiet
            </span>
          )}
        </div>
      </div>
      {empty && (
        <div className={styles.todayEmpty}>
          nothing needs {ownerFirst ?? "you"} right now — the queue is clear.
        </div>
      )}
      <TodaySection title="replies to handle" tint="var(--accent)" items={buckets.replies} now={now} onOpen={onOpen} />
      <TodaySection
        title="quick acknowledgements"
        tint="var(--stage-replied)"
        items={buckets.quickAck}
        now={now}
        onOpen={onOpen}
      />
      <TodaySection
        title="meetings today"
        tint="var(--linkedin)"
        items={buckets.meetings}
        now={now}
        onOpen={onOpen}
        meta={(c) =>
          c.next_meeting_at
            ? `${new Date(c.next_meeting_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · ${countdownTo(c.next_meeting_at, now)}`
            : ""
        }
      />
      <TodaySection
        title="follow-ups due"
        tint="var(--stage-contacted)"
        items={buckets.due}
        now={now}
        onOpen={onOpen}
        onSnooze={canWrite ? onSnooze : undefined}
      />
      <TodaySection
        title="quiet leads"
        tint="var(--health-dormant)"
        items={buckets.quiet}
        now={now}
        onOpen={onOpen}
        onSnooze={canWrite ? onSnooze : undefined}
        meta={(c) => `${Math.floor((now - new Date(c.last_activity_at).getTime()) / 86_400_000)}d quiet`}
      />
    </div>
  );
}

function TodaySection({
  title,
  tint,
  items,
  now,
  onOpen,
  onSnooze,
  meta,
}: {
  title: string;
  tint: string;
  items: Contact[];
  now: number;
  onOpen: (id: string) => void;
  onSnooze?: (id: string, until: Date) => void;
  meta?: (c: Contact) => string;
}) {
  // Before the early return: hooks cannot run conditionally.
  const { leaving, leave } = useLeaving();
  if (items.length === 0) return null;
  return (
    <section className={styles.todaySection}>
      <div className={styles.todaySectionHead}>
        <span className={styles.tick} style={{ background: tint, minHeight: 12 }} />
        <span className="eyebrow">{title}</span>
        <span className={styles.columnCount}>{items.length}</span>
      </div>
      {items.map((c, i) => (
        <div
          key={c.id}
          className={`${styles.todayRow} ${styles.rowIn} ${
            leaving.has(c.id) ? styles.todayRowLeaving : ""
          }`}
          // Staggered so the queue assembles rather than blinking in, capped at
          // four so a long list never keeps you waiting for the last row.
          style={{ animationDelay: `${Math.min(i, 4) * 45}ms` }}
        >
          <button className={styles.todayRowMain} onClick={() => onOpen(c.id)}>
            <span className={c.channel === "email" ? "tag tag--email" : "tag tag--linkedin"}>
              {c.channel === "email" ? "mail" : "in"}
            </span>
            <span className={styles.cardName}>{c.name}</span>
            {c.triage && c.triage !== "needs_reply" && (
              <span className={styles.chip}>{c.triage.replace("_", " ")}</span>
            )}
            {c.has_draft && <span className={styles.chipAccent}>✎ draft</span>}
            <span className={styles.cardMeta}>{meta ? meta(c) : digestOf(c)}</span>
          </button>
          <div className={styles.todayRowRight}>
            <span className={styles.rowAge}>{relativeTime(c.last_activity_at, now)}</span>
            {onSnooze && (
              // Collapses out before the row is really removed: working a queue
              // down should be visible, not a silent disappearance.
              <button
                className="btn"
                onClick={() => leave(c.id, () => onSnooze(c.id, new Date(now + 3 * 86_400_000)))}
              >
                snooze 3d
              </button>
            )}
          </div>
        </div>
      ))}
    </section>
  );
}

/* ---- Read-only notice ---- */

/**
 * Why nothing happened.
 *
 * An observer session is enforced in the database — it owns no rows, so no write
 * policy can match it — and the UI hides the controls that would fail. The
 * result was that dragging a card, right-clicking one or reaching for "+
 * outreach" did precisely nothing, which reads as a broken app rather than as a
 * boundary. This says which boundary, in the words of what was just attempted.
 */
function ReadOnlyNotice({
  attempt,
  observing,
  ownerName,
  onClose,
}: {
  attempt: "move" | "edit" | "add";
  /** The org label when this is a PIN observer; null for a colleague looking at
   *  someone else's board, who is read-only for a different reason. */
  observing: string | null;
  ownerName: string;
  onClose: () => void;
}) {
  useEscape(true, onClose);
  const verb =
    attempt === "move" ? "Cards can't be moved here" : attempt === "add" ? "Nothing can be added here" : "Nothing can be changed here";

  return (
    <div className={styles.modal} onClick={onClose} role="presentation">
      <div
        className={styles.modalCard}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="ro-title"
        onClick={(e) => e.stopPropagation()}
      >
        <p className="eyebrow" style={{ marginBottom: 8 }}>
          {observing ? `observer mode · ${observing}` : "read-only"}
        </p>
        <h2 id="ro-title" style={{ fontSize: 18, margin: "0 0 8px", letterSpacing: "-0.02em" }}>
          {verb}
        </h2>
        <p style={{ color: "var(--fg-dim)", fontSize: 13, margin: "0 0 18px", lineHeight: 1.5 }}>
          {observing ? (
            <>
              You&rsquo;re in observer mode, which is read-only. You can open any board in{" "}
              {observing} and read everything on it — cards, journals, tasks and stats — but
              nothing here can be moved, edited or added. Sign in with your own account to make
              changes.
            </>
          ) : (
            <>
              You&rsquo;re looking at {ownerName}&rsquo;s board. Their pipeline is theirs to
              change — switch back to your own board to move, edit or add anything.
            </>
          )}
        </p>
        <button className="btn btn--primary" onClick={onClose} style={{ width: "100%" }} autoFocus>
          Got it
        </button>
      </div>
    </div>
  );
}

/* ---- Right-click context menu for board cards ---- */

function CardContextMenu({
  x,
  y,
  onEdit,
  onDelete,
  onClose,
}: {
  x: number;
  y: number;
  onEdit: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (x + rect.width > window.innerWidth - 8) el.style.left = `${window.innerWidth - rect.width - 8}px`;
    if (y + rect.height > window.innerHeight - 8) el.style.top = `${window.innerHeight - rect.height - 8}px`;
  }, [x, y]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    const onScroll = () => onClose();
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [onClose]);

  return (
    <div ref={ref} className={styles.ctxMenu} style={{ left: x, top: y }} role="menu">
      <button className={styles.ctxItem} role="menuitem" onClick={onEdit}>
        ✎ Edit Card
      </button>
      <button className={`${styles.ctxItem} ${styles.ctxItemDanger}`} role="menuitem" onClick={onDelete}>
        ✕ Delete Card
      </button>
    </div>
  );
}
