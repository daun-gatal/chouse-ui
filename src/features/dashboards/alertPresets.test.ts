import { afterEach, describe, expect, it, vi } from "vitest";

import type { RecommendedAlert } from "@/api/dashboards";

import { alertedPanelIds, dismiss, isDismissed, pendingPresets, presetInput, presetSummary, presetText, thresholdDefaults } from "./alertPresets";

const DELAY: RecommendedAlert = {
  panelId: "p1", panelTitle: "Max replica delay", templateId: "replication", name: "Max replica delay alert", severity: "critical",
  config: { kind: "threshold", column: "delay", reduce: "last", op: ">=", value: 300, forEvaluations: 3, everyMinutes: 1, range: "15m" },
};
const PARTS: RecommendedAlert = {
  panelId: "p2", panelTitle: "Most parts in one partition", templateId: "merges-and-parts", name: "Most parts in one partition alert", severity: "warning",
  config: { kind: "threshold", column: "parts", reduce: "last", op: ">=", value: 1000, forEvaluations: 2, everyMinutes: 5, range: "15m" },
};

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("recommended alerts", () => {
  it("are pending until their panel has an alert", () => {
    expect(pendingPresets([DELAY, PARTS], new Set())).toEqual([DELAY, PARTS]);
    expect(pendingPresets([DELAY, PARTS], new Set(["p1"]))).toEqual([PARTS]);
    expect(pendingPresets([DELAY, PARTS], new Set(["p1", "p2"]))).toEqual([]);
    expect(pendingPresets([], new Set(["p1"]))).toEqual([]);
  });

  it("take the alert list over the counts that came with the dashboard", () => {
    expect([...alertedPanelIds([{ panelId: "p1" }], { p2: 1 })]).toEqual(["p1"]);
    expect([...alertedPanelIds([], { p2: 1 })]).toEqual([]);
    expect([...alertedPanelIds(undefined, { p1: 0, p2: 2 })]).toEqual(["p2"]);
  });

  it("read as a sentence in the panel's unit", () => {
    expect(presetText(DELAY, { unit: "s", decimals: 0 })).toBe("Critical when ≥ 5 min for 3 checks in a row, checked every minute");
    expect(presetText(PARTS, { unit: "count", decimals: 0 })).toBe("Warning when ≥ 1K for 2 checks in a row, checked every 5 minutes");
  });

  it("become an enabled alert on the given connection, channels and variable values", () => {
    expect(presetInput(DELAY, "c1", ["ch1"], { db: "shop" })).toEqual({
      name: "Max replica delay alert", severity: "critical", connectionId: "c1", channelIds: ["ch1"], enabled: true,
      config: { ...DELAY.config, values: { db: "shop" } },
    });
  });

  it("are summed up for the banner", () => {
    expect(presetSummary(3, 3)).toBe("This dashboard has 3 recommended alerts. None is set up.");
    expect(presetSummary(1, 1)).toBe("This dashboard has 1 recommended alert. It is not set up.");
    expect(presetSummary(3, 2)).toBe("This dashboard has 3 recommended alerts. 1 is set up.");
    expect(presetSummary(3, 1)).toBe("This dashboard has 3 recommended alerts. 2 are set up.");
  });
});

describe("thresholdDefaults", () => {
  it("starts a new alert at the lowest threshold the panel draws", () => {
    expect(thresholdDefaults({ thresholds: [{ value: 300, severity: "critical" }, { value: 60, severity: "warning" }] })).toEqual({ op: ">=", value: 60, severity: "warning" });
    expect(thresholdDefaults({ thresholds: [{ value: 1, severity: "critical" }] })).toEqual({ op: ">=", value: 1, severity: "critical" });
  });

  it("has nothing to offer a panel without thresholds", () => {
    expect(thresholdDefaults({ thresholds: [] })).toBeNull();
  });
});

describe("dismissing the offer", () => {
  it("is remembered per user and dashboard", () => {
    expect(isDismissed("u1", "d1")).toBe(false);
    expect(dismiss("u1", "d1")).toBe(true);
    expect(isDismissed("u1", "d1")).toBe(true);
    expect(isDismissed("u2", "d1")).toBe(false);
    expect(isDismissed("u1", "d2")).toBe(false);
  });

  it("is not stored without a user", () => {
    expect(dismiss(null, "d1")).toBe(false);
    expect(isDismissed(null, "d1")).toBe(false);
  });

  it("shows the offer when storage cannot be used", () => {
    vi.spyOn(localStorage, "getItem").mockImplementation(() => { throw new Error("denied"); });
    vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("denied"); });
    expect(dismiss("u1", "d1")).toBe(false);
    expect(isDismissed("u1", "d1")).toBe(false);
  });
});
