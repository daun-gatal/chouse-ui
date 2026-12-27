import { describe, expect, it } from "vitest";

import type { InsertSizes, PartsPressureRow } from "@/api/metrics";

import {
  insertSizeBuckets,
  insertSizesUnavailable,
  limitSentence,
  partsThresholds,
  rowRisk,
  stateChip,
  stateNow,
  thresholdCaption,
} from "./partsPressureView";

const GIB = 1073741824;

function row(over: Partial<PartsPressureRow> = {}): PartsPressureRow {
  return {
    database: "default",
    table: "events",
    active_parts: 100,
    max_parts_in_partition: 100,
    rows: 1,
    bytes: 1,
    merges_running: 0,
    insert_parts_per_min: 0,
    merge_parts_per_min: 0,
    merges_per_min: 0,
    parts_threshold: 3000,
    parts_to_delay_insert: 1000,
    max_avg_part_size_for_too_many_parts: GIB,
    avg_part_bytes: 4096,
    state: "ok",
    net_parts_per_min: 0,
    eta_minutes: -1,
    ...over,
  };
}

describe("partsThresholds", () => {
  it("fills the bar against the reject threshold and marks the delay threshold on it", () => {
    const t = partsThresholds(row({ max_parts_in_partition: 1500, state: "delaying" }));
    expect(t.fill).toBe(0.5);
    expect(t.delayMark).toBeCloseTo(1 / 3);
    expect(t.state).toBe("delaying");
  });

  it("caps the fill at the full bar", () => {
    expect(partsThresholds(row({ max_parts_in_partition: 9000, state: "rejecting" })).fill).toBe(1);
  });

  it("has no delay mark when inserts are never delayed or the row does not say", () => {
    expect(partsThresholds(row({ parts_to_delay_insert: 0 })).delayMark).toBeNull();
    expect(partsThresholds(row({ parts_to_delay_insert: undefined })).delayMark).toBeNull();
    expect(partsThresholds(row({ parts_to_delay_insert: 3000 })).delayMark).toBeNull();
  });

  it("derives the state of a row that carries none", () => {
    expect(partsThresholds(row({ state: undefined, max_parts_in_partition: 1000 })).state).toBe("delaying");
    expect(partsThresholds(row({ state: undefined, max_parts_in_partition: 3000 })).state).toBe("rejecting");
    expect(partsThresholds(row({ state: undefined, max_parts_in_partition: 5000, avg_part_bytes: 2 * GIB })).state).toBe("not_applicable");
  });
});

describe("stateChip and stateNow", () => {
  it("gives a chip only past a threshold", () => {
    expect(stateChip("ok")).toBeNull();
    expect(stateChip("not_applicable")).toBeNull();
    expect(stateChip("delaying")).toEqual({ label: "Delaying", tone: "warn" });
    expect(stateChip("rejecting")).toEqual({ label: "Rejecting", tone: "danger" });
  });

  it("words the state for a subtitle", () => {
    expect(stateNow("delaying")).toBe("delaying now");
    expect(stateNow("rejecting")).toBe("rejecting now");
    expect(stateNow("ok")).toBeNull();
    expect(stateNow("not_applicable")).toBeNull();
  });
});

describe("rowRisk", () => {
  it("is danger when rejecting or about to reach the limit", () => {
    expect(rowRisk(row({ state: "rejecting", max_parts_in_partition: 3000 }))).toBe("danger");
    expect(rowRisk(row({ net_parts_per_min: 5, eta_minutes: 30 }))).toBe("danger");
  });

  it("is warn when delaying, nearly full or diverging", () => {
    expect(rowRisk(row({ state: "delaying", max_parts_in_partition: 1000 }))).toBe("warn");
    expect(rowRisk(row({ max_parts_in_partition: 2200, parts_to_delay_insert: 0 }))).toBe("warn");
    expect(rowRisk(row({ net_parts_per_min: 1, eta_minutes: 2000 }))).toBe("warn");
  });

  it("is ok for a calm table and for one the limit does not apply to", () => {
    expect(rowRisk(row())).toBe("ok");
    expect(rowRisk(row({ state: "not_applicable", max_parts_in_partition: 5000, net_parts_per_min: 5, eta_minutes: 1 }))).toBe("ok");
  });
});

describe("thresholdCaption", () => {
  it("names both thresholds", () => {
    expect(thresholdCaption(partsThresholds(row()))).toBe("delay 1,000 · reject 3,000");
  });

  it("names only the reject threshold when inserts are never delayed", () => {
    expect(thresholdCaption(partsThresholds(row({ parts_to_delay_insert: 0 })))).toBe("reject 3,000");
  });

  it("says the limit does not apply, with the average part size", () => {
    const caption = thresholdCaption(partsThresholds(row({ state: "not_applicable", avg_part_bytes: 2 * GIB })));
    expect(caption).toBe("limit does not apply · parts avg 2 GB");
  });
});

describe("limitSentence", () => {
  it("uses the table's own numbers", () => {
    const sentence = limitSentence(partsThresholds(row({ max_parts_in_partition: 1240, state: "delaying" })));
    expect(sentence).toContain("holds 1,000 active parts, inserts into every partition are delayed");
    expect(sentence).toContain("at 3,000 they are rejected");
    expect(sentence).toContain("average under 1 GB");
    expect(sentence).toContain("the worst partition holds 1,240 parts averaging 4 KB");
  });

  it("says so when the limit does not apply right now", () => {
    const sentence = limitSentence(partsThresholds(row({ state: "not_applicable", max_parts_in_partition: 5000, avg_part_bytes: 2 * GIB })));
    expect(sentence).toContain("so the limit does not apply right now");
  });

  it("handles a table that never delays and a guard that is off", () => {
    const never = limitSentence(partsThresholds(row({ parts_to_delay_insert: 0 })));
    expect(never).toContain("never delayed");
    expect(never).toContain("This applies only while");
    const noGuard = limitSentence(partsThresholds(row({ max_avg_part_size_for_too_many_parts: 0 })));
    expect(noGuard).toContain("whatever the size of the parts");
  });
});

describe("insert sizes", () => {
  const sizes: InsertSizes = { available: true, reason: null, hours: 24, inserts: 10, small: 7, medium: 2, large: 1, median_rows: 40, truncated: false };

  it("splits the inserts into three buckets with their share", () => {
    const buckets = insertSizeBuckets(sizes);
    expect(buckets.map((b) => b.key)).toEqual(["small", "medium", "large"]);
    expect(buckets.map((b) => b.count)).toEqual([7, 2, 1]);
    expect(buckets[0].share).toBeCloseTo(0.7);
  });

  it("gives every bucket a zero share when there are no inserts", () => {
    expect(insertSizeBuckets({ ...sizes, inserts: 0, small: 0, medium: 0, large: 0 }).every((b) => b.share === 0)).toBe(true);
  });

  it("explains why the distribution is unavailable", () => {
    expect(insertSizesUnavailable("part_log_missing")).toContain("keeps no system.part_log");
    expect(insertSizesUnavailable("part_log_denied")).toContain("may not read system.part_log");
  });
});
