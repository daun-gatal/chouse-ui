/**
 * Fleet conditions for the briefing: what one fresh fleet snapshot says is
 * wrong with replication and parts. Pure — who may see the result is decided
 * by the caller (`briefing.ts`).
 *
 * Nothing here is a new threshold. Whether inserts are delayed or rejected
 * comes from `services/partsPressure.ts`, the module behind the parts pressure
 * view and the fleet snapshot. The replica lag bounds and the at-risk ETA are
 * the Fleet page's and the parts pressure view's, restated because the server
 * cannot import client code: change them together.
 */

import { toPartsPressureRow } from "../partsPressure";
import type { BriefingSeverity } from "./briefing";

/** Fleet status "degraded" (`src/hooks/useFleetMetrics.ts:computeFleetStatus`). */
export const REPLICA_LAG_DEGRADED_SECONDS = 30;
/** Fleet status "down" (`src/hooks/useFleetMetrics.ts:computeFleetStatus`). */
export const REPLICA_LAG_DOWN_SECONDS = 300;
/** A table this close to its limit counts as at risk (`src/components/monitoring/partsPressureView.ts:ETA_DANGER_MIN`). */
export const PARTS_ETA_AT_RISK_MINUTES = 180;

export interface ReplicationCondition {
  severity: BriefingSeverity;
  /** Replicas more than a minute behind or read-only; the snapshot does not say which. */
  sickReplicas: number;
  lagSeconds: number;
}

export interface PartsCondition {
  severity: BriefingSeverity;
  /** rejecting / delaying: what ClickHouse does to inserts now; at_risk: on course to reject within the bound. */
  state: "rejecting" | "delaying" | "at_risk";
  database: string;
  table: string;
  maxParts: number;
  /** Effective parts_to_throw_insert. */
  threshold: number;
  /** Effective parts_to_delay_insert; 0 when the snapshot does not carry it. */
  delayThreshold: number;
  netPartsPerMin: number;
  /** Projected minutes to the reject limit; null when the table is not heading there. */
  etaMinutes: number | null;
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** The fleet `summary` row: a sick replica or lag past the "down" bound is bad, lag past "degraded" is a warning. */
export function replicationCondition(summary: Record<string, unknown> | undefined): ReplicationCondition | null {
  if (!summary) return null;
  const sickReplicas = Math.round(num(summary.sick_replicas));
  const lagSeconds = num(summary.max_replica_lag_seconds);
  if (sickReplicas > 0 || lagSeconds >= REPLICA_LAG_DOWN_SECONDS) return { severity: "bad", sickReplicas, lagSeconds };
  if (lagSeconds >= REPLICA_LAG_DEGRADED_SECONDS) return { severity: "warn", sickReplicas, lagSeconds };
  return null;
}

const STATE_RANK: Record<PartsCondition["state"], number> = { rejecting: 0, delaying: 1, at_risk: 2 };

/**
 * The fleet `parts_pressure` rows worth a line: ClickHouse is rejecting or
 * delaying inserts into the table (the state the parts pressure view shows,
 * from the table's own thresholds), or the table is gaining parts and reaches
 * its reject limit inside the at-risk bound. A table whose parts are too large
 * for the thresholds to apply is never listed. Worst first.
 */
export function partsConditions(rows: readonly Record<string, unknown>[]): PartsCondition[] {
  const out: PartsCondition[] = [];
  for (const raw of rows) {
    const row = toPartsPressureRow(raw);
    if (!row.database || !row.table || row.state === "not_applicable") continue;
    const heading = row.net_parts_per_min > 0 && row.eta_minutes >= 0;
    const shared = {
      database: row.database,
      table: row.table,
      maxParts: Math.round(row.max_parts_in_partition),
      threshold: Math.round(row.parts_threshold),
      delayThreshold: Math.round(row.parts_to_delay_insert),
      netPartsPerMin: row.net_parts_per_min,
      etaMinutes: heading ? row.eta_minutes : null,
    };
    if (row.state === "rejecting") out.push({ severity: "bad", state: "rejecting", ...shared });
    else if (row.state === "delaying") out.push({ severity: "warn", state: "delaying", ...shared });
    else if (heading && row.eta_minutes < PARTS_ETA_AT_RISK_MINUTES) out.push({ severity: "warn", state: "at_risk", ...shared });
  }
  return out.sort((a, b) => {
    if (a.state !== b.state) return STATE_RANK[a.state] - STATE_RANK[b.state];
    if (a.state === "at_risk") return (a.etaMinutes ?? 0) - (b.etaMinutes ?? 0);
    return b.maxParts / b.threshold - a.maxParts / a.threshold;
  });
}
