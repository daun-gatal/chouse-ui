/**
 * Recommended alerts of a dashboard: the alert presets of the shipped
 * templates (templates.ts) that still apply to its panels.
 *
 * A dashboard does not store which template it came from, so a preset is
 * matched by what it is about: a single-connection chart panel that runs the
 * template panel's statement, plots the preset's column and still has the
 * display threshold the preset names. That finds the panels of dashboards made
 * from a template before presets existed, keeps finding them after a rename or
 * a move, and stops once the statement is edited — the threshold may no
 * longer mean what the template meant. The value is the panel's own threshold,
 * so an alert fires where the panel changes colour even after an editor moved
 * the line.
 *
 * Nothing here creates an alert: the dashboard offers these, and the person
 * who accepts creates ordinary panel alerts with a channel they pick.
 */

import type { AlertInput, ThresholdConfig } from "./alertStore";
import type { RelativeRange } from "./spec";
import type { PanelRecord } from "./store";
import { TEMPLATES, type TemplateAlertPreset } from "./templates";

/**
 * The window each check runs the panel over. The preset panels read current
 * state (`system.replicas`, `system.parts`) and ignore it; the shortest keeps
 * the stored alert honest about that.
 */
const PRESET_RANGE: RelativeRange = "15m";

export interface RecommendedAlert {
  panelId: string;
  panelTitle: string;
  /** The template the preset comes from. */
  templateId: string;
  name: string;
  severity: AlertInput["severity"];
  /** Everything of the alert's rule but the variable values, which the person accepting it supplies. */
  config: Omit<ThresholdConfig, "values">;
}

interface PresetMatch {
  templateId: string;
  preset: TemplateAlertPreset;
}

/** Reversed so that, for a panel two templates share, the template listed first is the one named. */
const PRESETS: Map<string, PresetMatch> = new Map(
  [...TEMPLATES].reverse().flatMap((t) => t.alertPresets.map((preset): [string, PresetMatch] => [presetKey(preset.sql, preset.column), { templateId: t.id, preset }])),
);

function presetKey(sql: string, column: string): string {
  return `${column}\n${sql.trim()}`;
}

/** The alerts the templates recommend for these panels, in panel order. */
export function recommendedAlerts(panels: PanelRecord[]): RecommendedAlert[] {
  return panels.flatMap((panel): RecommendedAlert[] => {
    if (panel.kind !== "chart" || panel.fleet) return [];
    const column = panel.viz.y[0];
    if (column === undefined) return [];
    const match = PRESETS.get(presetKey(panel.sql, column));
    if (!match) return [];
    const threshold = panel.viz.thresholds.find((t) => t.severity === match.preset.severity);
    if (!threshold) return [];
    return [{
      panelId: panel.id,
      panelTitle: panel.title,
      templateId: match.templateId,
      name: `${panel.title} alert`,
      severity: match.preset.severity,
      config: {
        kind: "threshold",
        column,
        // Display thresholds colour a value at or above them (crossedThreshold in the browser), so the alert uses >=.
        reduce: "last",
        op: ">=",
        value: threshold.value,
        forEvaluations: match.preset.forEvaluations,
        everyMinutes: match.preset.everyMinutes,
        range: PRESET_RANGE,
      },
    }];
  });
}
