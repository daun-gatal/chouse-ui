import type { FleetLastException, FleetLongestQuery, FleetPartsPressure, FleetSummary } from "@/hooks/useFleetMetrics";

/**
 * Second line of the "Max replica lag" tile. A hidden name is said to be
 * hidden: "no replicas" beside a non-zero lag would read as a contradiction.
 */
export function replicaLagSub(
  summary: Pick<FleetSummary, "maxLagReplica" | "maxLagReplicaHidden"> | undefined,
): string {
  if (summary?.maxLagReplicaHidden) return "table not shown to you";
  return summary?.maxLagReplica || "no replicas";
}

/**
 * Second line of the "Parts limit ETA" tile. "converging" is a claim about the
 * tables the viewer can see, so it is not made when every table was left out.
 */
export function partsEtaSub(
  worst: Pick<FleetPartsPressure, "database" | "table"> | undefined,
  shownTables: number,
  hiddenTables: number,
): string {
  if (worst) return `${worst.database}.${worst.table}`;
  if (shownTables === 0 && hiddenTables > 0) {
    return `${hiddenTables} ${hiddenTables === 1 ? "table" : "tables"} not shown to you`;
  }
  return "converging";
}

/** Why a statement or an error text is missing, for a tooltip. */
export const QUERY_TEXT_PERMISSION_NOTE = "Other people's statements and error text need the permission to view all query history.";

/**
 * The text of a running statement on the card. The server leaves it out for a
 * viewer who may not read other people's statements; saying so reads better
 * than a user name followed by nothing.
 */
export function statementText(query: Pick<FleetLongestQuery, "queryPreview" | "queryPreviewHidden">): string {
  if (query.queryPreviewHidden) return "statement not shown to you";
  return query.queryPreview;
}

/**
 * The text of an exception on the card and in the feed. When the server left
 * it out, ClickHouse's name for the error is kept if it sent one.
 */
export function exceptionText(
  exception: Pick<FleetLastException, "exceptionPreview" | "exceptionPreviewHidden" | "exceptionName">,
): string {
  if (exception.exceptionPreviewHidden) {
    return exception.exceptionName ? `${exception.exceptionName} · error text not shown to you` : "error text not shown to you";
  }
  return exception.exceptionPreview || "(no message)";
}
