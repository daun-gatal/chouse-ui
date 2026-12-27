import { describe, expect, it } from "vitest";

import type { DatasetFilterColumn } from "@/api/observe";
import { filterShareLabel, keyPill, ordinal } from "./datasetFilters";

const filter = (over: Partial<DatasetFilterColumn>): DatasetFilterColumn => ({
  column: "ts",
  share: 0.6,
  inSortingKey: true,
  keyPosition: 1,
  keyWrapped: false,
  keyExpression: null,
  firstKeyExpression: "tenant",
  ...over,
});

describe("ordinal", () => {
  it("writes English ordinals", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "101st", "111th"]);
  });
});

describe("keyPill", () => {
  it("says the first key column leads the key", () => {
    expect(keyPill(filter({ keyPosition: 1 }))).toEqual({ tone: "ok", text: "Leads the key" });
  });

  it("names the position of a later key column and what it sits behind, as a warning", () => {
    expect(keyPill(filter({ keyPosition: 2 }))).toEqual({ tone: "warn", text: "2nd in key · behind tenant" });
    expect(keyPill(filter({ keyPosition: 3, firstKeyExpression: "toDate(ts)" }))).toEqual({ tone: "warn", text: "3rd in key · behind toDate(ts)" });
  });

  it("says not in key", () => {
    expect(keyPill(filter({ inSortingKey: false, keyPosition: null }))).toEqual({ tone: "warn", text: "Not in key" });
    expect(keyPill(filter({ inSortingKey: false, keyPosition: null, firstKeyExpression: null }))).toEqual({ tone: "warn", text: "Not in key" });
  });

  it("shows the expression a wrapped column is in the key as, at any position", () => {
    expect(keyPill(filter({ keyPosition: 1, keyWrapped: true, keyExpression: "toStartOfHour(ts)" }))).toEqual({ tone: "muted", text: "In key as toStartOfHour(ts)" });
    expect(keyPill(filter({ keyPosition: 2, keyWrapped: true, keyExpression: "cityHash64(x)" }))).toEqual({ tone: "muted", text: "In key as cityHash64(x)" });
  });

  it("shortens a long expression", () => {
    const long = `multiIf(${"a".repeat(60)})`;
    const pill = keyPill(filter({ keyPosition: 1, keyWrapped: true, keyExpression: long }));
    expect(pill.text.length).toBe("In key as ".length + 40);
    expect(pill.text.endsWith("…")).toBe(true);
  });

  it("falls back to membership when the server sends no position", () => {
    expect(keyPill({ column: "ts", share: 0.5, inSortingKey: true })).toEqual({ tone: "ok", text: "In key" });
    expect(keyPill({ column: "ts", share: 0.5, inSortingKey: false })).toEqual({ tone: "warn", text: "Not in key" });
  });
});

describe("filterShareLabel", () => {
  it("calls the share a share of filters", () => {
    expect(filterShareLabel(filter({ column: "tenant", share: 0.3 }))).toBe("tenant · 30% of filters");
  });
});
