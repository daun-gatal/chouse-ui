/**
 * Tests for Live Queries routes
 */

import { describe, it, expect, mock, beforeEach, afterAll } from "bun:test";
import { Hono } from "hono";

const mockExecuteQuery = mock();
const mockClose = mock();
const mockPing = mock();

class MockClickHouseService {
    executeQuery = mockExecuteQuery;
    // The route's own reads of system.processes and its KILL go through the monitoring handle.
    executeSystemQuery = mockExecuteQuery;
    close = mockClose;
    ping = mockPing;
}

mock.module("../services/clickhouse", () => ({
    ClickHouseService: MockClickHouseService,
}));

// ADR 0010: connection resolution is shared middleware, not a pod-local session
// lookup. The permission gate in liveQueriesAuthMiddleware still runs for real;
// only the resolution step is stubbed.
mock.module("../middleware/connectionContext", () => ({
    CONNECTION_ID_HEADER: "X-Connection-Id",
    CONNECTION_ID_COOKIE: "ch_connection",
    connectionContextMiddleware: async (c: any, next: any) => {
        c.set("service", new MockClickHouseService());
        c.set("rbacConnectionId", "conn1");
        await next();
    },
}));

const mockGetUserConnections = mock();
const mockGetConnectionWithPassword = mock();

mock.module("../rbac/services/connections", () => ({
    getUserConnections: mockGetUserConnections,
    getConnectionWithPassword: mockGetConnectionWithPassword,
    listConnections: mock(() => Promise.resolve({ connections: [] })),
}));

const mockUserHasPermission = mock();
const mockAuditLog = mock(() => Promise.resolve());

mock.module("../rbac/services/rbac", () => ({
    userHasPermission: mockUserHasPermission,
    createAuditLog: mock(() => Promise.resolve()),
    createAuditLogWithContext: mockAuditLog,
    getUserById: mock((id: string) => {
        if (id === "user1") return Promise.resolve({ username: "alice" });
        if (id === "user2") return Promise.resolve({ username: "bob" });
        return Promise.resolve(null);
    }),
}));

// Helper to create middleware mock with configurable permissions
let mockRbacConfig = {
    userId: "user1",
    roles: ["admin"],
    permissions: ["live_queries:view", "live_queries:kill", "live_queries:kill_all"],
    isRbacAdmin: false,
};

mock.module("../middleware/dataAccess", () => ({
    optionalRbacMiddleware: mock(async (c: any, next: () => Promise<void>) => {
        if (c.req.header("Authorization")) {
            c.set("rbacUserId", mockRbacConfig.userId);
            c.set("rbacRoles", mockRbacConfig.roles);
            c.set("rbacPermissions", mockRbacConfig.permissions);
            c.set("isRbacAdmin", mockRbacConfig.isRbacAdmin);
        }
        await next();
    }),
}));

mock.module("../rbac/middleware/rbacAuth", () => ({
    getClientIp: mock(() => "127.0.0.1"),
}));

import liveQueriesRoutes, { killGrantError } from "./live-queries";
import { classifiedAppError, classifyClickHouseError } from "../services/chExecutor/errors";
import { errorHandler } from "../middleware/error";

