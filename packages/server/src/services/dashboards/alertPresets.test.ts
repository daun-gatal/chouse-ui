import { describe, expect, it } from "bun:test";

import { recommendedAlerts } from "./alertPresets";
import { alertInputSchema } from "./alertStore";
import type { ChartPanelInput } from "./spec";
import type { ChartPanelRecord, PanelRecord } from "./store";
import { findTemplate, TEMPLATES } from "./templates";

/** A template's panels as a dashboard made from it stores them. */
function instantiate(templateId: string): PanelRecord[] {
  const template = findTemplate(templateId);
  if (!template) throw new Error(`no template ${templateId}`);
  return template.dashboard.panels.map((panel, position): PanelRecord => {
    const meta = { id: `${templateId}-${position}`, dashboardId: "d1", position, layout: panel.layout, createdAt: 0, updatedAt: 0 };
    switch (panel.kind) {
      case "chart": return { ...meta, kind: "chart", title: panel.title, sql: panel.sql, viz: panel.viz, fleet: panel.fleet };
      case "text": return { ...meta, kind: "text", title: panel.title, markdown: panel.markdown };
      case "heading": return { ...meta, kind: "heading", title: panel.title, description: panel.description };
    }
  });
}

const rule = (templateId: string): string[] => recommendedAlerts(instantiate(templateId))
  .map((a) => `${a.panelTitle}: ${a.severity} when ${a.config.reduce} ${a.config.op} ${a.config.value}, ${a.config.forEvaluations} checks every ${a.config.everyMinutes} min`);

function delayPanel(): ChartPanelRecord {
  const panel = instantiate("replication").find((p) => p.title === "Max replica delay");
  if (!panel || panel.kind !== "chart") throw new Error("the replication template lost its delay panel");
  return panel;
}

describe("template alert presets", () => {
  it("recommends these alerts, and no others", () => {
    expect(rule("clickhouse-overview")).toEqual(["Max replica delay: critical when last >= 300, 3 checks every 1 min"]);
    expect(rule("replication")).toEqual([
      "Max replica delay: critical when last >= 300, 3 checks every 1 min",
      "Read-only replicas: critical when last >= 1, 3 checks every 1 min",
    ]);
    expect(rule("merges-and-parts")).toEqual(["Most parts in one partition: warning when last >= 1000, 2 checks every 5 min"]);
    for (const id of ["query-latency", "disk-and-tables", "ingestion"]) expect(rule(id)).toEqual([]);
  });

  it("never fires on one reading, and names a threshold its panel has", () => {
    for (const template of TEMPLATES) {
      const charts = template.dashboard.panels.filter((p): p is ChartPanelInput => p.kind === "chart");
      for (const preset of template.alertPresets) {
        expect(preset.forEvaluations).toBeGreaterThanOrEqual(2);
        const panel = charts.find((p) => p.title === preset.panelTitle);
        expect(panel?.sql).toBe(preset.sql);
        expect(panel?.viz.y).toEqual([preset.column]);
        expect(panel?.viz.thresholds).toContainEqual({ value: preset.value, severity: preset.severity });
      }
    }
  });

  it("gives the same preset to a panel two templates share", () => {
    const bySql = new Map<string, string>();
    for (const preset of TEMPLATES.flatMap((t) => t.alertPresets)) {
      const { panelTitle: _title, ...rest } = preset;
      const seen = bySql.get(preset.sql);
      if (seen !== undefined) expect(JSON.stringify(rest)).toBe(seen);
      bySql.set(preset.sql, JSON.stringify(rest));
    }
    expect(recommendedAlerts(instantiate("clickhouse-overview"))[0].templateId).toBe("clickhouse-overview");
  });

  it("is a complete alert once a connection, a channel and the variable values are added", () => {
    for (const template of TEMPLATES) {
      for (const alert of recommendedAlerts(instantiate(template.id))) {
        const input = { name: alert.name, severity: alert.severity, connectionId: "c1", channelIds: ["ch1"], enabled: true, config: { ...alert.config, values: {} } };
        expect(alertInputSchema.safeParse(input).success).toBe(true);
      }
    }
  });

  it("follows the panel: renamed and moved it still matches, and uses the threshold as it is now", () => {
    const panel = delayPanel();
    const moved: ChartPanelRecord = {
      ...panel,
      title: "Replica lag",
      layout: { ...panel.layout, y: panel.layout.y + 20 },
      viz: { ...panel.viz, thresholds: [{ value: 900, severity: "critical" }] },
    };
    expect(recommendedAlerts([moved])).toMatchObject([{ panelId: panel.id, panelTitle: "Replica lag", name: "Replica lag alert", config: { op: ">=", value: 900, column: "delay" } }]);
  });

  it("recommends nothing once the panel is no longer the template's", () => {
    const panel = delayPanel();
    expect(recommendedAlerts([{ ...panel, sql: "SELECT max(absolute_delay) AS delay FROM system.replicas WHERE database = 'shop'" }])).toEqual([]);
    expect(recommendedAlerts([{ ...panel, viz: { ...panel.viz, thresholds: [{ value: 60, severity: "warning" }] } }])).toEqual([]);
    expect(recommendedAlerts([{ ...panel, viz: { ...panel.viz, y: ["lag"] } }])).toEqual([]);
    expect(recommendedAlerts([{ ...panel, fleet: true }])).toEqual([]);
    expect(recommendedAlerts([])).toEqual([]);
  });

  it("matches a statement saved with surrounding whitespace trimmed", () => {
    const panel = delayPanel();
    expect(recommendedAlerts([{ ...panel, sql: `  ${panel.sql}\n` }])).toHaveLength(1);
  });
});
