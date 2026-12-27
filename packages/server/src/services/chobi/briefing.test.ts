/**
 * Chobi's briefing (ADR 0025 §6): built only from routes the viewer could
 * call, grouped by connection, with nothing shown for connections the viewer
 * does not list.
 */

import { describe, expect, it } from "bun:test";

import { PERMISSIONS } from "../../rbac/schema/base";
import type { ActionApi } from "../ai/actions/types";
import { buildBriefing, type VisibleTables } from "./briefing";

const NOW = 1_800_000_000_000;

type Routes = Record<string, unknown | Error>;

function fakeApi(routes: Routes, calls: string[] = []): ActionApi {
  const respond = async <T>(path: string): Promise<T> => {
    calls.push(path);
    const value = routes[path];
    if (value instanceof Error) throw value;
    if (value === undefined) throw new Error(`unexpected ${path}`);
    return value as T;
  };
  return {
    get: (path) => respond(path),
    post: (path) => respond(path),
    put: (path) => respond(path),
    patch: (path) => respond(path),
    delete: (path) => respond(path),
  };
}

const base: Routes = {
  "/api/rbac/connections/my": [
    { id: "prod", name: "Production", metadata: { environment: "production" } },
    { id: "dev", name: "Dev", metadata: null },
  ],
  "/api/observe/incidents": {
    incidents: [
      { source: "data_health", id: "i1", connectionId: "prod", title: "orders is late", status: "open", severity: "critical", openedAt: NOW - 60_000, lastEventAt: NOW - 30_000, subject: "shop.orders", rootCause: { summary: "upstream job failed" } },
      { source: "observe", id: "i2", connectionId: "other", title: "not listed", status: "open", severity: "high", openedAt: NOW, lastEventAt: NOW, subject: null, rootCause: null },
    ],
  },
  "/api/scheduled-queries": {
    jobs: [
      { id: "j1", name: "rollup", kind: "sql_query", connectionId: "dev", enabled: true, lastRun: { status: "failed", error: "Code: 60", startedAt: NOW - 120_000, finishedAt: NOW - 100_000 } },
      { id: "j2", name: "check", kind: "data_health_check", connectionId: "dev", enabled: true, lastRun: { status: "failed", error: "x" } },
      { id: "j3", name: "paused", kind: "sql_query", connectionId: "dev", enabled: false, lastRun: { status: "failed" } },
      { id: "j4", name: "fine", kind: "sql_query", connectionId: "dev", enabled: true, lastRun: { status: "success" } },
    ],
  },
  "/api/fleet/snapshots": {
    workerEnabled: true,
    connections: [
      { connectionId: "prod", capturedAt: (NOW - 30_000) / 1000, metrics: { summary: { error: null } } },
      { connectionId: "dev", capturedAt: (NOW - 30_000) / 1000, metrics: { summary: { error: "Connection refused" } } },
    ],
  },
  "/api/ai-actions/inbox": {
    actions: [
      { id: "a1", title: "Run a scheduled job now", description: "run", status: "pending", tier: "t2", source: "held", origin: "mcp", connectionId: "dev", createdAt: NOW - 5_000, decidedAt: null, undoAvailable: false, canDecide: true, expiresAt: NOW + 60_000 },
      { id: "a2", title: "Drop a table", description: "drop", status: "pending", tier: "t3", source: "background", origin: "chat", connectionId: "prod", createdAt: NOW - 5_000, decidedAt: null, undoAvailable: false, canDecide: false, expiresAt: NOW + 60_000 },
    ],
  },
  "/api/ai-actions/activity": {
    actions: [
      { id: "b1", title: "Save a query", description: "save", status: "executed", tier: "t1", source: "chat", origin: "chat", connectionId: "dev", createdAt: NOW - 1_000, decidedAt: NOW - 1_000, undoAvailable: true, canDecide: false, expiresAt: NOW },
      { id: "b2", title: "Save a query", description: "save", status: "executed", tier: "t1", source: "chat", origin: "chat", connectionId: "dev", createdAt: NOW - 2 * 86_400_000, decidedAt: NOW - 2 * 86_400_000, undoAvailable: false, canDecide: false, expiresAt: NOW },
      { id: "b3", title: "Kill a query", description: "kill", status: "rejected", tier: "t2", source: "chat", origin: "chat", connectionId: "dev", createdAt: NOW - 1_000, decidedAt: NOW - 1_000, undoAvailable: false, canDecide: false, expiresAt: NOW },
    ],
  },
};

