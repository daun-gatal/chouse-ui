/**
 * Fleet snapshot routes and data access rules. Snapshots are collected by
 * CHouse itself, so every route that returns them shows a non-admin only the
 * tables their rules allow: the `parts_pressure` rows, and the replica named
 * beside the largest lag. Other people's statement and error text is shown
 * only with `query:history:view:all`. Numbers stay.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { sql } from "drizzle-orm";

import { closeDatabase } from "../rbac/db";
import { runMigrations } from "../rbac/db/migrations";
import * as h from "../rbac/db/migrationTestHarness";
import { generateAccessToken } from "../rbac/services/jwt";
import { errorHandler } from "../middleware/error";
import { setExecutorClientForTests } from "../services/chExecutor/executor";
import fleet from "./fleet";

type Row = Record<string, unknown>;
interface Metric { data: Row[]; error: string | null; hiddenRows?: number }
interface Snapshots { connections: Array<{ connectionId: string; metrics: Record<string, Metric> }> }
interface History { rows: Array<{ metric: string; data: Row[] }> }
interface BulkHistory { nodes: Array<{ connectionId: string; rows: Array<{ data: Row[] }> }> }

const ADMIN = "fs-admin";
const SHOP = "fs-shop";
const ELSEWHERE = "fs-elsewhere";
const NOBODY = "fs-nobody";
const NOW = Math.floor(Date.now() / 1000);

const PARTS = [
  { database: "shop", table: "orders", max_parts_in_partition: 3100, parts_threshold: 3000, net_parts_per_min: 1, eta_minutes: 0 },
  { database: "finance", table: "salaries", max_parts_in_partition: 990, parts_threshold: 3000, net_parts_per_min: 4, eta_minutes: 2.5 },
];
const summary = (replica: string | null): Row => ({ sick_replicas: 1, max_replica_lag_seconds: 90, max_lag_replica: replica, open_mutations: 4 });

const SECRET_SQL = "SELECT * FROM finance.salaries WHERE ssn = '078-05-1120'";
const LONGEST = [{ query_id: "q1", user: "etl", query_preview: SECRET_SQL, elapsed_seconds: 12, memory_usage: 2048 }];
const TOP_MEMORY = [
  { query_id: "q2", user: "bi", query_preview: "INSERT INTO finance.payouts SELECT * FROM s3('https://b/k', 'AKIAKEY', 'secretkey')", elapsed_seconds: 3, memory_usage: 9_000_000 },
  { query_id: "q1", user: "etl", query_preview: SECRET_SQL, elapsed_seconds: 12, memory_usage: 2048 },
];
const EXCEPTIONS = [
  { event_time_str: "2026-12-27 10:00:00", exception_code: 60, exception_preview: "Code: 60. DB::Exception: Unknown table expression identifier 'finance.bonuses' in scope SELECT * FROM finance.bonuses WHERE who = 'ceo'. (UNKNOWN_TABLE) (version 25.8.1.1 (official build))", user: "etl", query_id: "q9" },
  { event_time_str: "2026-12-27 09:59:00", exception_code: 241, exception_preview: "Code: 241. DB::Exception: Memory limit exceeded while executing SELECT * FROM finance.sal", user: "bi", query_id: "q8" },
];
/** A statement or an error text leaves a trace of these in a response that still carries one. */
const LEAKS = ["salaries", "078-05-1120", "secretkey", "AKIAKEY", "payouts", "bonuses", "ceo", "Memory limit exceeded"];

let grantAll = false;

async function token(sub: string, roles: string[] = ["custom"]): Promise<string> {
  const permissions = grantAll ? ["fleet:view", "query:history:view:all"] : ["fleet:view"];
  return generateAccessToken({ sub, email: `${sub}@test.local`, username: sub, roles, permissions, sessionId: "s1" });
}

/** Run `fn` with tokens that also hold `query:history:view:all`. */
async function withAllQueryText<T>(fn: () => Promise<T>): Promise<T> {
  grantAll = true;
  try {
    return await fn();
  } finally {
    grantAll = false;
  }
}

function app(): Hono {
  const a = new Hono();
  a.onError(errorHandler);
  a.route("/fleet", fleet);
  return a;
}

async function get<T>(path: string, sub: string, roles?: string[]): Promise<{ status: number; data: T; text: string }> {
  const res = await app().request(path, { headers: { Authorization: `Bearer ${await token(sub, roles)}` } });
  const text = await res.text();
  const json: { data: T } = JSON.parse(text);
  return { status: res.status, data: json.data, text };
}

const asAdmin = <T>(path: string): Promise<{ status: number; data: T; text: string }> => get<T>(path, ADMIN, ["super_admin"]);

