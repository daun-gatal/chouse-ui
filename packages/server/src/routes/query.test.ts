import { checkedForTests } from "../services/chExecutor/checked.test-util";
import { describe, it, expect, mock, beforeEach, afterAll } from "bun:test";
import { Hono } from "hono";

// Mock Dependencies
const mockExecuteQuery = mock();
const mockGetIntellisenseData = mock();
const mockClose = mock();
const mockPing = mock();
const mockGetVersion = mock();
const mockStreamQueryRows = mock();
const mockExecuteSystemQuery = mock();

class MockClickHouseService {
    executeQuery = mockExecuteQuery;
    // Typed text arrives as a checked statement; the assertions below read its text.
    executeChecked = (statement: { sql: string }, ...rest: unknown[]) => mockExecuteQuery(statement.sql, ...rest);
    getIntellisenseData = mockGetIntellisenseData;
    close = mockClose;
    ping = mockPing;
    getVersion = mockGetVersion;
    identityMode = "shared";
    // Typed text arrives as a checked statement; the export assertions read its text.
    streamQueryRows = (statement: { sql: string }, ...rest: unknown[]) => mockStreamQueryRows(statement.sql, ...rest);
    executeSystemQuery = mockExecuteSystemQuery;
}

mock.module("../services/clickhouse", () => ({
    ClickHouseService: MockClickHouseService,
    getSession: mock((id) => {
        if (id === "valid-session") {
            return {
                session: {
                    id: "valid-session",
                    rbacUserId: "user1",
                    rbacConnectionId: "conn1",
                    connectionConfig: { database: "default" }
                },
                service: new MockClickHouseService()
            };
        }
        return null;
    })
}));

const mockGetUserConnections = mock();
const mockGetConnectionWithPassword = mock();

mock.module("../rbac/services/connections", () => ({
    getUserConnections: mockGetUserConnections,
    getConnectionWithPassword: mockGetConnectionWithPassword,
    listConnections: mock()
}));

const mockUserHasPermission = mock();
const mockCreateAuditLog = mock();

mock.module("../rbac/services/rbac", () => ({
    userHasPermission: mockUserHasPermission,
    createAuditLog: mockCreateAuditLog
}));

const mockValidateQueryAccess = mock();

mock.module("../middleware/dataAccess", () => ({
    optionalRbacMiddleware: mock(async (c, next) => {
        // Simulate RBAC context population
        if (c.req.header("Authorization")) {
            c.set("rbacUserId", "user1");
            c.set("rbacRoles", ["admin"]); // Admin bypasses some checks
            c.set("rbacPermissions", ["query:execute", "table:select"]);
            c.set("isRbacAdmin", true);
        }
        await next();
    }),
    validateQueryAccess: mockValidateQueryAccess,
    checkedOf: (result: { statement?: unknown }) => {
        if (!result.statement) throw new Error("test: the access check stub returned no statement");
        return result.statement;
    },
}));

import queryRoutes from "./query";
import { errorHandler } from "../middleware/error";
import { exportSlots } from "./exportSlots";