const everything = { id: "u1", permissions: [PERMISSIONS.OBSERVE_VIEW, PERMISSIONS.SCHEDULED_QUERIES_VIEW], superAdmin: false };

describe("buildBriefing", () => {
  it("groups what needs a look by connection, worst first", async () => {
    const briefing = await buildBriefing(fakeApi(base), everything, NOW);

    expect(briefing.connections.map((c) => [c.id, c.status, c.production])).toEqual([
      ["prod", "attention", true],
      ["dev", "unreachable", false],
    ]);
    expect(briefing.connections[0].items).toEqual([
      expect.objectContaining({ key: "incident:data_health:i1", kind: "incident", severity: "bad", detail: "upstream job failed", ref: { type: "incident", source: "data_health", id: "i1" } }),
    ]);
    // Unreachable first, then the failing job; Data Health checks and paused jobs are not repeated.
    expect(briefing.connections[1].items.map((i) => [i.kind, i.severity, i.title])).toEqual([
      ["connection", "bad", "Cannot reach the cluster"],
      ["schedule", "warn", "rollup failed"],
    ]);
  });

  it("never shows items for a connection the viewer does not list", async () => {
    const briefing = await buildBriefing(fakeApi(base), everything, NOW);
    const keys = briefing.connections.flatMap((c) => c.items.map((i) => i.key));
    expect(keys).not.toContain("incident:observe:i2");
    expect(briefing.general.map((i) => i.connectionId)).toEqual([null]);
  });

  it("counts only the approvals the viewer can answer, and today's AI changes", async () => {
    const briefing = await buildBriefing(fakeApi(base), everything, NOW);
    expect(briefing.general).toEqual([
      expect.objectContaining({ kind: "approval", title: "1 change waiting for your answer", detail: "1 agent paused until you confirm.", ref: { type: "action", id: "a1" } }),
    ]);
    expect(briefing.ai).toEqual({ changedToday: 1, undoable: 1 });
  });

  it("skips what the viewer may not see, and says so", async () => {
    const calls: string[] = [];
    const briefing = await buildBriefing(fakeApi(base, calls), { id: "u1", permissions: [], superAdmin: false }, NOW);
    expect(calls).not.toContain("/api/observe/incidents");
    expect(calls).not.toContain("/api/scheduled-queries");
    expect(briefing.unavailable).toEqual([
      "incidents (needs observe:view or data_health:view)",
      "scheduled queries (needs scheduled_queries:view)",
      "parts pressure (needs metrics:view:advanced)",
      "replication (needs cluster:view)",
    ]);
    expect(briefing.connections.find((c) => c.id === "prod")?.items).toEqual([]);
  });

  it("keeps going when a source fails", async () => {
    const briefing = await buildBriefing(fakeApi({ ...base, "/api/observe/incidents": new Error("boom"), "/api/fleet/snapshots": new Error("down") }), everything, NOW);
    expect(briefing.unavailable).toEqual(["incidents", "fleet health", "parts pressure (needs metrics:view:advanced)", "replication (needs cluster:view)"]);
    expect(briefing.connections.find((c) => c.id === "dev")?.items.map((i) => i.kind)).toEqual(["schedule"]);
  });

  it("notes stale fleet data without calling the cluster down", async () => {
    const stale = { ...base, "/api/fleet/snapshots": { workerEnabled: true, connections: [{ connectionId: "prod", capturedAt: (NOW - 3_600_000) / 1000, metrics: { summary: { error: null } } }] } };
    const briefing = await buildBriefing(fakeApi(stale), everything, NOW);
    expect(briefing.connections[0].status).toBe("attention");
    expect(briefing.connections[0].items.at(-1)).toMatchObject({ kind: "connection", severity: "info", title: "No fresh fleet data", detail: "Last snapshot 60 minutes ago.", at: NOW - 3_600_000 });
  });

  it("lists the viewer's own watches that are still running, quietly", async () => {
    const withWatches = {
      ...base,
      "/api/data-health": {
        promises: [
          { id: "w1", name: "Watch: shop.orders", connectionId: "prod", databaseName: "shop", tableName: "orders", ownerId: "u1", status: "healthy", expiresAt: NOW + 3_600_000 },
          { id: "w2", name: "Watch: shop.old", connectionId: "prod", databaseName: "shop", tableName: "old", ownerId: "u1", status: "healthy", expiresAt: NOW - 1 },
          { id: "w3", name: "Bob's watch", connectionId: "prod", databaseName: "shop", tableName: "x", ownerId: "bob", status: "healthy", expiresAt: NOW + 3_600_000 },
          { id: "p1", name: "orders promise", connectionId: "prod", databaseName: "shop", tableName: "orders", ownerId: "u1", status: "healthy", expiresAt: null },
        ],
      },
    };
    const briefing = await buildBriefing(fakeApi(withWatches), { ...everything, permissions: [...everything.permissions, PERMISSIONS.DATA_HEALTH_VIEW] }, NOW);
    const watches = briefing.connections.flatMap((c) => c.items).filter((i) => i.kind === "watch");
    expect(watches).toEqual([
      expect.objectContaining({ key: "watch:w1", severity: "info", title: "Watching shop.orders", detail: "Healthy so far", at: NOW + 3_600_000, ref: { type: "promise", id: "w1" } }),
    ]);
  });

  it("ignores fleet snapshots while the fleet poller is off", async () => {
    const off = { ...base, "/api/fleet/snapshots": { workerEnabled: false, connections: [{ connectionId: "dev", capturedAt: 1, metrics: { summary: { error: "old error" } } }] } };
    const briefing = await buildBriefing(fakeApi(off), everything, NOW);
    expect(briefing.connections.find((c) => c.id === "dev")?.status).toBe("attention");
    expect(briefing.connections.flatMap((c) => c.items).some((i) => i.kind === "connection")).toBe(false);
    expect(briefing.unavailable).toContain("fleet health (the fleet poller is off)");
  });
});

