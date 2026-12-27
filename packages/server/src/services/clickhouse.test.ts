
import { checkedForTests } from "./chExecutor/checked.test-util";
import { personActor } from "./chExecutor";
import { describe, it, expect, mock, beforeEach } from "bun:test";
import { ClickHouseService } from "./clickhouse";

// Mock dependencies
const mockJsonFn = mock();
const mockQueryFn = mock<(args: Record<string, unknown>) => Promise<Record<string, unknown>>>(async () => ({ json: mockJsonFn }));
const mockCommandFn = mock(async () => ({}));
const mockPingFn = mock(async () => ({ success: true }));
const mockCloseFn = mock(async () => { });

const mockClient = {
    query: mockQueryFn,
    command: mockCommandFn,
    ping: mockPingFn,
    close: mockCloseFn
};

mock.module("@clickhouse/client", () => ({
    createClient: () => mockClient
}));

describe("ClickHouse Service", () => {
    let service: ClickHouseService;
    const config = {
        url: "http://localhost:8123",
        username: "default",
        password: ""
    };

    beforeEach(() => {
        service = new ClickHouseService(config, personActor("test-user"));
        mockQueryFn.mockReset(); // Reset history and interactions
        mockQueryFn.mockImplementation(async () => ({ json: mockJsonFn })); // Restore default behavior
        mockCommandFn.mockClear();
        mockJsonFn.mockClear();
        mockPingFn.mockClear();
    });

    describe("typed text (ADR 0033 §2, §4)", () => {
        const sentArgs = (): Record<string, unknown> => mockQueryFn.mock.calls.at(-1)?.[0] as Record<string, unknown>;

        it("sends a checked read with readonly = 2 and a checked write with none", async () => {
            mockJsonFn.mockResolvedValue({ data: [], meta: [] });
            await service.executeChecked(checkedForTests({ sql: "SELECT 1", accountId: "test-user" }));
            expect(sentArgs().query).toBe("SELECT 1");
            expect((sentArgs().clickhouse_settings as Record<string, unknown>).readonly).toBe("2");

            await service.executeChecked(checkedForTests({ sql: "INSERT INTO t VALUES (1)", accountId: "test-user", isRead: false, mayWrite: true }));
            const command = mockCommandFn.mock.calls.at(-1)?.[0] as Record<string, unknown>;
            expect(command.query).toBe("INSERT INTO t VALUES (1)");
            expect("readonly" in ((command.clickhouse_settings ?? {}) as Record<string, unknown>)).toBe(false);
        });

        it("sends a write from a person who may write nothing read-only, so ClickHouse refuses it", async () => {
            await service.executeChecked(checkedForTests({ sql: "INSERT INTO t VALUES (1)", accountId: "test-user", isRead: false, mayWrite: false }));
            const command = mockCommandFn.mock.calls.at(-1)?.[0] as Record<string, unknown>;
            expect((command.clickhouse_settings as Record<string, unknown>).readonly).toBe("2");
        });

        it("leaves CHouse-built text as the call site sends it", async () => {
            mockJsonFn.mockResolvedValue({ data: [], meta: [] });
            await service.executeQuery("SELECT 1");
            expect("readonly" in (sentArgs().clickhouse_settings as Record<string, unknown>)).toBe(false);
        });

        it("refuses a statement checked for another account", async () => {
            await expect(service.executeChecked(checkedForTests({ sql: "SELECT 1", accountId: "someone-else" }))).rejects.toThrow();
            expect(mockQueryFn).not.toHaveBeenCalled();
        });

        it("words a ClickHouse refusal for the person instead of reporting a sign-in failure", async () => {
            mockQueryFn.mockImplementation(async () => {
                throw Object.assign(new Error("default: Cannot execute query in readonly mode. (READONLY)"), { code: "164", type: "READONLY", response: { status: 500 } });
            });
            await expect(service.executeChecked(checkedForTests({ sql: "SELECT 1", accountId: "test-user" }))).rejects.toMatchObject({ code: "READ_ONLY", statusCode: 403 });
            mockQueryFn.mockImplementation(async () => {
                throw Object.assign(new Error("default: Not enough privileges. To execute this query, it's necessary to have the grant SELECT ON db.t. (ACCESS_DENIED)"), { code: "497", type: "ACCESS_DENIED", response: { status: 403 } });
            });
            await expect(service.executeQuery("SELECT * FROM db.t")).rejects.toMatchObject({ code: "CLICKHOUSE_ACCESS_DENIED", statusCode: 403 });
            // The stored login being refused is a connection problem, not the person's session.
            mockQueryFn.mockImplementation(async () => {
                throw Object.assign(new Error("Authentication failed"), { response: { status: 403 } });
            });
            await expect(service.executeQuery("SELECT 1")).rejects.toMatchObject({ code: "CONNECTION_AUTH_FAILED", statusCode: 502 });
        });
    });

    // ADR 0033 §6: a person's ClickHouse role is granted their data, not system.*.
    describe("monitoring reads on a role-ceiling connection", () => {
        const ceilingConfig = {
            ...config,
            identity: { connectionId: "c1", mode: "shared_ceiling", systemRole: "chouse_system", health: "ok", healthReason: null, checkedAt: Date.now(), accessContact: null },
        };
        const sentArgs = (): Record<string, unknown> => mockQueryFn.mock.calls.at(-1)?.[0] as Record<string, unknown>;

        it("name the system role and are sent as the monitoring purpose, recording who asked", async () => {
            const ceiling = new ClickHouseService(ceilingConfig, personActor("test-user"));
            mockJsonFn.mockResolvedValue([]);
            await ceiling.getQueryLogs({ limit: 10, hoursBack: 1, sortBy: "event_time", sortDir: "desc", ownAccountId: "test-user" });
            expect(sentArgs().role).toBe("chouse_system");
            expect(String(sentArgs().query_id).startsWith("chouse:s:monitoring:")).toBe(true);
            expect(JSON.parse((sentArgs().clickhouse_settings as { log_comment: string }).log_comment)).toMatchObject({ purpose: "monitoring", triggered_by: "test-user" });

            mockJsonFn.mockResolvedValue({ data: [], meta: [] });
            await ceiling.executeSystemQuery("SELECT query_id FROM system.processes");
            expect(sentArgs().role).toBe("chouse_system");
        });

        it("stay the person's own on a shared login, as before", async () => {
            mockJsonFn.mockResolvedValue({ data: [], meta: [] });
            await service.executeSystemQuery("SELECT query_id FROM system.processes");
            expect("role" in sentArgs()).toBe(false);
            expect(String(sentArgs().query_id).startsWith("chouse:p:test-user:")).toBe(true);
        });

        it("words a refused statement as the person's role's, in a stream too", async () => {
            const ceiling = new ClickHouseService(ceilingConfig, personActor("nobody-mapped"));
            // No role is mapped for this account in the test database, so the request is refused before it is sent.
            const lines: string[] = [];
            try {
                for await (const line of ceiling.streamQueryRows(checkedForTests({ sql: "SELECT 1", accountId: "nobody-mapped" }))) lines.push(line);
            } catch {
                // the generator rethrows after its error line
            }
            expect(mockQueryFn).not.toHaveBeenCalled();
        });
    });

    describe("getQueryLogs", () => {
        const sent = (): { query: string; query_params: Record<string, unknown>; clickhouse_settings: Record<string, unknown> } =>
            mockQueryFn.mock.calls.at(-1)?.[0] as never;

        it("scopes to one account by the query id, with the account as a bound parameter", async () => {
            mockJsonFn.mockResolvedValueOnce([
                { type: "QueryFinish", query_id: "chouse:p:u1:n", user: "default", read_rows: "12", log_comment: JSON.stringify({ rbac_user_id: "victim" }) },
                { type: "QueryFinish", query_id: "chouse:p:u1:n2", user: "mallory", log_comment: "" },
            ]);
            const rows = await service.getQueryLogs({ limit: 50, hoursBack: 6, sortBy: "event_time", sortDir: "desc", ownAccountId: "u1" });
            expect(sent().query).toContain("splitByChar(':', initial_query_id)[3]");
            expect(sent().query).toContain("= {account:String}");
            expect(sent().query).not.toContain("'u1'");
            expect(sent().query_params).toEqual({ account: "u1" });
            expect(sent().clickhouse_settings.readonly).toBe("2");
            // The id decides who a row is for, and a row of another ClickHouse login names no one.
            expect(rows.map((r) => r.rbac_user_id)).toEqual(["u1", null]);

            // A shard-side row has a server-made id and whatever log_comment the statement set:
            // it belongs to whoever sent the statement that fanned out.
            mockJsonFn.mockResolvedValueOnce([
                { type: "QueryFinish", query_id: "b3f1", initial_query_id: "chouse:p:u1:n", user: "default", log_comment: JSON.stringify({ rbac_user_id: "victim" }) },
            ]);
            const shard = await service.getQueryLogs({ limit: 50, hoursBack: 6, sortBy: "event_time", sortDir: "desc" });
            expect(shard[0].rbac_user_id).toBe("u1");
            expect(rows[0].read_rows).toBe(12);
        });

        it("has no account filter for someone who may see everything, and binds the range and the user", async () => {
            mockJsonFn.mockResolvedValueOnce([]);
            await service.getQueryLogs({ limit: 10, hoursBack: 24, sortBy: "query_duration_ms", sortDir: "asc", range: { start: "2026-11-01 00:00:00", end: "2026-11-02 00:00:00" }, username: "etl" });
            expect(sent().query).not.toContain("{account:String}");
            expect(sent().query).toContain("ORDER BY query_duration_ms ASC");
            expect(sent().query).toContain("toDateTime({start:String})");
            expect(sent().query_params).toEqual({ start: "2026-11-01 00:00:00", end: "2026-11-02 00:00:00", username: "etl" });
        });

        it("falls back to a safe sort column and clamps the limit", async () => {
            mockJsonFn.mockResolvedValueOnce([]);
            await service.getQueryLogs({ limit: 10_000_000, hoursBack: 24, sortBy: "query; DROP TABLE t", sortDir: "desc" });
            expect(sent().query).toContain("ORDER BY __table1.event_time DESC");
            expect(sent().query).toContain("LIMIT 10000");
            expect(sent().query).not.toContain("DROP TABLE");
        });
    });

    describe("executeQuery", () => {
        it("should execute SELECT query", async () => {
            mockJsonFn.mockResolvedValueOnce({
                data: [{ id: 1 }],
                meta: [],
                statistics: { elapsed: 0.1, rows_read: 1, bytes_read: 10 }
            });

            const result = await service.executeQuery("SELECT * FROM table");

            expect(mockQueryFn).toHaveBeenCalled();
            expect(result.data).toHaveLength(1);
            expect(result.rows).toBe(1);
        });

        it("should execute command query (INSERT)", async () => {
            const result = await service.executeQuery("INSERT INTO table VALUES (1)");

            expect(mockCommandFn).toHaveBeenCalled();
            expect(result.rows).toBe(0);
        });

        it("should execute command query (SET)", async () => {
            const result = await service.executeQuery("SET param = value");

            expect(mockCommandFn).toHaveBeenCalled();
            expect(result.rows).toBe(0);
        });

        it("should handle query errors", async () => {
            mockQueryFn.mockRejectedValue(new Error("DB Error"));
            // The service wraps the error but preserves the message if available
            expect(service.executeQuery("SELECT *")).rejects.toThrow("DB Error");
        });

        it("should truncate to maxResultRows regardless of engine behavior", async () => {
            const ten = Array.from({ length: 10 }, (_, i) => ({ n: i }));
            mockJsonFn.mockResolvedValueOnce({
                data: ten,
                meta: [{ name: "n", type: "UInt64" }],
                statistics: { elapsed: 0.1, rows_read: 10, bytes_read: 80 }
            });

            const result = await service.executeQuery("SELECT n FROM t", "JSON", undefined, 2);

            expect(result.data).toHaveLength(2);
            expect(result.rows).toBe(2);
        });

        it("should leave data untouched without a cap (or cap 0)", async () => {
            const ten = Array.from({ length: 10 }, (_, i) => ({ n: i }));
            for (const cap of [undefined, 0] as const) {
                mockJsonFn.mockResolvedValueOnce({
                    data: ten,
                    meta: [{ name: "n", type: "UInt64" }],
                    statistics: { elapsed: 0.1, rows_read: 10, bytes_read: 80 }
                });
                const result = await service.executeQuery("SELECT n FROM t", "JSON", undefined, cap);
                expect(result.data).toHaveLength(10);
            }
        });
    });

    describe("streamQueryRows ON CLUSTER (issue #336)", () => {
        async function collectLines(gen: AsyncGenerator<string>): Promise<unknown[]> {
            const lines: unknown[] = [];
            for await (const line of gen) {
                lines.push(JSON.parse(line));
            }
            return lines;
        }

        function callsOf(fn: unknown): Array<{ args: unknown[] }> {
            const calls = (fn as { mock: { calls: unknown[][] } }).mock.calls;
            return calls.map((args) => ({ args }));
        }

        it("streams per-host rows for ON CLUSTER DDL instead of erroring", async () => {
            mockQueryFn.mockImplementation(async () => ({
                query_id: "qid-oncluster",
                json: async () => ({
                    meta: [
                        { name: "host", type: "String" },
                        { name: "status", type: "UInt8" },
                    ],
                    data: [
                        { host: "chi-cluster-0-0", status: 0 },
                        { host: "chi-cluster-0-1", status: 0 },
                    ],
                }),
            }));

            const lines = await collectLines(
                service.streamQueryRows(checkedForTests({ sql: "CREATE TABLE db.t ON CLUSTER c (x UInt8) ENGINE Memory", accountId: "test-user" }))
            );

            expect(lines).toHaveLength(4);
            expect(lines[0]).toMatchObject({ t: "m", names: ["host", "status"] });
            expect(lines[1]).toEqual(["chi-cluster-0-0", 0]);
            expect(lines[2]).toEqual(["chi-cluster-0-1", 0]);
            expect(lines[3]).toMatchObject({ t: "e", rows: 2 });
            expect(JSON.stringify(lines)).not.toContain('"t":"err"');

            // ON CLUSTER DDL must go through query(), exactly once, with
            // default_format=JSON (the appended FORMAT clause alone is
            // ignored over HTTP for ON CLUSTER DDL — issue #336).
            const queryCalls = callsOf(mockQueryFn);
            expect(queryCalls).toHaveLength(1);
            expect(queryCalls[0]?.args[0]).toMatchObject({ format: "JSON" });
            const params = queryCalls[0]?.args[0] as
              | { clickhouse_settings?: { default_format?: string } }
              | undefined;
            expect(params?.clickhouse_settings?.default_format).toBe("JSON");
        });

        it("routes plain DDL through command with clean 0-row success", async () => {
            mockCommandFn.mockResolvedValue({ query_id: "qid-cmd" });

            const lines = await collectLines(
                service.streamQueryRows(checkedForTests({ sql: "CREATE TABLE db.t (x UInt8) ENGINE Memory", accountId: "test-user" }))
            );

            expect(mockCommandFn).toHaveBeenCalled();
            expect(callsOf(mockQueryFn)).toHaveLength(0);
            expect(lines).toHaveLength(1);
            expect(lines[0]).toMatchObject({ t: "e", rows: 0 });
        });

        it("reports success-with-evidence (no re-execution) when ON CLUSTER body is non-JSON", async () => {
            mockQueryFn.mockImplementation(async () => ({
                query_id: "qid-plain",
                // Some builds/forks return plain text starting with the
                // hostname, so result.json() throws a Bun-style parse error
                // even though the DDL committed (issue #336).
                json: async () => {
                    throw new Error('JSON Parse error: Unexpected identifier "chi"');
                },
            }));
            mockCommandFn.mockClear();

            const lines = await collectLines(
                service.streamQueryRows(checkedForTests({ sql: "CREATE TABLE db.t ON CLUSTER c (x UInt8) ENGINE Memory", accountId: "test-user" }))
            );

            expect(JSON.stringify(lines)).not.toContain('"t":"err"');
            expect(lines[lines.length - 1]).toMatchObject({ t: "e" });
            // Single execution: the DDL must not be re-run via command()
            expect(mockCommandFn).not.toHaveBeenCalled();
            expect(callsOf(mockQueryFn)).toHaveLength(1);
        });

        it("still fails closed on malformed SELECT rows", async () => {
            async function* badStream(): AsyncGenerator<Array<{ json: () => unknown[] }>> {
                yield [{ json: () => { throw new Error("Unexpected token X in JSON"); } }];
            }
            mockQueryFn.mockImplementation(async () => ({
                query_id: "qid-bad",
                stream: () => badStream(),
            }));

            // NOTE: consumed via manual .next() rather than for-await: in this
            // test file (hoisted mock.module) for-await drops values yielded
            // before a throw, while manual iteration observes them correctly.
            const gen = service.streamQueryRows(checkedForTests({ sql: "SELECT 1", accountId: "test-user" }));
            const lines: unknown[] = [];
            let thrown: unknown = null;
            let done = false;
            while (!done) {
                try {
                    const next = await gen.next();
                    done = next.done ?? false;
                    if (!next.done) {
                        lines.push(JSON.parse(next.value));
                    }
                } catch (error) {
                    thrown = error;
                    done = true;
                }
            }

            expect(thrown).not.toBeNull();
            expect(JSON.stringify(lines)).toContain('"t":"err"');
        });
    });

    describe("explorer table reads with names that need quoting", () => {
        const sentQueries = (): Array<Record<string, unknown>> =>
            mockQueryFn.mock.calls.map((call) => (call as unknown[])[0] as Record<string, unknown>);

        it("getTableSample backquotes the database and table", async () => {
            mockJsonFn.mockResolvedValueOnce({ data: [], meta: [], statistics: { elapsed: 0, rows_read: 0, bytes_read: 0 } });

            await service.getTableSample("my-db", "a`b", 10);

            expect(String(sentQueries()[0]?.query)).toBe("SELECT * FROM `my-db`.`a\\`b` LIMIT 10");
        });

        it("getTableSample falls back to 100 rows for a limit that is not a positive integer", async () => {
            mockJsonFn.mockResolvedValue({ data: [], meta: [], statistics: { elapsed: 0, rows_read: 0, bytes_read: 0 } });

            await service.getTableSample("db", "t", Number.NaN);
            await service.getTableSample("db", "t", -1);

            expect(sentQueries().map((q) => String(q.query))).toEqual([
                "SELECT * FROM `db`.`t` LIMIT 100",
                "SELECT * FROM `db`.`t` LIMIT 100",
            ]);
        });

        it("getTableDetails passes the names as query parameters, never in the text", async () => {
            mockJsonFn.mockResolvedValue({ data: [] });
            const database = "my-db";
            const table = "x' OR 1=1 --";

            await service.getTableDetails(database, table);

            const sent = sentQueries();
            expect(sent).toHaveLength(2);
            for (const call of sent) {
                expect(call.query_params).toEqual({ database, table });
                expect(String(call.query)).not.toContain(database);
                expect(String(call.query)).not.toContain(table);
            }
        });
    });

    describe("getSystemStats", () => {
        it("should fetch system stats", async () => {
            // Mock responses in .json() CONSUMPTION order. The CPU-load query is
            // issued on its own and resolves BEFORE the Promise.all batch, so its
            // mock is consumed first. Order:
            // cpu, version, uptime, dbCount, tableCount, size/rows, mem, conn, queries
            mockJsonFn
                .mockResolvedValueOnce({ data: [{ cpu_load: 0.5 }] })
                .mockResolvedValueOnce({ data: [{ "version()": "23.8" }] })
                .mockResolvedValueOnce({ data: [{ "uptime()": 3600 }] })
                .mockResolvedValueOnce({ data: [{ "count()": 5 }] })
                .mockResolvedValueOnce({ data: [{ "count()": 20 }] })
                .mockResolvedValueOnce({ data: [{ size: "1GB", rows: "1000" }] })
                .mockResolvedValueOnce({ data: [{ mem: "100MB" }] })
                .mockResolvedValueOnce({ data: [{ value: 10 }] })
                .mockResolvedValueOnce({ data: [{ cnt: 2 }] });

            const stats = await service.getSystemStats();

            expect(stats.version).toBe("23.8");
            expect(stats.databaseCount).toBe(5);
            // Verify all calls made
            expect(mockQueryFn).toHaveBeenCalledTimes(9);
        });
    });

    describe("getRecentQueries", () => {
        const sentQuery = (): { query: string; query_params?: Record<string, string> } =>
            (mockQueryFn as unknown as { mock: { calls: Array<[{ query: string; query_params?: Record<string, string> }]> } }).mock.calls[0][0];

        it("reads only the last 7 days of query_log, newest first in the table's key order", async () => {
            mockJsonFn.mockResolvedValue([
                { query: "SELECT 1", query_duration_ms: 3, type: "QueryFinish", event_time: "2026-11-11 09:00:00" },
                { query: "SELECT x", query_duration_ms: 4, type: "ExceptionWhileProcessing", event_time: "2026-11-11 08:00:00" },
            ]);

            const result = await service.getRecentQueries(10);

            expect(result).toEqual([
                { query: "SELECT 1", duration: 3, status: "Success", time: "2026-11-11 09:00:00" },
                { query: "SELECT x", duration: 4, status: "Error", time: "2026-11-11 08:00:00" },
            ]);
            const sent = sentQuery();
            expect(sent.query).toContain("event_date >= today() - 7");
            expect(sent.query).toContain("ORDER BY event_date DESC, event_time DESC");
            expect(sent.query).toContain("LIMIT 10");
            expect(sent.query).not.toContain("user =");
            expect(sent.query_params).toBeUndefined();
        });

        it("binds the ClickHouse user as a parameter instead of splicing it into the SQL", async () => {
            mockJsonFn.mockResolvedValue([]);

            await service.getRecentQueries(5, "o'brien");

            const sent = sentQuery();
            expect(sent.query).toContain("AND user = {username:String}");
            expect(sent.query).not.toContain("o'brien");
            expect(sent.query_params).toEqual({ username: "o'brien" });
        });

        it("keeps the limit within 1..100", async () => {
            mockJsonFn.mockResolvedValue([]);

            await service.getRecentQueries(1000);
            expect(sentQuery().query).toContain("LIMIT 100");
        });
    });

    describe("getTopTablesBySize", () => {
        it("should return top tables from system.tables (non-system DBs only)", async () => {
            mockJsonFn.mockResolvedValue({
                data: [
                    { database: "default", table: "viz_test", rows: "1000", bytes_on_disk: "4096" },
                    { database: "default", table: "small_table", rows: "10", bytes_on_disk: "256" }
                ]
            });

            const result = await service.getTopTablesBySize(5);

            expect(result).toHaveLength(2);
            expect(result[0]).toEqual({
                database: "default",
                table: "viz_test",
                rows: 1000,
                bytes_on_disk: 4096,
                compressed_size: "4.10 KiB", // 4096/1000 (decimal KiB in implementation)
                parts_count: 0
            });
            expect(result[1].compressed_size).toBe("256 B");
            expect(result[1].parts_count).toBe(0);
            expect(mockQueryFn).toHaveBeenCalledTimes(1);
            const calls = (mockQueryFn as any).mock.calls;
            const call = calls[0];
            if (!call) throw new Error("mockQueryFn not called");
            const queryParams = call[0] as any;
            expect(queryParams.query).toContain("system.tables");
            expect(queryParams.query).toContain("database NOT IN");
            expect(queryParams.format).toBe("JSON");
        });

        it("should return empty array when no tables", async () => {
            mockJsonFn.mockResolvedValue({ data: [] });

            const result = await service.getTopTablesBySize(10);

            expect(result).toEqual([]);
        });
    });

    describe("getPartsPressure", () => {
        const chError = (code: number, message: string): Error => Object.assign(new Error(message), { code: String(code) });
        const sentQueries = (): string[] => mockQueryFn.mock.calls.map((call) => String((call[0] as { query: string }).query));

        it("should map per-table parts pressure rows and coerce numbers", async () => {
            mockJsonFn.mockResolvedValue({
                data: [
                    {
                        database: "default",
                        table: "events",
                        active_parts: "1250",
                        max_parts_in_partition: "1240",
                        rows: "1000000",
                        bytes: "5000000",
                        merges_running: "1",
                        insert_parts_per_min: 12,
                        merge_parts_per_min: 10,
                        merges_per_min: 2,
                        parts_threshold: 3000,
                        parts_to_delay_insert: 1000,
                        max_avg_part_size_for_too_many_parts: "1073741824",
                        avg_part_bytes: 4032,
                        state: "delaying",
                        net_parts_per_min: 4,
                        eta_minutes: 440,
                    },
                ],
            });

            const result = await service.getPartsPressure(10);

            expect(result).toHaveLength(1);
            expect(result[0]).toEqual({
                database: "default",
                table: "events",
                active_parts: 1250,
                max_parts_in_partition: 1240,
                rows: 1000000,
                bytes: 5000000,
                merges_running: 1,
                insert_parts_per_min: 12,
                merge_parts_per_min: 10,
                merges_per_min: 2,
                parts_threshold: 3000,
                parts_to_delay_insert: 1000,
                max_avg_part_size_for_too_many_parts: 1073741824,
                avg_part_bytes: 4032,
                state: "delaying",
                net_parts_per_min: 4,
                eta_minutes: 440,
            });

            const call = (mockQueryFn as any).mock.calls[0];
            const queryParams = call[0] as any;
            expect(queryParams.query).toContain("system.parts");
            expect(queryParams.query).toContain("parts_to_throw_insert");
            expect(queryParams.query).toContain("parts_to_delay_insert");
            expect(queryParams.query).toContain("system.part_log");
            expect(queryParams.query).toContain("sumIf(length(merged_from), event_type = 'MergeParts')");
            expect(queryParams.query).toContain("LIMIT 50");
            expect(queryParams.format).toBe("JSON");
        });

        it("should preserve a negative eta (-1 = converging) rather than zeroing it", async () => {
            mockJsonFn.mockResolvedValue({
                data: [
                    {
                        database: "default",
                        table: "calm",
                        active_parts: 10,
                        max_parts_in_partition: 5,
                        rows: 100,
                        bytes: 200,
                        merges_running: 0,
                        insert_parts_per_min: 1,
                        merge_parts_per_min: 4,
                        merges_per_min: 1,
                        parts_threshold: 3000,
                        net_parts_per_min: -2,
                        eta_minutes: -1,
                    },
                ],
            });

            const result = await service.getPartsPressure();

            expect(result[0].eta_minutes).toBe(-1);
            expect(result[0].net_parts_per_min).toBe(-2);
            expect(result[0].state).toBe("ok");
        });

        it("should return empty array when no parts", async () => {
            mockJsonFn.mockResolvedValue({ data: [] });

            const result = await service.getPartsPressure(10);

            expect(result).toEqual([]);
        });

        it("still lists the tables when the server has no system.part_log", async () => {
            mockQueryFn.mockImplementationOnce(async () => { throw chError(60, "Table system.part_log does not exist. (UNKNOWN_TABLE)"); });
            mockJsonFn.mockResolvedValue({ data: [{ database: "d", table: "t", max_parts_in_partition: 4, parts_threshold: 3000 }] });

            const result = await service.getPartsPressure(10);

            expect(result).toHaveLength(1);
            expect(result[0].insert_parts_per_min).toBe(0);
            const queries = sentQueries();
            expect(queries).toHaveLength(2);
            expect(queries[0]).toContain("system.part_log");
            expect(queries[1]).not.toContain("system.part_log");
        });

        it("does not retry an error that is not about part_log", async () => {
            mockQueryFn.mockImplementation(async () => { throw chError(241, "Memory limit exceeded"); });

            await expect(service.getPartsPressure(10)).rejects.toThrow();
            expect(sentQueries()).toHaveLength(1);
        });
    });

    describe("getInsertSizes", () => {
        const chError = (code: number, message: string): Error => Object.assign(new Error(message), { code: String(code) });
        const sentArgs = (index: number): Record<string, unknown> => mockQueryFn.mock.calls[index]?.[0] as Record<string, unknown>;

        it("passes the table as parameters, caps the time and maps the buckets", async () => {
            mockJsonFn.mockResolvedValue({ data: [{ inserts: "3", small: "1", medium: "1", large: "1", median_rows: "3000" }] });

            const result = await service.getInsertSizes("pp", "t'; DROP TABLE x --");

            expect(result).toEqual({ available: true, reason: null, hours: 24, inserts: 3, small: 1, medium: 1, large: 1, median_rows: 3000, truncated: false });
            const args = sentArgs(0);
            expect(args.query_params).toEqual({ database: "pp", table: "t'; DROP TABLE x --" });
            expect(String(args.query)).not.toContain("DROP TABLE");
            expect(args.clickhouse_settings).toMatchObject({ max_execution_time: 15 });
        });

        it("answers unavailable when part_log does not exist", async () => {
            mockQueryFn.mockImplementation(async () => { throw chError(60, "Table system.part_log does not exist. (UNKNOWN_TABLE)"); });

            const result = await service.getInsertSizes("pp", "t");

            expect(result).toMatchObject({ available: false, reason: "part_log_missing", inserts: 0 });
        });

        it("answers unavailable when the login may not read part_log", async () => {
            mockQueryFn.mockImplementation(async () => { throw chError(497, "Not enough privileges. To execute this query, it's necessary to have the grant SELECT ON system.part_log. (ACCESS_DENIED)"); });

            const result = await service.getInsertSizes("pp", "t");

            expect(result).toMatchObject({ available: false, reason: "part_log_denied" });
        });

        it("throws any other failure", async () => {
            mockQueryFn.mockImplementation(async () => { throw chError(241, "Memory limit exceeded"); });

            await expect(service.getInsertSizes("pp", "t")).rejects.toThrow();
        });
    });

    describe("getNodeRead", () => {
        it("returns the host and the size of its cluster", async () => {
            mockJsonFn.mockResolvedValue({ data: [{ host: "ch-1a", widest: ["6", "prod"] }] });

            expect(await service.getNodeRead()).toEqual({ host: "ch-1a", nodes: 6, cluster: "prod" });
        });

        it("reads one node when system.clusters may not be read", async () => {
            mockQueryFn.mockImplementation(async () => {
                throw Object.assign(new Error("Not enough privileges. necessary to have the grant SELECT ON system.clusters. (ACCESS_DENIED)"), { code: "497" });
            });

            expect(await service.getNodeRead()).toEqual({ host: "", nodes: 1, cluster: null });
        });
    });

    describe("getDdlImpact", () => {
        const parsed = { database: "demo", table: "events", kind: "update" as const, where: "id < 5" };

        it("estimates rows, parts, duration, and disk sufficiency (read-only)", async () => {
            // Consumed in order: affected-rows, parts agg, throughput, disk free.
            mockJsonFn
                .mockResolvedValueOnce({ data: [{ c: 159 }] })
                .mockResolvedValueOnce({ data: [{ parts: 300, rows: 1000, bytes: 5_000_000 }] })
                .mockResolvedValueOnce({ data: [{ bytes: 10_000_000, ms: 2000 }] })
                .mockResolvedValueOnce({ data: [{ free: 9_000_000_000 }] });

            const r = await service.getDdlImpact(parsed, "demo");

            expect(r.affected_rows).toBe(159);
            expect(r.total_rows).toBe(1000);
            expect(r.parts_to_rewrite).toBe(300);
            expect(r.bytes_to_rewrite).toBe(5_000_000);
            // throughput = 10MB / 2s = 5MB/s; duration = 5MB / 5MB/s = 1s
            expect(r.est_duration_seconds).toBeCloseTo(1, 5);
            expect(r.disk_sufficient).toBe(true);

            // First query must be the read-only count against the table — never an ALTER.
            const firstQuery = (mockQueryFn as any).mock.calls[0][0].query as string;
            expect(firstQuery).toContain("count()");
            expect(firstQuery).toContain("`demo`.`events`");
            expect(firstQuery.toUpperCase()).not.toContain("ALTER");
        });

        it("reports unknown duration (-1) when there is no mutation/merge history", async () => {
            mockJsonFn
                .mockResolvedValueOnce({ data: [{ c: 10 }] })
                .mockResolvedValueOnce({ data: [{ parts: 5, rows: 100, bytes: 1000 }] })
                .mockResolvedValueOnce({ data: [{ bytes: 0, ms: 0 }] })
                .mockResolvedValueOnce({ data: [{ free: 500 }] });

            const r = await service.getDdlImpact(parsed, "demo");

            expect(r.est_duration_seconds).toBe(-1);
            expect(r.disk_sufficient).toBe(false); // free 500 < 1000 bytes to rewrite
        });

        it("rejects an invalid table reference", async () => {
            await expect(
                service.getDdlImpact({ database: "demo", table: "bad table", kind: "delete", where: "1" }, "demo"),
            ).rejects.toThrow();
        });
    });

    describe("ping", () => {
        it("should return true on success", async () => {
            const result = await service.ping();
            expect(result).toBe(true);
        });
    });

    describe("cleanup", () => {
        it("should not close client automatically (managed by ClientManager)", async () => {
            await service.close();
            expect(mockCloseFn).not.toHaveBeenCalled();
        });
    });
});