describe("Query Routes", () => {
    let app: Hono;

    beforeEach(() => {
        app = new Hono();
        app.onError(errorHandler);
        app.route("/query", queryRoutes);

        mockExecuteQuery.mockClear();
        mockGetIntellisenseData.mockClear();
        mockClose.mockClear();
        mockPing.mockClear();
        mockCreateAuditLog.mockClear();
        mockValidateQueryAccess.mockClear();
        mockStreamQueryRows.mockReset();
        mockExecuteSystemQuery.mockReset();
        mockExecuteSystemQuery.mockResolvedValue({ data: [] });

        mockPing.mockResolvedValue(true);
        mockClose.mockResolvedValue(undefined);
        mockGetVersion.mockResolvedValue("24.1");
        mockGetUserConnections.mockResolvedValue([{ id: "conn1", isActive: true, isDefault: true }]);
        mockGetConnectionWithPassword.mockResolvedValue({
            id: "conn1", host: "localhost", port: 8123, username: "default", password: "", sslEnabled: false
        });

        // Default allow access
        mockValidateQueryAccess.mockImplementation(async (input: { sql: string }) => ({ allowed: true, statement: checkedForTests({ sql: input.sql, accountId: "user1" }) }));
    });

    afterAll(() => {
        mock.restore();
    });

    describe("GET /query/intellisense", () => {
        it("should return intellisense data", async () => {
            mockGetIntellisenseData.mockResolvedValue({ columns: [] });

            const res = await app.request("/query/intellisense", {
                headers: { "Authorization": "Bearer token" }
            });

            expect(res.status).toBe(200);
            expect(mockGetIntellisenseData).toHaveBeenCalled();
        });
    });

    describe("POST /query/table/select", () => {
        it("should execute SELECT query", async () => {
            mockExecuteQuery.mockResolvedValue({ data: [] });

            const res = await app.request("/query/table/select", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": "Bearer token" },
                body: JSON.stringify({ query: "SELECT * FROM t1 WHERE id = 1" })
            });

            expect(res.status).toBe(200);
            expect(mockExecuteQuery).toHaveBeenCalledWith("SELECT * FROM t1 WHERE id = 1", "JSON", undefined, undefined);
            expect(mockCreateAuditLog).toHaveBeenCalled();
        });

        it("should reject invalid query types", async () => {
            const res = await app.request("/query/table/select", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": "Bearer token" },
                body: JSON.stringify({ query: "DROP TABLE t1" })
            });

            expect(res.status).toBe(400);
        });

        it("should forbid if access validation fails", async () => {
            mockValidateQueryAccess.mockResolvedValue({ allowed: false, reason: "Restricted table" });

            const res = await app.request("/query/table/select", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": "Bearer token" },
                body: JSON.stringify({ query: "SELECT * FROM output" })
            });

            expect(res.status).toBe(403);
            const body = await res.json();
            expect(body.error.message).toBe("Restricted table");
        });

        it("should pass maxResultRows through to the query service", async () => {
            mockExecuteQuery.mockResolvedValue({ data: [] });

            const res = await app.request("/query/table/select", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": "Bearer token" },
                body: JSON.stringify({ query: "SELECT * FROM t1", maxResultRows: 25 })
            });

            expect(res.status).toBe(200);
            expect(mockExecuteQuery).toHaveBeenCalledWith("SELECT * FROM t1", "JSON", undefined, 25);
        });
    });

    describe("POST /query/table/create", () => {
        it("should execute CREATE TABLE query", async () => {
            mockExecuteQuery.mockResolvedValue({});

            const res = await app.request("/query/table/create", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": "Bearer token" },
                body: JSON.stringify({ query: "CREATE TABLE t1 (id Int) ENGINE=Log" })
            });

            expect(res.status).toBe(200);
            expect(mockExecuteQuery).toHaveBeenCalled();
            expect(mockCreateAuditLog).toHaveBeenCalled();
        });

        it("should reject CREATE DATABASE queries", async () => {
            const res = await app.request("/query/table/create", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": "Bearer token" },
                body: JSON.stringify({ query: "CREATE DATABASE db1" })
            });

            expect(res.status).toBe(400);
        });
    });

    describe("POST /query/execute", () => {
        it("should execute standard SELECT query", async () => {
            mockExecuteQuery.mockResolvedValue({ data: [] });

            const res = await app.request("/query/execute", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": "Bearer token" },
                body: JSON.stringify({ query: "SELECT * FROM t1" })
            });

            expect(res.status).toBe(200);
            expect(mockExecuteQuery).toHaveBeenCalledWith("SELECT * FROM t1", "JSON", undefined, undefined);
        });

        it("should execute MISC query if allowed", async () => {
            // Mock permissions to allow MISC (SHOW)
            // Note: mocked middleware sets permissions in beforeEach, we might need to override or rely on validateQueryAccess mock
            // The mockValidateQueryAccess is set to allow: true by default in beforeEach
            mockExecuteQuery.mockResolvedValue({ data: [] });

            const res = await app.request("/query/execute", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": "Bearer token" },
                body: JSON.stringify({ query: "SHOW TABLES" })
            });

            expect(res.status).toBe(200);
            expect(mockExecuteQuery).toHaveBeenCalledWith("SHOW TABLES", "JSON", undefined, undefined);
        });

        it("should fail if validation denies", async () => {
            mockValidateQueryAccess.mockResolvedValue({ allowed: false, reason: "Denied" });

            const res = await app.request("/query/execute", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": "Bearer token" },
                body: JSON.stringify({ query: "DROP TABLE vital_data" })
            });

            expect(res.status).toBe(403);
            const body = await res.json();
            expect(body.error.message).toBe("Denied");
        });
    });

    describe("POST /query/export", () => {
        const post = (body: unknown, path = "/query/export") => app.request(path, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer token" },
            body: JSON.stringify(body),
        });
        const allowSelect = () => mockValidateQueryAccess.mockImplementation(async (input: { sql: string }) => ({
            allowed: true,
            statementType: "select",
            statement: checkedForTests({ sql: input.sql, accountId: "user1" }),
        }));
        const rowsOf = (count: number) => async function* (): AsyncGenerator<string> {
            yield JSON.stringify({ t: "m", names: ["id"], types: ["UInt64"], qid: "chouse:p:user1:real" });
            for (let i = 0; i < count; i++) yield JSON.stringify([i]);
            yield JSON.stringify({ t: "e", rows: count });
        };
        const framesOf = async (res: Response) => (await res.text()).split("\n").filter(Boolean).map((line) => JSON.parse(line));

        it("streams the checked statement as a file and writes the audit entry", async () => {
            allowSelect();
            mockStreamQueryRows.mockImplementation(rowsOf(2));

            const res = await post({ query: "SELECT id FROM t1", format: "csv" });

            expect(res.status).toBe(200);
            expect(res.headers.get("X-Export-Content-Type")).toBe("text/csv");
            const frames = await framesOf(res);
            expect(frames.filter((f) => f.t === "d").map((f) => f.s).join("")).toBe('"id"\r\n"0"\r\n"1"\r\n');
            expect(frames[frames.length - 1]).toMatchObject({ t: "e", rows: 2, truncated: null, maxRows: 1_000_000, maxBytes: 500 * 1024 * 1024 });

            // The text that was checked is the text that ran, with one row past the cap asked for.
            expect(mockValidateQueryAccess.mock.calls[0][0]).toMatchObject({ sql: "SELECT id FROM t1", userId: "user1", connectionId: "conn1" });
            const [ranSql, nonce, maxRows] = mockStreamQueryRows.mock.calls[0];
            expect(ranSql).toBe("SELECT id FROM t1");
            expect(typeof nonce).toBe("string");
            expect(maxRows).toBe(1_000_001);
            expect(mockCreateAuditLog).toHaveBeenCalled();
            expect(mockExecuteSystemQuery).not.toHaveBeenCalled();
        });

        it("refuses exactly as /execute does when the access check denies", async () => {
            const denial = { allowed: false, code: "TABLE_DENIED", reason: "Access denied to secret.t (requires read permission)", status: 403 };
            mockValidateQueryAccess.mockResolvedValue(denial);

            const exported = await post({ query: "SELECT * FROM secret.t" });
            const executed = await post({ query: "SELECT * FROM secret.t" }, "/query/execute");

            expect(exported.status).toBe(403);
            expect(exported.status).toBe(executed.status);
            expect(await exported.json()).toEqual(await executed.json());
            expect(mockStreamQueryRows).not.toHaveBeenCalled();
        });

        it("refuses a caller without the SELECT permission", async () => {
            mockValidateQueryAccess.mockResolvedValue({ allowed: false, code: "PERMISSION_DENIED", reason: "Permission 'table:select' required for this select statement", status: 403, statementType: "select" });

            const res = await post({ query: "SELECT 1" });

            expect(res.status).toBe(403);
            expect((await res.json()).error).toEqual({ code: "PERMISSION_DENIED", message: "Permission 'table:select' required for this select statement" });
            expect(mockStreamQueryRows).not.toHaveBeenCalled();
        });

        it("passes on the status of a statement that could not be checked", async () => {
            mockValidateQueryAccess.mockResolvedValue({ allowed: false, code: "CHECK_UNAVAILABLE", reason: "ClickHouse didn't answer", status: 503 });
            expect((await post({ query: "SELECT 1" })).status).toBe(503);
        });

        it.each(["insert", "alter", "drop", "show", "describe", "explain", undefined])("refuses a statement ClickHouse parsed as %p", async (statementType) => {
            mockValidateQueryAccess.mockImplementation(async (input: { sql: string }) => ({
                allowed: true,
                statementType,
                statement: checkedForTests({ sql: input.sql, accountId: "user1" }),
            }));

            // The text starts like a SELECT: the kind must come from the parse, not from the text.
            const res = await post({ query: "SELECT 1" });

            expect(res.status).toBe(400);
            expect((await res.json()).error.message).toContain("Only a SELECT can be downloaded");
            expect(mockStreamQueryRows).not.toHaveBeenCalled();
        });

        it("rejects an unknown format and unknown fields", async () => {
            allowSelect();
            expect((await post({ query: "SELECT 1", format: "xlsx" })).status).toBe(400);
            expect((await post({ query: "SELECT 1", maxRows: 5_000_000 })).status).toBe(400);
            expect(mockStreamQueryRows).not.toHaveBeenCalled();
        });

        it("requires a signed-in user", async () => {
            const res = await app.request("/query/export", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ query: "SELECT 1" }),
            });
            expect(res.status).toBe(401);
            expect(mockValidateQueryAccess).not.toHaveBeenCalled();
        });

        it("reports a query error mid-stream in the body", async () => {
            allowSelect();
            mockStreamQueryRows.mockImplementation(async function* (): AsyncGenerator<string> {
                yield JSON.stringify({ t: "m", names: ["id"], types: ["UInt64"], qid: "chouse:p:user1:real" });
                yield JSON.stringify([1]);
                yield JSON.stringify({ t: "err", message: "Code: 241. Memory limit exceeded" });
                throw new Error("driver");
            });

            const frames = await framesOf(await post({ query: "SELECT id FROM t1", format: "jsonl" }));

            expect(frames[0]).toEqual({ t: "d", s: '{"id":1}\n', rows: 1 });
            expect(frames[1]).toMatchObject({ t: "err", message: "Code: 241. Memory limit exceeded", rows: 1 });
        });

        it("kills its own query, by the id ClickHouse ran it under, when the client stops reading", async () => {
            allowSelect();
            mockStreamQueryRows.mockImplementation(rowsOf(200_000));

            const res = await post({ query: "SELECT id FROM big" });
            const reader = res.body!.getReader();
            await reader.read();
            await reader.cancel();
            await new Promise((resolve) => setTimeout(resolve, 10));

            expect(mockExecuteSystemQuery).toHaveBeenCalledTimes(1);
            expect(mockExecuteSystemQuery.mock.calls[0][0]).toBe("KILL QUERY WHERE query_id = 'chouse:p:user1:real'");
        });

        it("runs two downloads an account at once, refuses a third with 429, and takes it once one ends", async () => {
            allowSelect();
            mockStreamQueryRows.mockImplementation(rowsOf(200_000));
            expect(exportSlots.running("user1")).toBe(0);

            const first = await post({ query: "SELECT id FROM big" });
            const second = await post({ query: "SELECT id FROM big" });
            expect(first.status).toBe(200);
            expect(second.status).toBe(200);
            expect(exportSlots.running("user1")).toBe(2);

            const third = await post({ query: "SELECT id FROM big" });
            expect(third.status).toBe(429);
            const refusal = await third.json();
            expect(refusal.error.code).toBe("TOO_MANY_EXPORTS");
            expect(refusal.error.message).toContain("You already have 2 whole-result downloads running");
            // The refused one ran nothing and holds nothing.
            expect(mockStreamQueryRows).toHaveBeenCalledTimes(2);
            expect(exportSlots.running("user1")).toBe(2);

            await first.body!.cancel();
            expect(exportSlots.running("user1")).toBe(1);
            const fourth = await post({ query: "SELECT id FROM t1" });
            expect(fourth.status).toBe(200);

            await second.body!.cancel();
            await fourth.body!.cancel();
            expect(exportSlots.running("user1")).toBe(0);
        });

        it("gives the slot back when the download finishes, hits an error, or is refused before it starts", async () => {
            allowSelect();
            mockStreamQueryRows.mockImplementation(rowsOf(3));
            await framesOf(await post({ query: "SELECT id FROM t1" }));
            expect(exportSlots.running()).toBe(0);

            mockStreamQueryRows.mockImplementation(async function* (): AsyncGenerator<string> {
                yield JSON.stringify({ t: "err", message: "Code: 241. Memory limit exceeded" });
                throw new Error("driver");
            });
            const failed = await framesOf(await post({ query: "SELECT id FROM t1" }));
            expect(failed[failed.length - 1].t).toBe("err");
            expect(exportSlots.running()).toBe(0);

            // Refused by the access check, by the statement kind and by validation: none takes a slot.
            mockValidateQueryAccess.mockResolvedValue({ allowed: false, code: "TABLE_DENIED", reason: "no", status: 403 });
            expect((await post({ query: "SELECT * FROM secret.t" })).status).toBe(403);
            mockValidateQueryAccess.mockImplementation(async (input: { sql: string }) => ({ allowed: true, statementType: "insert", statement: checkedForTests({ sql: input.sql, accountId: "user1" }) }));
            expect((await post({ query: "INSERT INTO t VALUES (1)" })).status).toBe(400);
            expect((await post({ query: "SELECT 1", format: "xlsx" })).status).toBe(400);
            expect(exportSlots.running()).toBe(0);
        });
    });
});
