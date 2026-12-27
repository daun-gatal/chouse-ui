/**
 * `/api/remediation` proposals for `kill_mutation`: the permission gate, the
 * connection and table checks, parameter validation and the stored statement.
 * Runs against a real in-memory RBAC database and real JWTs; no ClickHouse.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { sql } from "drizzle-orm";

import { errorHandler } from "../middleware/error";
import { closeDatabase } from "../rbac/db";
import { runMigrations } from "../rbac/db/migrations";
import { freshDatabase, rawRun } from "../rbac/db/migrationTestHarness";
import { generateAccessToken } from "../rbac/services/jwt";
import remediation from "./remediation";

const USER = "kill-mutation-user";
const CONNECTION = "conn-kill";
let app: Hono;

async function post(path: string, permissions: string[], body: unknown): Promise<Response> {
  const token = await generateAccessToken({ sub: USER, email: "k@test.local", username: "killer", roles: ["custom"], permissions, sessionId: "s1" });
  return app.request(path, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

function kill(overrides: Record<string, unknown> = {}): { connectionId: string; params: Record<string, unknown> } {
  return { connectionId: CONNECTION, params: { type: "kill_mutation", database: "shop", table: "orders", mutationId: "mutation_4.txt", ...overrides } };
}

beforeAll(async () => {
  process.env.RBAC_ENCRYPTION_KEY ||= "e2e0000000000000000000000000000000000000000000000000000000000000";
  process.env.RBAC_ENCRYPTION_SALT ||= "e2e1111111111111111111111111111111111111111111111111111111111111";
  await freshDatabase("sqlite");
  await runMigrations();
  await rawRun(sql`INSERT INTO rbac_users (id, email, username, password_hash, is_active, created_at, updated_at) VALUES (${USER}, 'k@test.local', 'killer', 'x', 1, unixepoch(), unixepoch())`);
  await rawRun(sql`INSERT INTO rbac_clickhouse_connections (id, name, host, port, username, password_encrypted, database, is_default, is_active, ssl_enabled, created_at, updated_at)
    VALUES (${CONNECTION}, 'kill', 'localhost', 8123, 'default', NULL, 'default', 0, 1, 0, unixepoch(), unixepoch())`);
  // The user may use the connection for database "shop" only.
  await rawRun(sql`INSERT INTO rbac_roles (id, name, display_name, is_system, is_default, priority, created_at, updated_at) VALUES ('role-k', 'killer', 'killer', 0, 0, 1, unixepoch(), unixepoch())`);
  await rawRun(sql`INSERT INTO rbac_user_roles (id, user_id, role_id, assigned_at) VALUES ('ur-k', ${USER}, 'role-k', unixepoch())`);
  await rawRun(sql`INSERT INTO rbac_data_access_policies (id, name, is_system, created_at, updated_at) VALUES ('pol-k', 'killer', 0, unixepoch(), unixepoch())`);
  await rawRun(sql`INSERT INTO rbac_data_access_policy_rules (id, policy_id, connection_id, database_pattern, table_pattern, is_allowed, priority, created_at, updated_at)
    VALUES ('rule-k', 'pol-k', ${CONNECTION}, 'shop', '*', 1, 0, unixepoch(), unixepoch())`);
  await rawRun(sql`INSERT INTO rbac_role_data_access_policies (id, role_id, policy_id, created_at) VALUES ('rdp-k', 'role-k', 'pol-k', unixepoch())`);
  app = new Hono();
  app.onError(errorHandler);
  app.route("/remediation", remediation);
});

afterAll(async () => {
  await closeDatabase();
});

describe("POST /remediation/actions kill_mutation", () => {
  it("refuses a caller without remediation:propose, approvers included", async () => {
    expect((await post("/remediation/actions", ["metrics:view"], kill())).status).toBe(403);
    expect((await post("/remediation/actions", ["remediation:approve", "remediation:approve_high"], kill())).status).toBe(403);
  });

  it("refuses a table the caller's data access rules do not cover, and another connection", async () => {
    expect((await post("/remediation/actions", ["remediation:propose"], kill({ database: "secret" }))).status).toBe(403);
    expect((await post("/remediation/actions", ["remediation:propose"], { ...kill(), connectionId: "conn-other" })).status).toBe(403);
  });

  it("refuses parameters that are not a plain table and a mutation id", async () => {
    for (const overrides of [{ mutationId: "x' OR 1=1" }, { mutationId: "" }, { table: "orders; DROP TABLE x" }, { cluster: "main" }]) {
      expect((await post("/remediation/actions", ["remediation:propose"], kill(overrides))).status).toBe(400);
    }
  });

  it("stores a high-impact proposal with the exact statement and no incident", async () => {
    const res = await post("/remediation/actions", ["remediation:propose"], kill());
    expect(res.status).toBe(201);
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(body.data).toMatchObject({
      type: "kill_mutation",
      status: "proposed",
      approvalClass: 2,
      windowOnly: false,
      rollbackSql: null,
      proposedBy: USER,
      proposedSource: "user",
      incidentId: null,
      notebookId: null,
      previewSql: "KILL MUTATION WHERE database = 'shop' AND table = 'orders' AND mutation_id = 'mutation_4.txt'",
    });
  });

  it("previews the same statement and lists the grants in the catalog", async () => {
    const preview = await post("/remediation/actions/preview", ["remediation:propose"], { params: kill().params });
    expect(preview.status).toBe(200);
    const built = (await preview.json()) as { data: { statements: string[]; approvalClass: number } };
    expect(built.data.statements).toEqual(["KILL MUTATION WHERE database = 'shop' AND table = 'orders' AND mutation_id = 'mutation_4.txt'"]);
    expect(built.data.approvalClass).toBe(2);
    const token = await generateAccessToken({ sub: USER, email: "k@test.local", username: "killer", roles: ["custom"], permissions: ["remediation:propose"], sessionId: "s1" });
    const catalog = (await (await app.request("/remediation/catalog", { headers: { Authorization: `Bearer ${token}` } })).json()) as { data: { types: Array<{ type: string; requiredGrants: string[] }> } };
    expect(catalog.data.types.find((t) => t.type === "kill_mutation")?.requiredGrants[0]).toContain("SELECT on system.mutations");
  });
});
