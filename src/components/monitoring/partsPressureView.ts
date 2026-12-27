/**
 * The reading of one parts-pressure row that the panel, its detail and the
 * fleet tile share: which threshold the table is past, what to call that, and
 * the sentence that explains the limit with the table's own numbers.
 */

import { partsPressureState, type InsertSizes, type PartsPressureRow, type PartsPressureState } from "@/api/metrics";
import { formatBytes } from "@/lib/utils";

/** Tables crossing this fraction of the reject threshold are flagged amber. */
export const PARTS_WARN_RATIO = 0.7;
/** A projected eta below this (minutes) is treated as imminent (red). */
export const ETA_DANGER_MIN = 180;

export type PartsRisk = "danger" | "warn" | "ok";

export interface PartsThresholds {
  state: PartsPressureState;
  /** Active parts in the worst partition: the number ClickHouse compares. */
  worst: number;
  /** parts_to_delay_insert; 0 when inserts are never delayed or the row does not say. */
  delay: number;
  /** parts_to_throw_insert. */
  reject: number;
  /** max_avg_part_size_for_too_many_parts in bytes; 0 when off or unknown. */
  guardBytes: number;
  avgPartBytes: number;
  /** Fill of the bar, 0..1, against the reject threshold. */
  fill: number;
  /** Where the delay threshold sits on that bar, 0..1; null when there is none to mark. */
  delayMark: number | null;
}

function finite(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function partsThresholds(row: PartsPressureRow): PartsThresholds {
  const worst = finite(row.max_parts_in_partition);
  const reject = finite(row.parts_threshold);
  const delay = finite(row.parts_to_delay_insert);
  return {
    state: partsPressureState(row),
    worst,
    delay,
    reject,
    guardBytes: finite(row.max_avg_part_size_for_too_many_parts),
    avgPartBytes: finite(row.avg_part_bytes),
    fill: reject > 0 ? Math.min(1, worst / reject) : 0,
    delayMark: delay > 0 && reject > 0 && delay < reject ? delay / reject : null,
  };
}

/** How worried to be about a row: its state first, then how fast it is heading for the limit. */
export function rowRisk(row: PartsPressureRow): PartsRisk {
  const { state, fill } = partsThresholds(row);
  // The limit is not applied to this table, so neither its fill nor its ETA is a risk.
  if (state === "not_applicable") return "ok";
  const diverging = row.net_parts_per_min > 0;
  if (state === "rejecting" || (diverging && row.eta_minutes >= 0 && row.eta_minutes < ETA_DANGER_MIN)) return "danger";
  if (state === "delaying" || fill >= PARTS_WARN_RATIO || diverging) return "warn";
  return "ok";
}

/** The chip a row wears, or null for a table whose inserts go through untouched. */
export function stateChip(state: PartsPressureState): { label: string; tone: "warn" | "danger" } | null {
  if (state === "delaying") return { label: "Delaying", tone: "warn" };
  if (state === "rejecting") return { label: "Rejecting", tone: "danger" };
  return null;
}

/** "delaying now" / "rejecting now", for a subtitle; null otherwise. */
export function stateNow(state: PartsPressureState): string | null {
  if (state === "delaying") return "delaying now";
  if (state === "rejecting") return "rejecting now";
  return null;
}

const count = (value: number): string => Math.round(value).toLocaleString("en-US");
/** Whole bytes only: `formatBytes` has no unit for a fraction of a byte. */
const bytes = (value: number): string => formatBytes(Math.max(0, Math.round(value)));

/** The line under the bar: both thresholds, or why they do not apply. */
export function thresholdCaption(thresholds: PartsThresholds): string {
  if (thresholds.state === "not_applicable") {
    return `limit does not apply · parts avg ${bytes(thresholds.avgPartBytes)}`;
  }
  const reject = `reject ${count(thresholds.reject)}`;
  return thresholds.delay > 0 ? `delay ${count(thresholds.delay)} · ${reject}` : reject;
}

/** "What the limit means here", in one sentence with this table's numbers. */
export function limitSentence(thresholds: PartsThresholds): string {
  const { delay, reject, guardBytes, avgPartBytes, worst, state } = thresholds;
  const delayed = delay > 0
    ? `Once any partition of this table holds ${count(delay)} active parts, inserts into every partition are delayed; at ${count(reject)} they are rejected.`
    : `Inserts into this table are never delayed; once any partition holds ${count(reject)} active parts, inserts into every partition are rejected.`;
  const here = `the worst partition holds ${count(worst)} parts averaging ${bytes(avgPartBytes)}`;
  if (guardBytes <= 0) return `${delayed} This applies whatever the size of the parts. Here ${here}.`;
  const guard = `${delay > 0 ? "Both apply" : "This applies"} only while the parts of that partition average under ${bytes(guardBytes)}`;
  if (state === "not_applicable") return `${delayed} ${guard}: here ${here}, so the limit does not apply right now.`;
  return `${delayed} ${guard}: here ${here}.`;
}

export interface InsertSizeBucket {
  key: "small" | "medium" | "large";
  label: string;
  count: number;
  /** Share of all inserts, 0..1. */
  share: number;
}

/** The three buckets of the insert-size distribution, smallest first. */
export function insertSizeBuckets(sizes: InsertSizes): InsertSizeBucket[] {
  const total = sizes.small + sizes.medium + sizes.large;
  const share = (value: number): number => (total > 0 ? value / total : 0);
  return [
    { key: "small", label: "< 1,000 rows", count: sizes.small, share: share(sizes.small) },
    { key: "medium", label: "1,000 – 100,000", count: sizes.medium, share: share(sizes.medium) },
    { key: "large", label: "> 100,000", count: sizes.large, share: share(sizes.large) },
  ];
}

/** Why there is no distribution to show. */
export function insertSizesUnavailable(reason: InsertSizes["reason"]): string {
  if (reason === "part_log_denied") return "Unavailable: this connection's ClickHouse user may not read system.part_log.";
  return "Unavailable: this server keeps no system.part_log.";
}