async function store(metric: string, capturedAt: number, payload: unknown): Promise<void> {
  await h.rawRun(sql`INSERT INTO fleet_snapshots (connection_id, captured_at, metric, payload, error) VALUES ('conn-1', ${capturedAt}, ${metric}, ${JSON.stringify(payload)}, NULL)`);
}

async function allowDatabase(user: string, database: string): Promise<void> {
  await h.rawRun(sql`INSERT INTO rbac_roles (id, name, display_name, is_system, is_default, priority, created_at, updated_at) VALUES (${`r-${user}`}, ${`role-${user}`}, ${`role-${user}`}, 0, 0, 1, unixepoch(), unixepoch())`);
  await h.rawRun(sql`INSERT INTO rbac_user_roles (id, user_id, role_id, assigned_at) VALUES (${`ur-${user}`}, ${user}, ${`r-${user}`}, unixepoch())`);
  await h.rawRun(sql`INSERT INTO rbac_data_access_policies (id, name, is_system, created_at, updated_at) VALUES (${`p-${user}`}, ${`pol-${user}`}, 0, unixepoch(), unixepoch())`);
  await h.rawRun(sql`INSERT INTO rbac_data_access_policy_rules (id, policy_id, connection_id, database_pattern, table_pattern, is_allowed, priority, created_at, updated_at)
    VALUES (${`rule-${user}`}, ${`p-${user}`}, 'conn-1', ${database}, '*', 1, 0, unixepoch(), unixepoch())`);
  await h.rawRun(sql`INSERT INTO rbac_role_data_access_policies (id, role_id, policy_id, created_at) VALUES (${`rdp-${user}`}, ${`r-${user}`}, ${`p-${user}`}, unixepoch())`);
}

beforeAll(async () => {
  await h.freshDatabase("sqlite");
  await runMigrations({ skipSeed: true });
  for (const id of [ADMIN, SHOP, ELSEWHERE, NOBODY]) {
    await h.rawRun(sql`INSERT INTO rbac_users (id, email, username, password_hash, is_active, created_at, updated_at)
      VALUES (${id}, ${`${id}@test.local`}, ${id}, 'x', 1, unixepoch(), unixepoch())`);
  }
  await h.rawRun(sql`INSERT INTO rbac_clickhouse_connections (id, name, host, port, username, password_encrypted, database, is_default, is_active, ssl_enabled, created_at, updated_at)
    VALUES ('conn-1', 'lab', 'localhost', 8123, 'default', NULL, 'default', 0, 1, 0, unixepoch(), unixepoch())`);
  // SHOP may read database "shop"; ELSEWHERE reaches the connection through a rule for a database no snapshot names; NOBODY has no rule.
  await allowDatabase(SHOP, "shop");
  await allowDatabase(ELSEWHERE, "scratch");

  // History, oldest first: the worst replica was a shop table, then one whose name cannot be split, then a finance table.
  await store("summary", NOW - 120, [summary("shop.orders.r1")]);
  await store("summary", NOW - 60, [summary("my.db.events.r1")]);
  await store("summary", NOW - 30, [summary("finance.salaries.r1")]);
  await store("parts_pressure", NOW - 30, PARTS);
  await store("longest_query", NOW - 30, LONGEST);
  await store("top_memory_query", NOW - 30, TOP_MEMORY);
  await store("last_exception", NOW - 30, EXCEPTIONS);
}, 60_000);

afterAll(async () => {
  setExecutorClientForTests(null);
  await closeDatabase();
});