describe("buildBriefing fleet conditions", () => {
  const SECRET = "finance.salaries";
  const fleetOnly = { id: "u1", permissions: [PERMISSIONS.FLEET_VIEW], superAdmin: false };
  const monitoring = { id: "u1", permissions: [PERMISSIONS.FLEET_VIEW, PERMISSIONS.METRICS_VIEW_ADVANCED, PERMISSIONS.CLUSTER_VIEW], superAdmin: false };
  const everyTable: VisibleTables = async (_connectionId, _database, tables) => tables;

  function snapshot(connectionId: string, summary: Record<string, unknown>, parts: Record<string, unknown>[], ageMs = 30_000): Record<string, unknown> {
    return {
      connectionId,
      capturedAt: (NOW - ageMs) / 1000,
      metrics: { summary: { data: [summary], error: null }, parts_pressure: { data: parts, error: null } },
    };
  }

  const parts = [
    { database: "shop", table: "orders", max_parts_in_partition: 3100, parts_threshold: 3000, net_parts_per_min: 2, eta_minutes: 0 },
    { database: "finance", table: "salaries", max_parts_in_partition: 900, parts_threshold: 3000, parts_to_delay_insert: 1000, net_parts_per_min: 5, eta_minutes: 20 },
    { database: "shop", table: "calm", max_parts_in_partition: 10, parts_threshold: 3000, net_parts_per_min: 0, eta_minutes: -1 },
  ];
  const sick = { sick_replicas: 2, max_replica_lag_seconds: 400, max_lag_replica: "finance.salaries.r1", open_mutations: 7 };

  function routes(connections: Record<string, unknown>[]): Routes {
    return { ...base, "/api/fleet/snapshots": { workerEnabled: true, connections } };
  }

  it("lists replication and parts conditions with a link to the page that owns them", async () => {
    const briefing = await buildBriefing(fakeApi(routes([snapshot("prod", sick, parts)])), monitoring, NOW, everyTable);
    const items = briefing.connections.find((c) => c.id === "prod")?.items.filter((i) => i.kind === "fleet") ?? [];
    expect(items).toEqual([
      { key: "fleet:prod:replication", kind: "fleet", severity: "bad", title: "2 replicas lagging or read-only", detail: "Worst replica is 7 min behind.", at: NOW - 30_000, connectionId: "prod", ref: { type: "monitoring", view: "cluster" } },
      { key: "fleet:prod:parts:shop.orders", kind: "fleet", severity: "bad", title: "shop.orders is past its parts limit", detail: "3100 of 3000 parts in its largest partition; ClickHouse rejects inserts.", at: NOW - 30_000, connectionId: "prod", ref: { type: "monitoring", view: "parts_pressure" } },
      { key: "fleet:prod:parts:finance.salaries", kind: "fleet", severity: "warn", title: "finance.salaries reaches its parts limit in about 20 min", detail: "900 of 3000 parts in its largest partition, gaining 5.0 a minute.", at: NOW - 30_000, connectionId: "prod", ref: { type: "monitoring", view: "parts_pressure" } },
    ]);
    expect(briefing.connections.find((c) => c.id === "prod")?.status).toBe("attention");
    expect(briefing.unavailable).not.toContain("parts pressure (needs metrics:view:advanced)");
  });

  it("says when ClickHouse is delaying inserts into a table", async () => {
    const delayed = [{ database: "shop", table: "events", max_parts_in_partition: 1200, parts_threshold: 3000, parts_to_delay_insert: 1000, net_parts_per_min: 0, eta_minutes: -1, state: "delaying" }];
    const briefing = await buildBriefing(fakeApi(routes([snapshot("prod", {}, delayed)])), monitoring, NOW, everyTable);
    expect(briefing.connections.flatMap((c) => c.items).filter((i) => i.kind === "fleet")).toEqual([
      expect.objectContaining({ key: "fleet:prod:parts:shop.events", severity: "warn", title: "Inserts into shop.events are being delayed", detail: "1200 of 3000 parts in its largest partition, past the delay threshold of 1000." }),
    ]);
  });

  it("warns on replica lag past the degraded bound, and stays quiet below it", async () => {
    const briefing = await buildBriefing(fakeApi(routes([
      snapshot("prod", { sick_replicas: 0, max_replica_lag_seconds: 45 }, []),
      snapshot("dev", { sick_replicas: 0, max_replica_lag_seconds: 29 }, []),
    ])), monitoring, NOW, everyTable);
    expect(briefing.connections.flatMap((c) => c.items).filter((i) => i.kind === "fleet").map((i) => [i.connectionId, i.severity, i.title])).toEqual([["prod", "warn", "Replica lag 45 s"]]);
  });

  it("never treats open mutations alone as a condition", async () => {
    const briefing = await buildBriefing(fakeApi(routes([snapshot("prod", { sick_replicas: 0, max_replica_lag_seconds: 0, open_mutations: 500 }, [])])), monitoring, NOW, everyTable);
    expect(briefing.connections.flatMap((c) => c.items).filter((i) => i.kind === "fleet")).toEqual([]);
  });

  it("gives a viewer with fleet:view only no fleet condition and no table name", async () => {
    const asked: string[] = [];
    const briefing = await buildBriefing(fakeApi(routes([snapshot("prod", sick, parts)])), fleetOnly, NOW, async (_c, database, tables) => {
      asked.push(database);
      return tables;
    });
    expect(briefing.connections.flatMap((c) => c.items).filter((i) => i.kind === "fleet")).toEqual([]);
    expect(asked).toEqual([]);
    expect(JSON.stringify(briefing)).not.toContain("salaries");
    expect(JSON.stringify(briefing)).not.toContain("orders");
    expect(briefing.unavailable).toEqual(expect.arrayContaining(["parts pressure (needs metrics:view:advanced)", "replication (needs cluster:view)"]));
  });

  it("checks each condition against its own page's permission", async () => {
    const clusterOnly = await buildBriefing(fakeApi(routes([snapshot("prod", sick, parts)])), { ...fleetOnly, permissions: [PERMISSIONS.FLEET_VIEW, PERMISSIONS.CLUSTER_VIEW] }, NOW, everyTable);
    expect(clusterOnly.connections.flatMap((c) => c.items).filter((i) => i.kind === "fleet").map((i) => i.key)).toEqual(["fleet:prod:replication"]);
    expect(JSON.stringify(clusterOnly)).not.toContain(SECRET);

    // Basic metrics opens Monitoring › Metrics, but not its Parts pressure tab.
    const basicMetrics = await buildBriefing(fakeApi(routes([snapshot("prod", sick, parts)])), { ...fleetOnly, permissions: [PERMISSIONS.FLEET_VIEW, PERMISSIONS.METRICS_VIEW] }, NOW, everyTable);
    expect(basicMetrics.connections.flatMap((c) => c.items).filter((i) => i.kind === "fleet")).toEqual([]);

    const partsOnly = await buildBriefing(fakeApi(routes([snapshot("prod", sick, parts)])), { ...fleetOnly, permissions: [PERMISSIONS.METRICS_VIEW_ADVANCED] }, NOW, everyTable);
    expect(partsOnly.connections.flatMap((c) => c.items).filter((i) => i.kind === "fleet").map((i) => i.key)).toEqual(["fleet:prod:parts:shop.orders", "fleet:prod:parts:finance.salaries"]);
  });

  it("names only the tables the viewer's data access rules show, and never the lagging replica", async () => {
    const asked: Array<[string, string, string[]]> = [];
    const shopOnly: VisibleTables = async (connectionId, database, tables) => {
      asked.push([connectionId, database, tables]);
      return database === "shop" ? tables : [];
    };
    const briefing = await buildBriefing(fakeApi(routes([snapshot("prod", sick, parts)])), monitoring, NOW, shopOnly);
    expect(briefing.connections.flatMap((c) => c.items).filter((i) => i.kind === "fleet").map((i) => i.key)).toEqual(["fleet:prod:replication", "fleet:prod:parts:shop.orders"]);
    expect(JSON.stringify(briefing)).not.toContain("salaries");
    // Only tables past a threshold are asked about, on the connection they belong to.
    expect(asked).toEqual([["prod", "shop", ["orders"]], ["prod", "finance", ["salaries"]]]);
  });

  it("names no table when no rule is supplied or the rule cannot be read", async () => {
    const byDefault = await buildBriefing(fakeApi(routes([snapshot("prod", sick, parts)])), monitoring, NOW);
    expect(byDefault.connections.flatMap((c) => c.items).filter((i) => i.kind === "fleet").map((i) => i.key)).toEqual(["fleet:prod:replication"]);

    const broken = await buildBriefing(fakeApi(routes([snapshot("prod", sick, parts)])), monitoring, NOW, async () => {
      throw new Error("rules unavailable");
    });
    expect(JSON.stringify(broken)).not.toContain("orders");
    expect(broken.unavailable).toContain("parts pressure");
  });

  it("shows a super admin everything", async () => {
    const briefing = await buildBriefing(fakeApi(routes([snapshot("prod", sick, parts)])), { id: "root", permissions: [], superAdmin: true }, NOW, everyTable);
    expect(briefing.connections.flatMap((c) => c.items).filter((i) => i.kind === "fleet")).toHaveLength(3);
  });

  it("drops conditions on a connection the viewer does not list", async () => {
    const briefing = await buildBriefing(fakeApi(routes([snapshot("other", sick, parts)])), monitoring, NOW, everyTable);
    expect(JSON.stringify(briefing)).not.toContain("orders");
    expect(briefing.connections.every((c) => c.items.every((i) => i.kind !== "fleet"))).toBe(true);
  });

  it("reads nothing from a stale, failed or poller-off snapshot", async () => {
    const stale = await buildBriefing(fakeApi(routes([snapshot("prod", sick, parts, 3_600_000)])), monitoring, NOW, everyTable);
    expect(stale.connections.flatMap((c) => c.items).filter((i) => i.kind === "fleet")).toEqual([]);

    const failedParts = { connectionId: "prod", capturedAt: (NOW - 30_000) / 1000, metrics: { summary: { data: [{}], error: null }, parts_pressure: { data: parts, error: "Code: 60" } } };
    const failed = await buildBriefing(fakeApi(routes([failedParts])), monitoring, NOW, everyTable);
    expect(failed.connections.flatMap((c) => c.items).filter((i) => i.kind === "fleet")).toEqual([]);

    const off = await buildBriefing(fakeApi({ ...base, "/api/fleet/snapshots": { workerEnabled: false, connections: [snapshot("prod", sick, parts)] } }), monitoring, NOW, everyTable);
    expect(off.connections.flatMap((c) => c.items).filter((i) => i.kind === "fleet")).toEqual([]);
  });

  it("lists at most three tables per connection", async () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ database: "shop", table: `t${i}`, max_parts_in_partition: 3000 + i, parts_threshold: 3000, net_parts_per_min: 0, eta_minutes: -1 }));
    const briefing = await buildBriefing(fakeApi(routes([snapshot("prod", {}, many)])), monitoring, NOW, everyTable);
    expect(briefing.connections.flatMap((c) => c.items).filter((i) => i.kind === "fleet").map((i) => i.key)).toEqual(["fleet:prod:parts:shop.t7", "fleet:prod:parts:shop.t6", "fleet:prod:parts:shop.t5"]);
  });
});
