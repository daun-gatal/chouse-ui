/**
 * Chobi's Now tab (ADR 0025 §6): what needs a look, built from data — no model
 * call. Every read goes through the existing API routes in-process as the
 * viewer, so the briefing shows exactly what the viewer could open themselves:
 * the same connection access, table access and feature permissions.
 *
 * Fleet conditions are the exception that needs care: the fleet poller reads
 * every table with the connection's own account, so a snapshot knows more than
 * the viewer may. A condition is listed only when the viewer could open the
 * page it links to, and a table only when their data access rules show it there.
 */

import { environmentOf } from "../ai/actions/tiers";
import type { ActionApi } from "../ai/actions/types";
import { PERMISSIONS } from "../../rbac/schema/base";
import { partsConditions, replicationCondition, type PartsCondition } from "./fleetConditions";

export type BriefingSeverity = "bad" | "warn" | "info";

export interface BriefingItem {
  /** Stable across briefings, so the UI can tell a new item from one it already showed. */
  key: string;
  kind: "incident" | "schedule" | "connection" | "approval" | "watch" | "fleet";
  severity: BriefingSeverity;
  title: string;
  detail: string | null;
  /** When it started or last changed (ms). */
  at: number | null;
  connectionId: string | null;
  /** What to open: an incident, a scheduled job, an action, or the monitoring view that owns a fleet condition. */
  ref: { type: "incident"; source: string; id: string } | { type: "job"; id: string } | { type: "action"; id: string } | { type: "promise"; id: string } | { type: "monitoring"; view: "parts_pressure" | "cluster" } | null;
}

/**
 * Which of these tables the viewer may see on this connection, by the rule the
 * monitoring pages apply. The briefing names a table only if this returns it.
 */
export type VisibleTables = (connectionId: string, database: string, tables: string[]) => Promise<string[]>;

/** Without a rule to ask, no table is named. */
const noTables: VisibleTables = async () => [];

export interface ConnectionBriefing {
  id: string;
  name: string;
  production: boolean;
  /** unreachable: the fleet poller could not read it; attention: it has items; ok: nothing to report. */
  status: "ok" | "attention" | "unreachable";
  items: BriefingItem[];
}

export interface Briefing {
  generatedAt: number;
  /** Approvals waiting for this viewer, and anything else not tied to one connection. */
  general: BriefingItem[];
  connections: ConnectionBriefing[];
  ai: { changedToday: number; undoable: number };
  /** Sections the viewer cannot see, or that failed to load, so the UI can say so instead of "all clear". */
  unavailable: string[];
}

export interface BriefingViewer {
  id: string;
  permissions: readonly string[];
  superAdmin: boolean;
}

interface ConnectionRow { id: string; name: string; metadata?: Record<string, unknown> | null }
interface IncidentRow { source: string; id: string; connectionId: string; title: string; status: string; severity: string; openedAt: number; lastEventAt: number; subject: string | null; rootCause: { summary: string } | null }
interface JobRow { id: string; name: string; kind: string; connectionId: string; enabled: boolean; lastRun: { status: string; error?: string | null; startedAt?: number | null; finishedAt?: number | null } | null }
/** `capturedAt` is in unix seconds, as the fleet poller stores it. */
interface SnapshotRow { connectionId: string; capturedAt: number; metrics: Record<string, { data?: Record<string, unknown>[]; error: string | null } | undefined> }
interface Snapshots { connections: SnapshotRow[]; workerEnabled: boolean }
interface PromiseRow { id: string; name: string; connectionId: string; databaseName: string | null; tableName: string | null; ownerId: string | null; status: string; expiresAt?: number | null }
interface ActionRow { id: string; title: string; description: string; status: string; tier: string | null; source: string; origin: string; connectionId: string | null; createdAt: number; decidedAt: number | null; undoAvailable: boolean; canDecide: boolean; expiresAt: number }

const DAY_MS = 24 * 60 * 60 * 1000;
/** A fleet snapshot older than this says nothing about the connection now. */
const STALE_SNAPSHOT_MS = 10 * 60 * 1000;
/** Items per connection; the UI links to the full page for more. */
const MAX_ITEMS = 6;
/** Tables listed per connection for parts pressure, so one busy cluster does not push everything else out. */
const MAX_PARTS_ITEMS = 3;