describe("GET /api/fleet/snapshots", () => {
  it("shows an administrator every table and the lagging replica", async () => {
    const res = await asAdmin<Snapshots>("/fleet/snapshots");
    expect(res.status).toBe(200);
    const metrics = res.data.connections[0].metrics;
    expect(metrics.parts_pressure.data).toEqual(PARTS);
    expect(metrics.parts_pressure.hiddenRows).toBeUndefined();
    expect(metrics.summary.data).toEqual([summary("finance.salaries.r1")]);
  });

  it("shows a restricted viewer only the tables their rules allow, and keeps the numbers", async () => {
    const res = await get<Snapshots>("/fleet/snapshots", SHOP);
    const metrics = res.data.connections[0].metrics;
    expect(metrics.parts_pressure).toEqual({ data: [PARTS[0]], error: null, hiddenRows: 1 });
    expect(metrics.summary.data).toEqual([{ ...summary(null), max_lag_replica_hidden: true }]);
    expect(res.text).not.toContain("salaries");
    expect(res.text).not.toContain("finance");
  });

  it("shows an administrator the running statements and the error text", async () => {
    const metrics = (await asAdmin<Snapshots>("/fleet/snapshots")).data.connections[0].metrics;
    expect(metrics.longest_query.data).toEqual(LONGEST);
    expect(metrics.top_memory_query.data).toEqual(TOP_MEMORY);
    expect(metrics.last_exception.data).toEqual(EXCEPTIONS);
  });

  it("blanks other people's statements and error text for a viewer without query:history:view:all, and keeps the rest", async () => {
    const res = await get<Snapshots>("/fleet/snapshots", SHOP);
    const metrics = res.data.connections[0].metrics;
    expect(metrics.longest_query.data).toEqual([{ query_id: "q1", user: "etl", query_preview: "", query_preview_hidden: true, elapsed_seconds: 12, memory_usage: 2048 }]);
    expect(metrics.top_memory_query.data).toEqual(TOP_MEMORY.map((row) => ({ ...row, query_preview: "", query_preview_hidden: true })));
    expect(metrics.last_exception.data).toEqual([
      { event_time_str: "2026-12-27 10:00:00", exception_code: 60, exception_preview: "", exception_preview_hidden: true, exception_name: "UNKNOWN_TABLE", user: "etl", query_id: "q9" },
      { event_time_str: "2026-12-27 09:59:00", exception_code: 241, exception_preview: "", exception_preview_hidden: true, user: "bi", query_id: "q8" },
    ]);
    for (const leak of LEAKS) expect(res.text).not.toContain(leak);
  });

  it("shows them to a viewer who holds query:history:view:all, whose table rules still apply", async () => {
    const res = await withAllQueryText(() => get<Snapshots>("/fleet/snapshots", SHOP));
    const metrics = res.data.connections[0].metrics;
    expect(metrics.longest_query.data).toEqual(LONGEST);
    expect(metrics.top_memory_query.data).toEqual(TOP_MEMORY);
    expect(metrics.last_exception.data).toEqual(EXCEPTIONS);
    expect(metrics.parts_pressure).toEqual({ data: [PARTS[0]], error: null, hiddenRows: 1 });
  });

  it("shows a viewer whose rules allow none of the tables no table at all", async () => {
    const res = await get<Snapshots>("/fleet/snapshots", ELSEWHERE);
    const metrics = res.data.connections[0].metrics;
    expect(metrics.parts_pressure).toEqual({ data: [], error: null, hiddenRows: 2 });
    expect(metrics.summary.data[0]).toMatchObject({ max_lag_replica: null, max_lag_replica_hidden: true, max_replica_lag_seconds: 90, sick_replicas: 1 });
    for (const name of ["orders", "salaries", "shop", "finance"]) expect(res.text).not.toContain(name);
  });

  it("gives a viewer with no data access rule no connection, so no snapshot", async () => {
    const res = await get<Snapshots>("/fleet/snapshots", NOBODY);
    expect(res.status).toBe(200);
    expect(res.data.connections).toEqual([]);
  });
});

describe("fleet snapshot history", () => {
  const replicas = (rows: Array<{ data: Row[] }>): unknown[] => rows.map((r) => r.data[0]?.max_lag_replica);

  it("shows an administrator the stored history as it is", async () => {
    const one = await asAdmin<History>("/fleet/snapshots/conn-1/history?metric=summary");
    expect(replicas(one.data.rows)).toEqual(["shop.orders.r1", "my.db.events.r1", "finance.salaries.r1"]);
    const bulk = await asAdmin<BulkHistory>("/fleet/history?metric=parts_pressure");
    expect(bulk.data.nodes[0].rows[0].data).toEqual(PARTS);
  });

  it("names a replica to a restricted viewer only when its table is allowed and the name splits cleanly", async () => {
    const one = await get<History>("/fleet/snapshots/conn-1/history?metric=summary", SHOP);
    expect(replicas(one.data.rows)).toEqual(["shop.orders.r1", null, null]);
    expect(one.data.rows[0].data[0].max_lag_replica_hidden).toBeUndefined();
    expect(one.data.rows[1].data[0]).toMatchObject({ max_lag_replica_hidden: true, max_replica_lag_seconds: 90 });
    const bulk = await get<BulkHistory>("/fleet/history?metric=summary", SHOP);
    expect(replicas(bulk.data.nodes[0].rows)).toEqual(["shop.orders.r1", null, null]);
  });

  it("filters parts pressure rows in both history routes", async () => {
    const all = await get<History>("/fleet/snapshots/conn-1/history", SHOP);
    expect(all.data.rows.find((r) => r.metric === "parts_pressure")?.data).toEqual([PARTS[0]]);
    expect(all.text).not.toContain("salaries");
    const bulk = await get<BulkHistory>("/fleet/history?metric=parts_pressure", ELSEWHERE);
    expect(bulk.data.nodes[0].rows[0].data).toEqual([]);
    expect(bulk.text).not.toContain("orders");
  });
});

