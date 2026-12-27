import { describe, expect, it } from "bun:test";

import { FLEET_METRICS, FLEET_PARTS_PRESSURE_LIMIT, FLEET_PARTS_PRESSURE_WINDOW_MINUTES } from "./fleetMetrics";
import { buildPartsPressureQuery } from "./partsPressure";

describe("FLEET_METRICS.parts_pressure", () => {
  it("is the same query the Metrics page runs, over 10 minutes and 20 tables", () => {
    expect(FLEET_PARTS_PRESSURE_WINDOW_MINUTES).toBe(10);
    expect(FLEET_PARTS_PRESSURE_LIMIT).toBe(20);
    expect(FLEET_METRICS.parts_pressure).toBe(buildPartsPressureQuery({ windowMinutes: 10, limit: 20 }));
  });

  it("nets parts merged away against new parts, not merge events (regression)", () => {
    const sql = FLEET_METRICS.parts_pressure.replace(/\s+/g, " ");
    expect(sql).toContain("sumIf(length(merged_from), event_type = 'MergeParts')");
    expect(sql).not.toContain("countIf(event_type = 'MergeParts') / 10.0 AS merge_parts_per_min");
    expect(sql).not.toMatch(/\b300\b/);
  });
});