describe("Live Queries Routes", () => {
    let app: Hono;

    beforeEach(() => {
        app = new Hono();
        app.onError(errorHandler);
        app.route("/live-queries", liveQueriesRoutes);

        mockExecuteQuery.mockReset();
        mockAuditLog.mockClear();
        mockClose.mockClear();
        mockPing.mockResolvedValue(true);
        mockUserHasPermission.mockResolvedValue(false);

        // Reset to admin defaults
        mockRbacConfig = {
            userId: "user1",
            roles: ["admin"],
            permissions: ["live_queries:view", "live_queries:kill", "live_queries:kill_all"],
            isRbacAdmin: false,
        };
    });

    afterAll(() => {
        mock.restore();
    });

    describe("GET /live-queries", () => {
        it("should return running queries from system.processes", async () => {
            mockExecuteQuery.mockResolvedValueOnce({
                data: [
                    {
                        query_id: "query-123",
                        user: "default",
                        query: "SELECT 1",
                        elapsed_seconds: 5,
                        read_rows: 100,
                        read_bytes: 1024,
                        memory_usage: 4096,
                        is_initial_query: 1,
                        client_name: "client",
                        log_comment_json: JSON.stringify({ rbac_user_id: "user1" }),
                    },
                ],
                meta: [],
                statistics: {},
                rows: 1,
            });

            const res = await app.request("/live-queries", {
                method: "GET",
                headers: {
                    Authorization: "Bearer token",
                    "X-Connection-Id": "conn1",
                    "X-Requested-With": "XMLHttpRequest",
                },
            });

            expect(res.status).toBe(200);
            const body = await res.json();
            expect(body.success).toBe(true);
            expect(body.data).toHaveProperty("queries");
            expect(body.data).toHaveProperty("total");
            expect(body.data.queries).toHaveLength(1);
            expect(body.data.queries[0].query_id).toBe("query-123");
            expect(body.data.queries[0].query).toBe("SELECT 1");
            expect(body.data.queries[0].rbac_user).toBe("alice");
            expect(body.data.total).toBe(1);
        });

        it("should return empty list when no running queries", async () => {
            mockExecuteQuery.mockResolvedValueOnce({ data: [], meta: [], statistics: {}, rows: 0 });

            const res = await app.request("/live-queries", {
                method: "GET",
                headers: {
                    Authorization: "Bearer token",
                    "X-Connection-Id": "conn1",
                    "X-Requested-With": "XMLHttpRequest",
                },
            });

            expect(res.status).toBe(200);
            const body = await res.json();
            expect(body.data.queries).toEqual([]);
            expect(body.data.total).toBe(0);
        });

        it("should show all queries for admin users with kill_all permission", async () => {
            mockExecuteQuery.mockResolvedValueOnce({
                data: [
                    {
                        query_id: "query-admin",
                        user: "default",
                        query: "SELECT * FROM admin_table",
                        elapsed_seconds: 10,
                        read_rows: 1000,
                        read_bytes: 2048,
                        memory_usage: 8192,
                        is_initial_query: 1,
                        client_name: "client",
                        log_comment_json: JSON.stringify({ rbac_user_id: "user2" }),
                    },
                    {
                        query_id: "query-own",
                        user: "default",
                        query: "SELECT 1",
                        elapsed_seconds: 5,
                        read_rows: 100,
                        read_bytes: 1024,
                        memory_usage: 4096,
                        is_initial_query: 1,
                        client_name: "client",
                        log_comment_json: JSON.stringify({ rbac_user_id: "user1" }),
                    },
                ],
                meta: [],
                statistics: {},
                rows: 2,
            });

            const res = await app.request("/live-queries", {
                method: "GET",
                headers: {
                    Authorization: "Bearer token",
                    "X-Connection-Id": "conn1",
                    "X-Requested-With": "XMLHttpRequest",
                },
            });

            expect(res.status).toBe(200);
            const body = await res.json();
            // Admin with kill_all should see all queries
            expect(body.data.queries).toHaveLength(2);
            expect(body.data.total).toBe(2);
        });

        it("should only show own queries for non-admin users without kill_all", async () => {
            // Set up as non-admin user without kill_all
            mockRbacConfig = {
                userId: "user1",
                roles: ["developer"],
                permissions: ["live_queries:view", "live_queries:kill"],
                isRbacAdmin: false,
            };

            mockExecuteQuery.mockResolvedValueOnce({
                data: [
                    {
                        query_id: "query-admin",
                        user: "default",
                        query: "SELECT * FROM admin_table",
                        elapsed_seconds: 10,
                        read_rows: 1000,
                        read_bytes: 2048,
                        memory_usage: 8192,
                        is_initial_query: 1,
                        client_name: "client",
                        log_comment_json: JSON.stringify({ rbac_user_id: "user2" }),
                    },
                    {
                        query_id: "query-own",
                        user: "default",
                        query: "SELECT 1",
                        elapsed_seconds: 5,
                        read_rows: 100,
                        read_bytes: 1024,
                        memory_usage: 4096,
                        is_initial_query: 1,
                        client_name: "client",
                        log_comment_json: JSON.stringify({ rbac_user_id: "user1" }),
                    },
                ],
                meta: [],
                statistics: {},
                rows: 2,
            });

            const res = await app.request("/live-queries", {
                method: "GET",
                headers: {
                    Authorization: "Bearer token",
                    "X-Connection-Id": "conn1",
                    "X-Requested-With": "XMLHttpRequest",
                },
            });

            expect(res.status).toBe(200);
            const body = await res.json();
            // Non-admin should only see their own query
            expect(body.data.queries).toHaveLength(1);
            expect(body.data.queries[0].query_id).toBe("query-own");
            expect(body.data.queries[0].rbac_user).toBe("alice");
            expect(body.data.total).toBe(1);
        });
    });

    describe("POST /live-queries/kill", () => {
        const killRequest = (queryId: string): Promise<Response> => app.request("/live-queries/kill", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: "Bearer token", "X-Connection-Id": "conn1", "X-Requested-With": "XMLHttpRequest" },
            body: JSON.stringify({ queryId }),
        });

        it("should kill query and return success", async () => {
            mockExecuteQuery
                .mockResolvedValueOnce({
                    data: [
                        {
                            query_id: "query-456",
                            user: "default",
                            query: "SELECT sleep(10)",
                            elapsed_seconds: 2,
                            log_comment_json: JSON.stringify({ rbac_user_id: "user1" }),
                        },
                    ],
                    meta: [],
                    statistics: {},
                    rows: 1,
                })
                .mockResolvedValueOnce({ data: [], meta: [], statistics: {}, rows: 0 });

            const res = await app.request("/live-queries/kill", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: "Bearer token",
                    "X-Connection-Id": "conn1",
                    "X-Requested-With": "XMLHttpRequest",
                },
                body: JSON.stringify({ queryId: "query-456" }),
            });

            expect(res.status).toBe(200);
            const body = await res.json();
            expect(body.success).toBe(true);
            expect(body.data.message).toContain("killed");
            expect(body.data.queryId).toBe("query-456");
            expect(mockExecuteQuery).toHaveBeenCalledTimes(2); // check + KILL QUERY
        });

        it("quotes the query id as a single string literal", async () => {
            mockExecuteQuery.mockResolvedValue({ data: [], meta: [], statistics: {}, rows: 0 });

            await app.request("/live-queries/kill", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: "Bearer token",
                    "X-Connection-Id": "conn1",
                    "X-Requested-With": "XMLHttpRequest",
                },
                body: JSON.stringify({ queryId: "q\\' x" }),
            });

            expect(mockExecuteQuery).toHaveBeenCalled();
            for (const [sql] of mockExecuteQuery.mock.calls) {
                expect(sql).toContain("'q\\\\\\' x'");
            }
        });

        it("stops the caller's own statement by the id the editor sent, and looks nowhere else", async () => {
            mockRbacConfig = { userId: "user1", roles: ["developer"], permissions: ["live_queries:view", "live_queries:kill"], isRbacAdmin: false };
            mockExecuteQuery.mockResolvedValueOnce({
                data: [{ query_id: "chouse:p:user1:tab-42", user: "default", query: "SELECT sleep(10)", elapsed_seconds: 2, log_comment_json: JSON.stringify({ rbac_user_id: "user1" }) }],
                meta: [], statistics: {}, rows: 1,
            });

            const res = await killRequest("tab-42");

            expect(res.status).toBe(200);
            const [lookup] = mockExecuteQuery.mock.calls[0];
            expect(lookup).toContain("query_id IN ('tab-42', 'chouse:p:user1:tab-42')");
            const [kill] = mockExecuteQuery.mock.calls[mockExecuteQuery.mock.calls.length - 1];
            expect(kill).toContain("KILL QUERY WHERE query_id = 'chouse:p:user1:tab-42'");
        });

        it("does not rebuild an id for a value that already names an account", async () => {
            mockRbacConfig = { userId: "user1", roles: ["developer"], permissions: ["live_queries:view", "live_queries:kill"], isRbacAdmin: false };
            mockExecuteQuery.mockResolvedValueOnce({ data: [], meta: [], statistics: {}, rows: 0 });

            const res = await killRequest("chouse:p:user2:tab-42");

            expect(res.status).toBe(404);
            const [lookup] = mockExecuteQuery.mock.calls[0];
            expect(lookup).toContain("query_id IN ('chouse:p:user2:tab-42')");
        });

        it("should reject when queryId is missing", async () => {
            const res = await app.request("/live-queries/kill", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: "Bearer token",
                    "X-Connection-Id": "conn1",
                    "X-Requested-With": "XMLHttpRequest",
                },
                body: JSON.stringify({}),
            });

            expect(res.status).toBe(400);
        });

        it("should reject non-admin killing another user's query", async () => {
            // Set up as non-admin user with only kill (not kill_all)
            mockRbacConfig = {
                userId: "user1",
                roles: ["developer"],
                permissions: ["live_queries:view", "live_queries:kill"],
                isRbacAdmin: false,
            };

            // Query belongs to user2, not user1
            mockExecuteQuery.mockResolvedValueOnce({
                data: [
                    {
                        query_id: "query-789",
                        user: "default",
                        query: "SELECT sleep(10)",
                        elapsed_seconds: 2,
                        log_comment_json: JSON.stringify({ rbac_user_id: "user2" }),
                    },
                ],
                meta: [],
                statistics: {},
                rows: 1,
            });

            const res = await app.request("/live-queries/kill", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: "Bearer token",
                    "X-Connection-Id": "conn1",
                    "X-Requested-With": "XMLHttpRequest",
                },
                body: JSON.stringify({ queryId: "query-789" }),
            });

            expect(res.status).toBe(403);
            const body = await res.json();
            expect(body.error.message).toContain("own queries");
        });

        it("refuses when the owner cannot be confirmed: the query is not in system.processes", async () => {
            mockRbacConfig = { userId: "user1", roles: ["developer"], permissions: ["live_queries:view", "live_queries:kill"], isRbacAdmin: false };
            mockExecuteQuery.mockResolvedValueOnce({ data: [], meta: [], statistics: {}, rows: 0 });

            const res = await killRequest("query-gone");

            expect(res.status).toBe(404);
            expect(mockExecuteQuery).toHaveBeenCalledTimes(1);
            expect(mockExecuteQuery.mock.calls.some(([sql]) => String(sql).includes("KILL QUERY"))).toBe(false);
        });

        it("refuses when the owner cannot be confirmed: the lookup itself fails", async () => {
            mockRbacConfig = { userId: "user1", roles: ["developer"], permissions: ["live_queries:view", "live_queries:kill"], isRbacAdmin: false };
            mockExecuteQuery.mockRejectedValueOnce(new Error("system.processes unavailable"));

            const res = await killRequest("query-unknown");

            expect(res.status).toBe(404);
            expect(mockExecuteQuery.mock.calls.some(([sql]) => String(sql).includes("KILL QUERY"))).toBe(false);
        });

        it("refuses a query with no recorded owner for a caller without kill_all", async () => {
            mockRbacConfig = { userId: "user1", roles: ["developer"], permissions: ["live_queries:view", "live_queries:kill"], isRbacAdmin: false };
            mockExecuteQuery.mockResolvedValueOnce({
                data: [{ query_id: "query-ext", user: "etl", query: "INSERT INTO t SELECT 1", elapsed_seconds: 2, log_comment_json: "" }],
                meta: [], statistics: {}, rows: 1,
            });

            const res = await killRequest("query-ext");

            expect(res.status).toBe(403);
            expect(mockExecuteQuery.mock.calls.some(([sql]) => String(sql).includes("KILL QUERY"))).toBe(false);
        });

        // What the service throws for ClickHouse's own refusal, as read on 23.8 and 25.8.
        const killRefused = (): Error => {
            const classified = classifyClickHouseError(Object.assign(new Error("User svc attempts to kill query created by etl. "), { code: "497", type: "ACCESS_DENIED" }), { mode: "shared", login: "svc" });
            if (!classified) throw new Error("expected a grant error");
            return classifiedAppError(classified);
        };
        const runningAs = (user: string, owner: string): { data: unknown[]; meta: unknown[]; statistics: object; rows: number } => ({
            data: [{ query_id: "query-ext", user, query: "INSERT INTO t SELECT 1", elapsed_seconds: 2, log_comment_json: JSON.stringify({ rbac_user_id: owner }) }],
            meta: [], statistics: {}, rows: 1,
        });

        it("says which grant is missing when ClickHouse refuses to stop another ClickHouse user's query", async () => {
            mockExecuteQuery.mockResolvedValueOnce(runningAs("etl", "")).mockRejectedValueOnce(killRefused());

            const res = await killRequest("query-ext");

            expect(res.status).toBe(403);
            const body = await res.json();
            expect(body.success).toBe(false);
            expect(body.error.code).toBe("CLICKHOUSE_ACCESS_DENIED");
            expect(body.error.message).toContain("GRANT KILL QUERY ON *.* TO svc");
            expect(body.error.message).toContain("etl");
            expect(body.error.message).not.toContain("killed successfully");
            // Audited as a failed attempt, with the reason.
            expect(mockAuditLog).toHaveBeenCalledTimes(1);
            const audit = mockAuditLog.mock.calls[0] as unknown as [unknown, string, string, { status: string; details: { error: string } }];
            expect(audit[3].status).toBe("failure");
            expect(audit[3].details.error).toContain("GRANT KILL QUERY");
        });

        it("stops a query the connection's own ClickHouse user started, with no KILL QUERY grant", async () => {
            // ClickHouse lets a user stop its own queries; the kill answers without an error.
            mockExecuteQuery.mockResolvedValueOnce(runningAs("svc", "user2")).mockResolvedValueOnce({ data: [], meta: [], statistics: {}, rows: 0 });

            const res = await killRequest("query-ext");

            expect(res.status).toBe(200);
            expect((await res.json()).data.message).toContain("killed");
            const audit = mockAuditLog.mock.calls[0] as unknown as [unknown, string, string, { status: string }];
            expect(audit[3].status).toBe("success");
        });

        it("leaves any other ClickHouse refusal or failure as it was", async () => {
            const other = classifyClickHouseError(Object.assign(new Error("svc: Not enough privileges. To execute this query, it's necessary to have the grant SELECT(query_id, user, query) ON system.processes. "), { code: "497" }), { mode: "shared" });
            expect(other && killGrantError(classifiedAppError(other))).toBeNull();
            expect(killGrantError(new Error("User a attempts to kill query created by b. "))).toBeNull();

            mockExecuteQuery.mockResolvedValueOnce(runningAs("etl", "")).mockRejectedValueOnce(new Error("socket hang up"));
            const res = await killRequest("query-ext");
            expect(res.status).toBe(500);
        });

        it("still sends the kill for a kill_all holder when the query is no longer listed", async () => {
            mockExecuteQuery
                .mockResolvedValueOnce({ data: [], meta: [], statistics: {}, rows: 0 })
                .mockResolvedValueOnce({ data: [], meta: [], statistics: {}, rows: 0 });

            const res = await killRequest("query-gone");

            expect(res.status).toBe(200);
            expect(mockExecuteQuery.mock.calls.some(([sql]) => String(sql).includes("KILL QUERY"))).toBe(true);
        });

        it("should allow admin with kill_all to kill another user's query", async () => {
            // Admin with kill_all can kill any query
            mockExecuteQuery
                .mockResolvedValueOnce({
                    data: [
                        {
                            query_id: "query-789",
                            user: "default",
                            query: "SELECT sleep(10)",
                            elapsed_seconds: 2,
                            log_comment_json: JSON.stringify({ rbac_user_id: "user2" }),
                        },
                    ],
                    meta: [],
                    statistics: {},
                    rows: 1,
                })
                .mockResolvedValueOnce({ data: [], meta: [], statistics: {}, rows: 0 });

            const res = await app.request("/live-queries/kill", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: "Bearer token",
                    "X-Connection-Id": "conn1",
                    "X-Requested-With": "XMLHttpRequest",
                },
                body: JSON.stringify({ queryId: "query-789" }),
            });

            expect(res.status).toBe(200);
            const body = await res.json();
            expect(body.success).toBe(true);
            expect(body.data.message).toContain("killed");
        });

        it("should allow non-admin to kill their own query", async () => {
            // Set up as non-admin user with only kill (not kill_all)
            mockRbacConfig = {
                userId: "user1",
                roles: ["developer"],
                permissions: ["live_queries:view", "live_queries:kill"],
                isRbacAdmin: false,
            };

            // Query belongs to user1 (same as current user)
            mockExecuteQuery
                .mockResolvedValueOnce({
                    data: [
                        {
                            query_id: "query-own",
                            user: "default",
                            query: "SELECT sleep(10)",
                            elapsed_seconds: 2,
                            log_comment_json: JSON.stringify({ rbac_user_id: "user1" }),
                        },
                    ],
                    meta: [],
                    statistics: {},
                    rows: 1,
                })
                .mockResolvedValueOnce({ data: [], meta: [], statistics: {}, rows: 0 });

            const res = await app.request("/live-queries/kill", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: "Bearer token",
                    "X-Connection-Id": "conn1",
                    "X-Requested-With": "XMLHttpRequest",
                },
                body: JSON.stringify({ queryId: "query-own" }),
            });

            expect(res.status).toBe(200);
            const body = await res.json();
            expect(body.success).toBe(true);
        });
    });
});