const SEVERITY_RANK: Record<BriefingSeverity, number> = { bad: 0, warn: 1, info: 2 };

function can(viewer: BriefingViewer, ...permissions: string[]): boolean {
  return viewer.superAdmin || permissions.some((p) => viewer.permissions.includes(p));
}

function incidentSeverity(severity: string): BriefingSeverity {
  const s = severity.toLowerCase();
  if (s === "critical" || s === "high" || s === "error" || s === "unhealthy") return "bad";
  if (s === "info" || s === "low") return "info";
  return "warn";
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

async function settle<T>(work: Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    return { ok: true, value: await work };
  } catch {
    return { ok: false };
  }
}

function minutes(value: number): string {
  if (value < 1) return "under a minute";
  if (value < 60) return `${Math.round(value)} min`;
  return `${(value / 60).toFixed(1)} h`;
}

function lag(seconds: number): string {
  return seconds < 60 ? `${Math.round(seconds)} s` : minutes(seconds / 60);
}

function partsTitle(name: string, condition: PartsCondition): string {
  if (condition.state === "rejecting") return `${name} is past its parts limit`;
  if (condition.state === "delaying") return `Inserts into ${name} are being delayed`;
  return `${name} reaches its parts limit in about ${minutes(condition.etaMinutes ?? 0)}`;
}

function partsDetail(condition: PartsCondition): string {
  const count = `${condition.maxParts} of ${condition.threshold} parts in its largest partition`;
  if (condition.state === "rejecting") return `${count}; ClickHouse rejects inserts.`;
  if (condition.state === "delaying") return `${count}, past the delay threshold of ${condition.delayThreshold}.`;
  return `${count}, gaining ${condition.netPartsPerMin.toFixed(1)} a minute.`;
}

/** The at-risk tables the viewer may see, worst first; throws when the rule cannot be read, so the caller lists none. */
async function visibleParts(conditions: PartsCondition[], connectionId: string, visibleTables: VisibleTables): Promise<PartsCondition[]> {
  const byDatabase = new Map<string, string[]>();
  for (const condition of conditions) byDatabase.set(condition.database, [...(byDatabase.get(condition.database) ?? []), condition.table]);
  const allowed = new Set<string>();
  for (const [database, tables] of byDatabase) {
    for (const table of await visibleTables(connectionId, database, tables)) allowed.add(JSON.stringify([database, table]));
  }
  return conditions.filter((condition) => allowed.has(JSON.stringify([condition.database, condition.table])));
}

function byPriority(a: BriefingItem, b: BriefingItem): number {
  return SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || (b.at ?? 0) - (a.at ?? 0);
}

