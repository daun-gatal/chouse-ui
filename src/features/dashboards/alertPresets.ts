/**
 * Recommended alerts on a dashboard (the server derives them from the shipped
 * templates): which are not set up yet, how one reads, the alert it becomes,
 * and whether this viewer dismissed the offer. Also what a new alert on a
 * panel starts from when the panel draws a threshold.
 */

import type { AlertInput, AlertOp, RecommendedAlert } from "@/api/dashboards";
import type { VariableValues, VizSpec } from "@/lib/viz/spec";
import { formatValue } from "@/lib/viz/units";

/**
 * Panels that have an alert. The alert list is the fresh source; a viewer
 * without alerting:view has only the counts that came with the dashboard.
 */
export function alertedPanelIds(alerts: ReadonlyArray<{ panelId: string }> | undefined, alertCounts: Record<string, number>): Set<string> {
  if (alerts) return new Set(alerts.map((a) => a.panelId));
  return new Set(Object.entries(alertCounts).filter(([, count]) => count > 0).map(([panelId]) => panelId));
}

/**
 * Recommended alerts whose panel has no alert yet. Any alert on the panel
 * counts as set up: one that was edited afterwards is still the user's answer
 * to the recommendation.
 */
export function pendingPresets(recommended: RecommendedAlert[], alerted: ReadonlySet<string>): RecommendedAlert[] {
  return recommended.filter((preset) => !alerted.has(preset.panelId));
}

const OP_TEXT: Record<AlertOp, string> = { ">": ">", ">=": "≥", "<": "<", "<=": "≤" };

/** The preset's rule in words: "Critical when ≥ 5 min for 3 checks in a row, checked every minute". */
export function presetText(preset: RecommendedAlert, viz: Pick<VizSpec, "unit" | "decimals">): string {
  const { op, value, forEvaluations, everyMinutes } = preset.config;
  const severity = preset.severity === "critical" ? "Critical" : "Warning";
  const every = everyMinutes === 1 ? "every minute" : `every ${everyMinutes} minutes`;
  return `${severity} when ${OP_TEXT[op]} ${formatValue(value, viz.unit, viz.decimals)} for ${forEvaluations} checks in a row, checked ${every}`;
}

/** The ordinary panel alert a preset becomes. */
export function presetInput(preset: RecommendedAlert, connectionId: string, channelIds: string[], values: VariableValues): AlertInput {
  return { name: preset.name, severity: preset.severity, connectionId, channelIds, enabled: true, config: { ...preset.config, values } };
}

/** How the banner sums up the recommended alerts. */
export function presetSummary(total: number, pending: number): string {
  const setUp = total - pending;
  const count = `This dashboard has ${total} recommended alert${total === 1 ? "" : "s"}.`;
  if (setUp === 0) return `${count} ${total === 1 ? "It is not set up." : "None is set up."}`;
  return `${count} ${setUp} ${setUp === 1 ? "is" : "are"} set up.`;
}

/**
 * Where a new alert on this panel starts: at the lowest threshold the panel
 * draws — the first value at which it changes colour — with that threshold's
 * severity. Thresholds colour a value at or above them, hence ≥. Null when the
 * panel draws none.
 */
export function thresholdDefaults(viz: Pick<VizSpec, "thresholds">): { op: AlertOp; value: number; severity: AlertInput["severity"] } | null {
  const [lowest] = [...viz.thresholds].sort((a, b) => a.value - b.value);
  return lowest ? { op: ">=", value: lowest.value, severity: lowest.severity } : null;
}

const DISMISSED_PREFIX = "chouse:dashboards:recommended-alerts-dismissed";

function dismissedKey(userId: string, dashboardId: string): string {
  return `${DISMISSED_PREFIX}:${userId}:${dashboardId}`;
}

/**
 * Whether this viewer dismissed the offer on this dashboard, in this browser.
 * A convenience, not a setting: storage that cannot be read means "not
 * dismissed", so the offer is shown rather than lost.
 */
export function isDismissed(userId: string | null, dashboardId: string): boolean {
  if (userId === null) return false;
  try {
    return localStorage.getItem(dismissedKey(userId, dashboardId)) === "1";
  } catch {
    return false;
  }
}

/** Remember the dismissal; false when the browser refused to store it (it then lasts until the page is left). */
export function dismiss(userId: string | null, dashboardId: string): boolean {
  if (userId === null) return false;
  try {
    localStorage.setItem(dismissedKey(userId, dashboardId), "1");
    return true;
  } catch {
    return false;
  }
}