describe("statement and error text in fleet snapshot history", () => {
  it("is blanked in both history routes without query:history:view:all", async () => {
    for (const metric of ["longest_query", "top_memory_query", "last_exception"]) {
      const one = await get<History>(`/fleet/snapshots/conn-1/history?metric=${metric}`, SHOP);
      const bulk = await get<BulkHistory>(`/fleet/history?metric=${metric}`, SHOP);
      for (const text of [one.text, bulk.text]) for (const leak of LEAKS) expect(text).not.toContain(leak);
      const flag = metric === "last_exception" ? "exception_preview_hidden" : "query_preview_hidden";
      expect(one.data.rows[0].data[0][flag]).toBe(true);
      expect(bulk.data.nodes[0].rows[0].data[0][flag]).toBe(true);
    }
    const everything = await get<History>("/fleet/snapshots/conn-1/history", SHOP);
    for (const leak of LEAKS) expect(everything.text).not.toContain(leak);
  });

  it("is shown as stored with the permission, and to an administrator", async () => {
    const one = await withAllQueryText(() => get<History>("/fleet/snapshots/conn-1/history?metric=longest_query", SHOP));
    expect(one.data.rows[0].data).toEqual(LONGEST);
    const bulk = await asAdmin<BulkHistory>("/fleet/history?metric=last_exception");
    expect(bulk.data.nodes[0].rows[0].data).toEqual(EXCEPTIONS);
  });
});

describe("POST /api/fleet/query", () => {
  const live = async (sub: string, metric: string, roles?: string[]): Promise<{ data: Row[]; rows: number; hiddenRows?: number }> => {
    const res = await app().request("/fleet/query", {
      method: "POST",
      headers: { Authorization: `Bearer ${await token(sub, roles)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ connectionId: "conn-1", metric }),
    });
    const json: { success: boolean; data: { data: Row[]; rows: number; hiddenRows?: number } } = await res.json();
    expect(json.success).toBe(true);
    return json.data;
  };

  beforeAll(() => {
    setExecutorClientForTests(() => ({
      query: async ({ query }: { query: string }) => ({
        query_id: "q",
        json: async () => {
          if (query.includes("max_lag_replica")) return { meta: [], data: [summary("finance.salaries.r1")], rows: 1 };
          if (query.includes("exception_preview")) return { meta: [], data: EXCEPTIONS, rows: EXCEPTIONS.length };
          if (query.includes("ORDER BY memory_usage DESC")) return { meta: [], data: TOP_MEMORY, rows: TOP_MEMORY.length };
          if (query.includes("query_preview")) return { meta: [], data: LONGEST, rows: LONGEST.length };
          return { meta: [], data: PARTS, rows: PARTS.length };
        },
      }),
    }));
  });

  it("returns a live read to an administrator as ClickHouse gave it", async () => {
    const parts = await live(ADMIN, "parts_pressure", ["super_admin"]);
    expect(parts.data).toEqual(PARTS);
    expect(parts.rows).toBe(2);
    expect(parts.hiddenRows).toBeUndefined();
    expect((await live(ADMIN, "summary", ["super_admin"])).data[0].max_lag_replica).toBe("finance.salaries.r1");
  });

  it("filters a live read for a restricted viewer the same way as a stored one", async () => {
    const parts = await live(SHOP, "parts_pressure");
    expect(parts).toMatchObject({ data: [PARTS[0]], rows: 1, hiddenRows: 1 });
    expect((await live(SHOP, "summary")).data[0]).toMatchObject({ max_lag_replica: null, max_lag_replica_hidden: true, max_replica_lag_seconds: 90 });
    expect((await live(ELSEWHERE, "parts_pressure")).data).toEqual([]);
  });

  it("blanks statements and error text of a live read without query:history:view:all", async () => {
    expect((await live(SHOP, "longest_query")).data).toEqual([{ ...LONGEST[0], query_preview: "", query_preview_hidden: true }]);
    expect((await live(SHOP, "top_memory_query")).data.map((row) => row.query_preview)).toEqual(["", ""]);
    const exceptions = await live(SHOP, "last_exception");
    expect(exceptions.rows).toBe(2);
    expect(exceptions.data[0]).toMatchObject({ exception_code: 60, exception_preview: "", exception_preview_hidden: true, exception_name: "UNKNOWN_TABLE", user: "etl" });
    for (const leak of LEAKS) expect(JSON.stringify(exceptions.data)).not.toContain(leak);
  });

  it("returns them as read with the permission, and to an administrator", async () => {
    expect((await withAllQueryText(() => live(SHOP, "longest_query"))).data).toEqual(LONGEST);
    expect((await live(ADMIN, "last_exception", ["super_admin"])).data).toEqual(EXCEPTIONS);
  });
});
