/**
 * Fleet conditions: the thresholds are the Fleet page's and the parts
 * pressure panel's, so a snapshot the page calls healthy yields nothing here.
 */

import { describe, expect, it } from "bun:test";

import { PARTS_ETA_AT_RISK_MINUTES, REPLICA_LAG_DEGRADED_SECONDS, REPLICA_LAG_DOWN_SECONDS, partsConditions, replicationCondition } from "./fleetConditions";

describe("replicationCondition", () => {
  it("says nothing below the degraded bound or without a summary", () => {
    expect(replicationCondition(undefined)).toBeNull();
    expect(replicationCondition({ sick_replicas: 0, max_replica_lag_seconds: REPLICA_LAG_DEGRADED_SECONDS - 1 })).toBeNull();
    expect(replicationCondition({ sick_replicas: "junk", max_replica_lag_seconds: null })).toBeNull();
  });

  it("warns from the degraded bound and is bad from the down bound", () => {
    expect(replicationCondition({ sick_replicas: 0, max_replica_lag_seconds: REPLICA_LAG_DEGRADED_SECONDS })).toEqual({ severity: "warn", sickReplicas: 0, lagSeconds: 30 });
    expect(replicationCondition({ sick_replicas: 0, max_replica_lag_seconds: REPLICA_LAG_DOWN_SECONDS })).toEqual({ severity: "bad", sickReplicas: 0, lagSeconds: 300 });
  });

  it("is bad for any sick replica, even with no lag (read-only)", () => {
    expect(replicationCondition({ sick_replicas: "2", max_replica_lag_seconds: 0 })).toEqual({ severity: "bad", sickReplicas: 2, lagSeconds: 0 });
  });
});

describe("partsConditions", () => {
  const row = (table: string, max: number, net: number, eta: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    database: "shop", table, max_parts_in_partition: max, parts_threshold: 3000, parts_to_delay_insert: 1000,
    max_avg_part_size_for_too_many_parts: 1073741824, avg_part_bytes: 1000, net_parts_per_min: net, eta_minutes: eta, ...extra,
  });

  it("lists rejecting, then delaying, then tables arriving inside the at-risk bound", () => {
    const found = partsConditions([
      row("calm", 100, 0, -1),
      row("soon", 900, 5, 20),
      row("over", 3000, 0, -1),
      row("later", 500, 1, PARTS_ETA_AT_RISK_MINUTES),
      row("sooner", 950, 10, 5),
      row("far_over", 4500, 3, 0),
      row("slowed", 1000, 0, -1),
      row("slowed_more", 2000, 2, 500),
    ]);
    expect(found.map((c) => [c.table, c.state, c.severity, c.etaMinutes])).toEqual([
      ["far_over", "rejecting", "bad", 0],
      ["over", "rejecting", "bad", null],
      ["slowed_more", "delaying", "warn", 500],
      ["slowed", "delaying", "warn", null],
      ["sooner", "at_risk", "warn", 5],
      ["soon", "at_risk", "warn", 20],
    ]);
  });

  it("uses each table's own thresholds", () => {
    expect(partsConditions([row("tight", 60, 0, -1, { parts_threshold: 50 }), row("never_delayed", 2000, 0, -1, { parts_to_delay_insert: 0 })]).map((c) => [c.table, c.state, c.threshold])).toEqual([["tight", "rejecting", 50]]);
  });

  it("trusts the state ClickHouse computed, and leaves out a table the thresholds do not apply to", () => {
    expect(partsConditions([
      row("big_parts", 5000, 3, 0, { state: "not_applicable" }),
      row("big_parts_derived", 5000, 3, 0, { avg_part_bytes: 2147483648 }),
      row("stated", 10, 0, -1, { state: "delaying" }),
    ]).map((c) => [c.table, c.state])).toEqual([["stated", "delaying"]]);
  });

  it("reads a snapshot written before the delay threshold was collected", () => {
    const old = (table: string, max: number, net: number, eta: number): Record<string, unknown> => ({ database: "shop", table, max_parts_in_partition: String(max), parts_threshold: "3000", net_parts_per_min: net, eta_minutes: eta });
    expect(partsConditions([old("over", 3100, 0, -1), old("between", 2000, 0, -1), old("soon", 2900, 5, 20)]).map((c) => [c.table, c.state, c.delayThreshold])).toEqual([
      ["over", "rejecting", 0],
      ["soon", "at_risk", 0],
    ]);
  });

  it("ignores a shrinking table and unnamed rows", () => {
    expect(partsConditions([
      row("shrinking", 900, -2, 10),
      { database: "", table: "x", max_parts_in_partition: 9999, parts_threshold: 1 },
      { table: "y", max_parts_in_partition: 9999, parts_threshold: 1 },
    ])).toEqual([]);
  });
});
