/**
 * GET /api/fleet/briefing: the Fleet page's "Needs attention" strip. Served on
 * fleet:view (no ai:chat), read as the caller, and never more than the caller
 * could open: a fleet condition needs its page's permission, a table name
 * needs the caller's data access rules to show it.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { sql } from "drizzle-orm";

import { closeDatabase } from "../rbac/db";
import { runMigrations } from "../rbac/db/migrations";
import * as h from "../rbac/db/migrationTestHarness";
import { generateAccessToken } from "../rbac/services/jwt";
import { errorHandler } from "../middleware/error";
import { registerInProcessApi } from "../services/ai/registry/inProcessApi";
import { resetBriefingCache } from "../services/chobi/briefingCache";
import chobi from "./chobi";
import fleet from "./fleet";

interface Item { key: string; kind: string; severity: string; title: string; ref: unknown }
interface Body { connections: Array<{ id: string; items: Item[] }>; unavailable: string[] }

const FLEET_ONLY = "fb-fleet-only";
const WITH_RULES = "fb-with-rules";
const NO_RULES = "fb-no-rules";
const ADMIN = "fb-admin";
const MONITORING = ["fleet:view", "metrics:view:advanced", "cluster:view"];
const reads: Array<{ path: string; auth: string | undefined }> = [];

async function token(sub: string, permissions: string[], roles: string[] = ["custom"]): Promise<string> {
  return generateAccessToken({ sub, email: `${sub}@test.local`, username: sub, roles, permissions, sessionId: "s1" });
}

function app(): Hono {
  const a = new Hono();
  a.onError(errorHandler);
  a.route("/fleet", fleet);
  a.route("/chobi", chobi);
  return a;
}

async function call(path: string, bearer: string): Promise<{ status: number; data: Body; text: string }> {
  const res = await app().request(path, { headers: { Authorization: `Bearer ${bearer}` } });
  const text = await res.text();
  const json: { data: Body } = JSON.parse(text);
  return { status: res.status, data: json.data, text };
}

function fleetItems(body: Body): string[] {
  return body.connections.flatMap((c) => c.items).filter((i) => i.kind === "fleet").map((i) => i.key);
}

beforeAll(async () => {
  await h.freshDatabase("sqlite");
  await runMigrations({ skipSeed: true });
  for (const id of [FLEET_ONLY, WITH_RULES, NO_RULES, ADMIN]) {
    await h.rawRun(sql`INSERT INTO rbac_users (id, email, username, password_hash, is_active, created_at, updated_at)
      VALUES (${id}, ${`${id}@test.local`}, ${id}, 'x', 1, unixepoch(), unixepoch())`);
  }
  await h.rawRun(sql`INSERT INTO rbac_clickhouse_connections (id, name, host, port, username, password_encrypted, database, is_default, is_active, ssl_enabled, created_at, updated_at)
    VALUES ('conn-1', 'lab', 'localhost', 8123, 'default', NULL, 'default', 0, 1, 0, unixepoch(), unixepoch())`);
  // One role may read database "shop" on conn-1; nobody here may read "finance".
  await h.rawRun(sql`INSERT INTO rbac_roles (id, name, display_name, is_system, is_default, priority, created_at, updated_at) VALUES ('fb-role', 'fb-team', 'fb-team', 0, 0, 1, unixepoch(), unixepoch())`);
  await h.rawRun(sql`INSERT INTO rbac_user_roles (id, user_id, role_id, assigned_at) VALUES ('fb-ur', ${WITH_RULES}, 'fb-role', unixepoch())`);
  await h.rawRun(sql`INSERT INTO rbac_data_access_policies (id, name, is_system, created_at, updated_at) VALUES ('fb-pol', 'fb-shop', 0, unixepoch(), unixepoch())`);
  await h.rawRun(sql`INSERT INTO rbac_data_access_policy_rules (id, policy_id, connection_id, database_pattern, table_pattern, is_allowed, priority, created_at, updated_at)
    VALUES ('fb-rule', 'fb-pol', 'conn-1', 'shop', '*', 1, 0, unixepoch(), unixepoch())`);
  await h.rawRun(sql`INSERT INTO rbac_role_data_access_policies (id, role_id, policy_id, created_at) VALUES ('fb-rdp', 'fb-role', 'fb-pol', unixepoch())`);

  const api = new Hono();
  api.get("/api/rbac/connections/my", (c) => {
    reads.push({ path: "/api/rbac/connections/my", auth: c.req.header("Authorization") });
    return c.json({ success: true, data: [{ id: "conn-1", name: "lab", metadata: null }] });
  });
  api.get("/api/fleet/snapshots", (c) => {
    reads.push({ path: "/api/fleet/snapshots", auth: c.req.header("Authorization") });
    return c.json({
      success: true,
      data: {
        workerEnabled: true,
        connections: [{
          connectionId: "conn-1",
          capturedAt: Math.floor(Date.now() / 1000),
          metrics: {
            summary: { data: [{ sick_replicas: 1, max_replica_lag_seconds: 90, max_lag_replica: "finance.salaries.r1", open_mutations: 4 }], error: null },
            parts_pressure: {
              data: [
                { database: "shop", table: "orders", max_parts_in_partition: 3100, parts_threshold: 3000, net_parts_per_min: 1, eta_minutes: 0 },
                { database: "finance", table: "salaries", max_parts_in_partition: 990, parts_threshold: 3000, parts_to_delay_insert: 1000, net_parts_per_min: 4, eta_minutes: 2.5 },
              ],
              error: null,
            },
          },
        }],
      },
    });
  });
  api.get("/api/ai-actions/inbox", (c) => c.json({ success: true, data: { actions: [] } }));
  api.get("/api/ai-actions/activity", (c) => c.json({ success: true, data: { actions: [] } }));
  registerInProcessApi(api);
}, 60_000);

afterAll(async () => {
  await closeDatabase();
});

beforeEach(() => {
  reads.length = 0;
  resetBriefingCache();
});

describe("GET /api/fleet/briefing", () => {
  it("needs fleet:view, not ai:chat", async () => {
    for (const permissions of [[], ["connections:view"], ["ai:chat"], ["doctor:view"]]) {
      const res = await app().request("/fleet/briefing", { headers: { Authorization: `Bearer ${await token(FLEET_ONLY, permissions)}` } });
      expect(res.status).toBe(403);
    }
    expect((await app().request("/fleet/briefing")).status).toBe(401);
    expect(reads).toEqual([]);

    const bearer = await token(FLEET_ONLY, ["fleet:view"]);
    const res = await call("/fleet/briefing", bearer);
    expect(res.status).toBe(200);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((r) => r.auth === `Bearer ${bearer}`)).toBe(true);
  });

  it("leaves the Chobi route on ai:chat", async () => {
    expect((await call("/chobi/briefing", await token(FLEET_ONLY, ["fleet:view"]))).status).toBe(403);
    expect((await call("/chobi/briefing", await token(FLEET_ONLY, ["ai:chat"]))).status).toBe(200);
  });

  it("gives a fleet:view-only viewer no fleet condition and no table name", async () => {
    const res = await call("/fleet/briefing", await token(FLEET_ONLY, ["fleet:view"]));
    expect(fleetItems(res.data)).toEqual([]);
    expect(res.text).not.toContain("orders");
    expect(res.text).not.toContain("salaries");
    expect(res.data.unavailable).toEqual(expect.arrayContaining(["parts pressure (needs metrics:view:advanced)", "replication (needs cluster:view)"]));
  });

  it("names only the tables a monitoring viewer's rules show", async () => {
    const res = await call("/fleet/briefing", await token(WITH_RULES, MONITORING));
    expect(fleetItems(res.data)).toEqual(["fleet:conn-1:replication", "fleet:conn-1:parts:shop.orders"]);
    expect(res.text).not.toContain("salaries");
  });

  it("names no table for a monitoring viewer with no data access rule", async () => {
    const res = await call("/fleet/briefing", await token(NO_RULES, MONITORING));
    expect(fleetItems(res.data)).toEqual(["fleet:conn-1:replication"]);
    expect(res.text).not.toContain("orders");
    expect(res.text).not.toContain("salaries");
  });

  it("shows an administrator every condition", async () => {
    const res = await call("/fleet/briefing", await token(ADMIN, MONITORING, ["admin"]));
    expect(fleetItems(res.data)).toEqual(["fleet:conn-1:replication", "fleet:conn-1:parts:shop.orders", "fleet:conn-1:parts:finance.salaries"]);
    expect(res.data.connections[0].items.find((i) => i.key === "fleet:conn-1:parts:shop.orders")).toMatchObject({ severity: "bad", ref: { type: "monitoring", view: "parts_pressure" } });
  });

  it("caches per viewer and permission set, shared with the Chobi route", async () => {
    const both = await token(WITH_RULES, [...MONITORING, "ai:chat"]);
    await call("/fleet/briefing", both);
    const first = reads.length;
    await call("/fleet/briefing", both);
    await call("/chobi/briefing", both);
    expect(reads.length).toBe(first);

    // Fewer permissions is another briefing, never the richer cached one.
    const fewer = await call("/fleet/briefing", await token(WITH_RULES, ["fleet:view"]));
    expect(reads.length).toBe(first * 2);
    expect(fleetItems(fewer.data)).toEqual([]);

    // Another user with the same permissions does not get this user's tables.
    const other = await call("/fleet/briefing", await token(NO_RULES, [...MONITORING, "ai:chat"]));
    expect(other.text).not.toContain("orders");

    await call("/fleet/briefing?fresh=1", both);
    expect(reads.length).toBe(first * 4);
  });
});
