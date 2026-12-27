import { describe, expect, it } from "bun:test";

import { exceptionName, replicaTable, SnapshotTableGate, snapshotRows } from "./fleetSnapshotAccess";

describe("replicaTable", () => {
  it("reads database and table from database.table.replica", () => {
    expect(replicaTable("shop.orders.r1")).toEqual({ database: "shop", table: "orders" });
  });

  it("does not guess when a name holds a dot or a part is missing", () => {
    for (const value of ["my.db.events.r1", "orders.r1", "orders", "", "shop..r1", ".orders.r1", "shop.orders.", null, undefined, 7]) {
      expect(replicaTable(value)).toBeNull();
    }
  });
});

describe("snapshotRows", () => {
  it("keeps row objects and drops anything else", () => {
    expect(snapshotRows([{ a: 1 }, null, "x", [1], { b: 2 }])).toEqual([{ a: 1 }, { b: 2 }]);
    expect(snapshotRows({ a: 1 })).toEqual([]);
    expect(snapshotRows("nope")).toEqual([]);
  });
});

describe("SnapshotTableGate for an administrator", () => {
  // No rule is read for an administrator, so this needs no database.
  const gate = new SnapshotTableGate({ userId: "admin", admin: true });

  it("returns every metric's rows as stored", async () => {
    const parts = [{ database: "finance", table: "salaries" }, { table: "unnamed" }];
    expect(await gate.visible("c1", "parts_pressure", parts)).toEqual({ data: parts, hiddenRows: 0 });
    const summary = [{ max_lag_replica: "my.db.events.r1" }];
    expect(await gate.visible("c1", "summary", summary)).toEqual({ data: summary, hiddenRows: 0 });
  });
});

describe("exceptionName", () => {
  it("reads the error's name from the end of an exception text", () => {
    expect(exceptionName("Code: 60. DB::Exception: Unknown table 'x'. (UNKNOWN_TABLE) (version 25.8.1.1 (official build))")).toBe("UNKNOWN_TABLE");
    expect(exceptionName("Code: 241. DB::Exception: Memory limit exceeded. (MEMORY_LIMIT_EXCEEDED)")).toBe("MEMORY_LIMIT_EXCEEDED");
    expect(exceptionName("Code: 62. DB::Exception: Syntax error near 'x'. (SYNTAX_ERROR) (version 23.8.16.16 (official build)) ")).toBe("SYNTAX_ERROR");
  });

  it("is null when the text was cut before the name, or holds none", () => {
    for (const value of ["Code: 241. DB::Exception: Memory limit exceeded while executing SELECT (a) FROM t", "(lowercase)", "", null, undefined, 7]) {
      expect(exceptionName(value)).toBeNull();
    }
  });
});

describe("SnapshotTableGate and other people's statements", () => {
  // Neither metric names a table, so no data access rule is read and this needs no database.
  const running = [{ query_id: "q1", user: "etl", query_preview: "SELECT secret FROM vault", elapsed_seconds: 12, memory_usage: 5 }];
  const failed = [{ event_time_str: "t", exception_code: 60, exception_preview: "Code: 60. DB::Exception: Unknown table vault. (UNKNOWN_TABLE)", user: "etl", query_id: "q2" }];

  it("blanks the statement and flags it for a viewer who may not read everyone's statements", async () => {
    for (const viewer of [{ userId: "u", admin: false }, { userId: "u", admin: false, allQueryText: false }]) {
      const gate = new SnapshotTableGate(viewer);
      for (const metric of ["longest_query", "top_memory_query"]) {
        expect(await gate.visible("c1", metric, running)).toEqual({ data: [{ query_id: "q1", user: "etl", query_preview: "", query_preview_hidden: true, elapsed_seconds: 12, memory_usage: 5 }], hiddenRows: 0 });
      }
    }
  });

  it("blanks the error text, keeps the code and adds the error's name", async () => {
    const gate = new SnapshotTableGate({ userId: "u", admin: false });
    expect(await gate.visible("c1", "last_exception", failed)).toEqual({
      data: [{ event_time_str: "t", exception_code: 60, exception_preview: "", exception_preview_hidden: true, exception_name: "UNKNOWN_TABLE", user: "etl", query_id: "q2" }],
      hiddenRows: 0,
    });
  });

  it("returns the rows as stored with the permission, and does not change the stored rows otherwise", async () => {
    const allowed = new SnapshotTableGate({ userId: "u", admin: false, allQueryText: true });
    expect((await allowed.visible("c1", "longest_query", running)).data).toBe(running);
    expect((await allowed.visible("c1", "last_exception", failed)).data).toBe(failed);
    await new SnapshotTableGate({ userId: "u", admin: false }).visible("c1", "longest_query", running);
    expect(running[0].query_preview).toBe("SELECT secret FROM vault");
  });

  it("handles an empty payload", async () => {
    const gate = new SnapshotTableGate({ userId: "u", admin: false });
    expect(await gate.visible("c1", "longest_query", [])).toEqual({ data: [], hiddenRows: 0 });
    expect(await gate.visible("c1", "last_exception", [])).toEqual({ data: [], hiddenRows: 0 });
  });

  it("allows schema_totals through and fails closed for unknown metrics", async () => {
    const gate = new SnapshotTableGate({ userId: "u", admin: false });
    const rows = [{ database: "shop", table_count: 5 }];
    expect(await gate.visible("c1", "schema_totals", rows)).toEqual({ data: rows, hiddenRows: 0 });
    expect(await gate.visible("c1", "unknown_metric", rows)).toEqual({ data: [], hiddenRows: 1 });
  });
});