export async function buildBriefing(api: ActionApi, viewer: BriefingViewer, now: number = Date.now(), visibleTables: VisibleTables = noTables): Promise<Briefing> {
  const seeIncidents = can(viewer, PERMISSIONS.OBSERVE_VIEW, PERMISSIONS.DATA_HEALTH_VIEW);
  const seeSchedules = can(viewer, PERMISSIONS.SCHEDULED_QUERIES_VIEW);
  const seeWatches = can(viewer, PERMISSIONS.DATA_HEALTH_VIEW);
  // The permission each condition's page asks for: Metrics › Parts pressure and Monitoring › Cluster.
  const seeParts = can(viewer, PERMISSIONS.METRICS_VIEW_ADVANCED);
  const seeReplication = can(viewer, PERMISSIONS.CLUSTER_VIEW);
  const [connections, incidents, jobs, snapshots, inbox, activity, promises] = await Promise.all([
    settle(api.get<ConnectionRow[]>("/api/rbac/connections/my")),
    seeIncidents ? settle(api.get<{ incidents: IncidentRow[] }>("/api/observe/incidents")) : Promise.resolve(null),
    seeSchedules ? settle(api.get<{ jobs: JobRow[] }>("/api/scheduled-queries")) : Promise.resolve(null),
    settle(api.get<Snapshots>("/api/fleet/snapshots")),
    settle(api.get<{ actions: ActionRow[] }>("/api/ai-actions/inbox")),
    settle(api.get<{ actions: ActionRow[] }>("/api/ai-actions/activity", { limit: "200" })),
    seeWatches ? settle(api.get<{ promises: PromiseRow[] }>("/api/data-health")) : Promise.resolve(null),
  ]);

  const unavailable: string[] = [];
  if (!connections.ok) unavailable.push("connections");
  if (incidents === null) unavailable.push("incidents (needs observe:view or data_health:view)");
  else if (!incidents.ok) unavailable.push("incidents");
  if (jobs === null) unavailable.push("scheduled queries (needs scheduled_queries:view)");
  else if (!jobs.ok) unavailable.push("scheduled queries");
  if (!snapshots.ok) unavailable.push("fleet health");
  // Without the poller the snapshots are whatever was last written, which says nothing about now.
  else if (!snapshots.value.workerEnabled) unavailable.push("fleet health (the fleet poller is off)");
  if (!seeParts) unavailable.push("parts pressure (needs metrics:view:advanced)");
  if (!seeReplication) unavailable.push("replication (needs cluster:view)");

  const perConnection = new Map<string, BriefingItem[]>();
  const add = (connectionId: string, item: BriefingItem): void => {
    const list = perConnection.get(connectionId) ?? [];
    list.push(item);
    perConnection.set(connectionId, list);
  };

  for (const incident of incidents?.ok ? incidents.value.incidents : []) {
    add(incident.connectionId, {
      key: `incident:${incident.source}:${incident.id}`,
      kind: "incident",
      severity: incidentSeverity(incident.severity),
      title: incident.title,
      detail: incident.rootCause?.summary ?? incident.subject,
      at: incident.lastEventAt || incident.openedAt,
      connectionId: incident.connectionId,
      ref: { type: "incident", source: incident.source, id: incident.id },
    });
  }

  // Data Health checks run as scheduled jobs; their failures are already incidents.
  for (const job of jobs?.ok ? jobs.value.jobs : []) {
    const status = job.lastRun?.status;
    if (job.kind === "data_health_check" || !job.enabled || (status !== "failed" && status !== "error")) continue;
    add(job.connectionId, {
      key: `schedule:${job.id}:${job.lastRun?.startedAt ?? ""}`,
      kind: "schedule",
      severity: "warn",
      title: `${job.name} failed`,
      detail: job.lastRun?.error ?? null,
      at: job.lastRun?.finishedAt ?? job.lastRun?.startedAt ?? null,
      connectionId: job.connectionId,
      ref: { type: "job", id: job.id },
    });
  }

  // Your own watches: what Chobi keeps an eye on for you. A broken one is already an incident above.
  for (const promise of promises?.ok ? promises.value.promises : []) {
    if (promise.ownerId !== viewer.id || promise.expiresAt == null || promise.expiresAt <= now) continue;
    const target = promise.databaseName && promise.tableName ? `${promise.databaseName}.${promise.tableName}` : promise.name;
    add(promise.connectionId, {
      key: `watch:${promise.id}`,
      kind: "watch",
      severity: "info",
      title: `Watching ${target}`,
      detail: promise.status === "healthy" ? "Healthy so far" : promise.status === "unknown" ? "First check pending" : `Now ${promise.status}`,
      at: promise.expiresAt,
      connectionId: promise.connectionId,
      ref: { type: "promise", id: promise.id },
    });
  }

  const unreachable = new Set<string>();
  const fresh: SnapshotRow[] = [];
  for (const snapshot of snapshots.ok && snapshots.value.workerEnabled ? snapshots.value.connections : []) {
    const error = snapshot.metrics.summary?.error ?? null;
    const capturedAt = snapshot.capturedAt * 1000;
    if (!error && now - capturedAt <= STALE_SNAPSHOT_MS) {
      fresh.push(snapshot);
      continue;
    }
    if (error) unreachable.add(snapshot.connectionId);
    add(snapshot.connectionId, {
      key: `connection:${snapshot.connectionId}:${error ? "error" : "stale"}`,
      kind: "connection",
      severity: error ? "bad" : "info",
      title: error ? "Cannot reach the cluster" : "No fresh fleet data",
      detail: error ?? `Last snapshot ${Math.round((now - capturedAt) / 60_000)} minutes ago.`,
      at: capturedAt,
      connectionId: snapshot.connectionId,
      ref: null,
    });
  }

  let partsUnreadable = false;
  for (const snapshot of fresh) {
    const capturedAt = snapshot.capturedAt * 1000;
    const replication = seeReplication ? replicationCondition(snapshot.metrics.summary?.data?.[0]) : null;
    if (replication) {
      const sick = replication.sickReplicas;
      add(snapshot.connectionId, {
        key: `fleet:${snapshot.connectionId}:replication`,
        kind: "fleet",
        severity: replication.severity,
        title: sick > 0 ? `${plural(sick, "replica")} lagging or read-only` : `Replica lag ${lag(replication.lagSeconds)}`,
        detail: replication.lagSeconds > 0 ? `Worst replica is ${lag(replication.lagSeconds)} behind.` : null,
        at: capturedAt,
        connectionId: snapshot.connectionId,
        ref: { type: "monitoring", view: "cluster" },
      });
    }

    const parts = snapshot.metrics.parts_pressure;
    const atRisk = seeParts && parts && !parts.error ? partsConditions(parts.data ?? []) : [];
    if (atRisk.length === 0) continue;
    const shown = await settle(visibleParts(atRisk, snapshot.connectionId, visibleTables));
    if (!shown.ok) {
      partsUnreadable = true;
      continue;
    }
    for (const condition of shown.value.slice(0, MAX_PARTS_ITEMS)) {
      const name = `${condition.database}.${condition.table}`;
      add(snapshot.connectionId, {
        key: `fleet:${snapshot.connectionId}:parts:${name}`,
        kind: "fleet",
        severity: condition.severity,
        title: partsTitle(name, condition),
        detail: partsDetail(condition),
        at: capturedAt,
        connectionId: snapshot.connectionId,
        ref: { type: "monitoring", view: "parts_pressure" },
      });
    }
  }
  if (partsUnreadable) unavailable.push("parts pressure");

  const general: BriefingItem[] = [];
  const waiting = inbox.ok ? inbox.value.actions : [];
  const decidable = waiting.filter((a) => a.canDecide);
  if (decidable.length > 0) {
    const held = decidable.filter((a) => a.source === "held").length;
    general.push({
      key: `approvals:${decidable.map((a) => a.id).sort().join(",")}`,
      kind: "approval",
      severity: "warn",
      title: `${plural(decidable.length, "change")} waiting for your answer`,
      detail: held > 0 ? `${plural(held, "agent")} paused until you confirm.` : decidable.map((a) => a.title).slice(0, 3).join(" · "),
      at: Math.max(...decidable.map((a) => a.createdAt)),
      connectionId: null,
      ref: decidable.length === 1 ? { type: "action", id: decidable[0].id } : null,
    });
  }

  const today = (activity.ok ? activity.value.actions : []).filter((a) => (a.decidedAt ?? a.createdAt) >= now - DAY_MS && (a.status === "executed" || a.status === "approved"));

  // Only connections the viewer lists get a section: items for anything else are dropped, never shown loose.
  const connectionRows = connections.ok ? connections.value : [];
  const briefings: ConnectionBriefing[] = connectionRows.map((connection) => {
    const items = (perConnection.get(connection.id) ?? []).sort(byPriority).slice(0, MAX_ITEMS);
    return {
      id: connection.id,
      name: connection.name,
      production: environmentOf(connection.metadata) === "production",
      status: unreachable.has(connection.id) ? "unreachable" : items.length > 0 ? "attention" : "ok",
      items,
    };
  });

  return {
    generatedAt: now,
    general,
    connections: briefings,
    ai: { changedToday: today.length, undoable: today.filter((a) => a.undoAvailable).length },
    unavailable,
  };
}
