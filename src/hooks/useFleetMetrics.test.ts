import { describe, expect, it } from "vitest";

import type { FleetConnectionSnapshot, FleetPartsPressureRow } from "@/api/fleet";

import {
  flattenFleetExceptions,
  hiddenPartsPressureRows,
  lastExceptionFromSnapshot,
  longestQueryFromSnapshot,
  partsPressureFromSnapshot,
  summaryFromSnapshot,
  topMemoryQueriesFromSnapshot,
} from "./useFleetMetrics";

function partsRow(over: Partial<FleetPartsPressureRow> = {}): FleetPartsPressureRow {
  return {
    database: "default",
    table: "events",
    active_parts: 1300,
    max_parts_in_partition: 1240,
    rows: 1,
    bytes: 1,
    merges_running: 0,
    insert_parts_per_min: 12,
    merge_parts_per_min: 10,
    parts_threshold: 3000,
    net_parts_per_min: 3,
    eta_minutes: 586,
    ...over,
  };
}

function snapshot(rows: FleetPartsPressureRow[], error: string | null = null): FleetConnectionSnapshot {
  return { connectionId: "c1", capturedAt: 0, metrics: { parts_pressure: { data: rows, error } } };
}

describe("partsPressureFromSnapshot", () => {
  it("carries the state the server sent", () => {
    const [parts] = partsPressureFromSnapshot(snapshot([partsRow({ parts_to_delay_insert: 1000, state: "delaying" })]));

    expect(parts).toEqual({
      database: "default",
      table: "events",
      maxPartsInPartition: 1240,
      partsThreshold: 3000,
      netPartsPerMin: 3,
      etaMinutes: 586,
      state: "delaying",
    });
  });

  it("reads a snapshot stored before the delay threshold existed as not delaying", () => {
    const [parts] = partsPressureFromSnapshot(snapshot([partsRow()]));

    expect(parts.state).toBe("ok");
  });

  it("still sees an old snapshot's table at its reject threshold", () => {
    const [parts] = partsPressureFromSnapshot(snapshot([partsRow({ max_parts_in_partition: 3000 })]));

    expect(parts.state).toBe("rejecting");
  });

  it("returns nothing for a missing or failed metric", () => {
    expect(partsPressureFromSnapshot(undefined)).toEqual([]);
    expect(partsPressureFromSnapshot(snapshot([partsRow()], "boom"))).toEqual([]);
  });
});

describe("hiddenPartsPressureRows", () => {
  it("counts the tables the server left out", () => {
    const hidden: FleetConnectionSnapshot = { connectionId: "c1", capturedAt: 0, metrics: { parts_pressure: { data: [], error: null, hiddenRows: 3 } } };

    expect(hiddenPartsPressureRows(hidden)).toBe(3);
  });

  it("is zero when nothing was hidden or the metric is missing", () => {
    expect(hiddenPartsPressureRows(snapshot([partsRow()]))).toBe(0);
    expect(hiddenPartsPressureRows(undefined)).toBe(0);
  });
});

describe("summaryFromSnapshot", () => {
  const row = {
    server_memory_total_bytes: 100,
    server_memory_used_bytes: 25,
    server_cpu_percent: 1,
    active_queries: 0,
    long_running_queries: 0,
    long_running_merges: 0,
    open_mutations: 0,
    sick_replicas: 0,
    max_replica_lag_seconds: 42,
    max_lag_replica: "shop.orders.r1",
    uptime_seconds: 10,
    server_version: "25.8.1.1",
  };

  it("carries the replica name when the viewer may see it", () => {
    const summary = summaryFromSnapshot({ connectionId: "c1", capturedAt: 0, metrics: { summary: { data: [row], error: null } } });

    expect(summary).toMatchObject({ maxReplicaLagSeconds: 42, maxLagReplica: "shop.orders.r1", maxLagReplicaHidden: false });
  });

  it("keeps the lag and says the name was hidden", () => {
    const summary = summaryFromSnapshot({
      connectionId: "c1",
      capturedAt: 0,
      metrics: { summary: { data: [{ ...row, max_lag_replica: null, max_lag_replica_hidden: true }], error: null } },
    });

    expect(summary).toMatchObject({ maxReplicaLagSeconds: 42, maxLagReplica: "", maxLagReplicaHidden: true });
  });
});

describe("statement and error text the server left out", () => {
  const running = { query_id: "q1", user: "etl", query_preview: "", query_preview_hidden: true, elapsed_seconds: 12, memory_usage: 5 };
  const failed = { event_time_str: "2026-12-27 10:00:00", exception_code: 60, exception_preview: "", exception_preview_hidden: true, exception_name: "UNKNOWN_TABLE", user: "etl", query_id: "q2" };
  const snap: FleetConnectionSnapshot = {
    connectionId: "c1",
    capturedAt: 0,
    metrics: {
      longest_query: { data: [running], error: null },
      top_memory_query: { data: [running], error: null },
      last_exception: { data: [failed], error: null },
    },
  };

  it("carries the hidden flag of a running statement, and keeps who and how long", () => {
    expect(longestQueryFromSnapshot(snap)).toEqual({ queryId: "q1", user: "etl", queryPreview: "", queryPreviewHidden: true, elapsedSeconds: 12, memoryUsage: 5 });
    expect(topMemoryQueriesFromSnapshot(snap)[0].queryPreviewHidden).toBe(true);
  });

  it("carries the hidden flag and the error's name of an exception, on the card and in the feed", () => {
    expect(lastExceptionFromSnapshot(snap)).toMatchObject({ exceptionCode: 60, exceptionPreview: "", exceptionPreviewHidden: true, exceptionName: "UNKNOWN_TABLE", user: "etl" });
    expect(flattenFleetExceptions([snap], new Map([["c1", "lab"]]))[0]).toMatchObject({ connectionName: "lab", exceptionPreviewHidden: true, exceptionName: "UNKNOWN_TABLE" });
  });

  it("is not flagged for rows the server sent whole", () => {
    const whole: FleetConnectionSnapshot = {
      connectionId: "c1",
      capturedAt: 0,
      metrics: {
        longest_query: { data: [{ ...running, query_preview: "SELECT 1", query_preview_hidden: undefined }], error: null },
        last_exception: { data: [{ ...failed, exception_preview: "Code: 60", exception_preview_hidden: undefined, exception_name: undefined }], error: null },
      },
    };
    expect(longestQueryFromSnapshot(whole)).toMatchObject({ queryPreview: "SELECT 1", queryPreviewHidden: false });
    expect(lastExceptionFromSnapshot(whole)).toMatchObject({ exceptionPreview: "Code: 60", exceptionPreviewHidden: false, exceptionName: null });
  });
});
