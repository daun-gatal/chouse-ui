import { describe, expect, it } from "bun:test";

import {
  buildInsertSizesQuery,
  buildNodeReadQuery,
  buildPartsPressureQuery,
  DEFAULT_PARTS_TO_THROW_INSERT,
  INSERT_SIZE_MAX_INSERTS,
  partsPressureState,
  toInsertSizes,
  toNodeRead,
  toPartsPressureRow,
  unavailableInsertSizes,
} from "./partsPressure";

const flat = (sql: string): string => sql.replace(/\s+/g, " ");

describe("buildPartsPressureQuery", () => {
  const sql = flat(buildPartsPressureQuery({ windowMinutes: 10, limit: 20 }));

  it("counts the parts a merge consumed, not merge events (regression)", () => {
    // One merge of ten parts is one MergeParts event. Counting events made a
    // table that keeps up look like it gains nine parts per merge.
    expect(sql).toContain("sumIf(length(merged_from), event_type = 'MergeParts') / 10.0 AS merge_parts_per_min");
    expect(sql).not.toContain("countIf(event_type = 'MergeParts') / 10.0 AS merge_parts_per_min");
    expect(sql).toContain("countIf(event_type = 'MergeParts') / 10.0 AS merges_per_min");
    expect(sql).toContain("round(insert_parts_per_min - (merge_parts_per_min - merges_per_min), 4) AS net_parts_per_min");
  });

  it("reads finished events only: no MergePartsStart, no failed attempt", () => {
    expect(sql).toContain("event_type IN ('NewPart', 'MergeParts')");
    expect(sql).not.toContain("MergePartsStart");
    expect(sql).toContain("AND error = 0");
  });

  it("falls back to ClickHouse's real defaults, not 300", () => {
    expect(DEFAULT_PARTS_TO_THROW_INSERT).toBe(3000);
    expect(sql).toContain("if(global_throw_raw > 0, global_throw_raw, 3000) AS global_throw");
    expect(sql).not.toMatch(/\b300\b/);
    expect(sql).toMatch(/name = 'parts_to_delay_insert'\), 1000\) AS global_delay/);
    expect(sql).toMatch(/name = 'max_avg_part_size_for_too_many_parts'\), 1073741824\) AS global_guard/);
  });

  describe("per-table overrides", () => {
    const raw = buildPartsPressureQuery({ windowMinutes: 10, limit: 20 });
    /** The pattern the query hands to ClickHouse's `extract`, as a JS regex (the same syntax here). */
    const patternFor = (setting: string): RegExp => {
      const found = new RegExp(`extract\\(engine_full, '([^']*${setting}[^']*)'\\)`).exec(raw);
      if (!found) throw new Error(`no extract for ${setting}`);
      return new RegExp(found[1].replace(/\\\\/g, "\\"));
    };
    const read = (setting: string, engineFull: string): string => patternFor(setting).exec(engineFull)?.[1] ?? "";

    it("reads them from the engine clause, never from the whole CREATE statement", () => {
      expect(raw).not.toContain("create_table_query");
      for (const setting of ["parts_to_throw_insert", "parts_to_delay_insert", "max_avg_part_size_for_too_many_parts"]) {
        expect(raw).toContain(`extract(engine_full, '\\\\bSETTINGS\\\\s(?:.*,\\\\s*)?${setting}\\\\s*=\\\\s*(\\\\d+)')`);
      }
    });

    // `engine_full` as ClickHouse 23.8 and 25.8 print it for these tables.
    it("reads a table's own setting wherever it sits in the list", () => {
      const engineFull = "MergeTree PARTITION BY id % 3 ORDER BY id TTL toDate(0) + id SETTINGS parts_to_throw_insert = 444, parts_to_delay_insert = 222, index_granularity = 1024";
      expect(read("parts_to_throw_insert", engineFull)).toBe("444");
      expect(read("parts_to_delay_insert", engineFull)).toBe("222");
      expect(read("max_avg_part_size_for_too_many_parts", engineFull)).toBe("");
      expect(read("max_avg_part_size_for_too_many_parts", "MergeTree ORDER BY id SETTINGS inactive_parts_to_throw_insert = 9, max_avg_part_size_for_too_many_parts = 123, index_granularity = 8192")).toBe("123");
    });

    it("does not read inactive_parts_to_throw_insert as the reject threshold", () => {
      expect(read("parts_to_throw_insert", "MergeTree ORDER BY id SETTINGS inactive_parts_to_throw_insert = 77, index_granularity = 8192")).toBe("");
      expect(read("parts_to_throw_insert", "MergeTree ORDER BY id SETTINGS index_granularity = 8192, inactive_parts_to_throw_insert = 77")).toBe("");
    });

    it("is empty for a table with no override, whatever its columns or comment say", () => {
      // The whole statement: CREATE TABLE d.pp1 (`id` UInt64 COMMENT 'SETTINGS parts_to_throw_insert = 5', `s` String DEFAULT 'parts_to_delay_insert = 7')
      // ENGINE = MergeTree ORDER BY id SETTINGS index_granularity = 8192 COMMENT 'table says SETTINGS parts_to_throw_insert = 9'
      const engineFull = "MergeTree ORDER BY id SETTINGS index_granularity = 8192";
      expect(read("parts_to_throw_insert", engineFull)).toBe("");
      expect(read("parts_to_delay_insert", engineFull)).toBe("");
      expect(read("parts_to_throw_insert", "MergeTree ORDER BY id")).toBe("");
    });
  });

  it("computes the state and holds no ETA for a table the limit does not apply to", () => {
    expect(sql).toContain("'not_applicable'");
    expect(sql).toContain("'rejecting'");
    expect(sql).toContain("'delaying'");
    expect(sql).toContain("net_parts_per_min > 0 AND state != 'not_applicable'");
  });

  it("clamps the window and the limit to integers", () => {
    const wild = flat(buildPartsPressureQuery({ windowMinutes: 99999.7, limit: Number.NaN }));
    expect(wild).toContain("INTERVAL 1440 MINUTE");
    expect(wild).toContain("LIMIT 20");
    expect(flat(buildPartsPressureQuery({ windowMinutes: -5, limit: 50 }))).toContain("INTERVAL 1 MINUTE");
  });

  it("leaves system.part_log out when asked", () => {
    const without = buildPartsPressureQuery({ windowMinutes: 10, limit: 20, withPartLog: false });
    expect(without).not.toContain("system.part_log");
    expect(without).toContain("system.parts");
  });
});

describe("partsPressureState", () => {
  const base = { max_parts_in_partition: 10, parts_threshold: 3000, parts_to_delay_insert: 1000, max_avg_part_size_for_too_many_parts: 1073741824, avg_part_bytes: 1000 };

  it("is ok below the delay threshold", () => {
    expect(partsPressureState(base)).toBe("ok");
    expect(partsPressureState({ ...base, max_parts_in_partition: 999 })).toBe("ok");
  });

  it("is delaying from the delay threshold and rejecting from the reject threshold", () => {
    expect(partsPressureState({ ...base, max_parts_in_partition: 1000 })).toBe("delaying");
    expect(partsPressureState({ ...base, max_parts_in_partition: 2999 })).toBe("delaying");
    expect(partsPressureState({ ...base, max_parts_in_partition: 3000 })).toBe("rejecting");
  });

  it("never delays when parts_to_delay_insert is 0", () => {
    expect(partsPressureState({ ...base, parts_to_delay_insert: 0, max_parts_in_partition: 2999 })).toBe("ok");
  });

  it("does not apply when parts average above the guard, unless the guard is off", () => {
    const large = { ...base, max_parts_in_partition: 5000, avg_part_bytes: 2 * 1073741824 };
    expect(partsPressureState(large)).toBe("not_applicable");
    expect(partsPressureState({ ...large, max_avg_part_size_for_too_many_parts: 0 })).toBe("rejecting");
    expect(partsPressureState({ ...large, avg_part_bytes: 1073741824 })).toBe("rejecting");
  });
});

describe("toPartsPressureRow", () => {
  it("coerces ClickHouse's text numbers and keeps the state it sent", () => {
    const row = toPartsPressureRow({
      database: "default", table: "events", active_parts: "1250", max_parts_in_partition: "1200", rows: "1000000", bytes: "5000000",
      merges_running: "1", insert_parts_per_min: 12, merge_parts_per_min: 10, merges_per_min: 1, parts_threshold: 3000,
      parts_to_delay_insert: 1000, max_avg_part_size_for_too_many_parts: "1073741824", avg_part_bytes: 4166.6, state: "delaying",
      net_parts_per_min: 3, eta_minutes: 600,
    });
    expect(row).toEqual({
      database: "default", table: "events", active_parts: 1250, max_parts_in_partition: 1200, rows: 1000000, bytes: 5000000,
      merges_running: 1, insert_parts_per_min: 12, merge_parts_per_min: 10, merges_per_min: 1, parts_threshold: 3000,
      parts_to_delay_insert: 1000, max_avg_part_size_for_too_many_parts: 1073741824, avg_part_bytes: 4166.6, state: "delaying",
      net_parts_per_min: 3, eta_minutes: 600,
    });
  });

  it("derives the state when the row has none, and keeps -1 for a missing ETA", () => {
    const row = toPartsPressureRow({ database: "d", table: "t", max_parts_in_partition: 3100, parts_threshold: 3000, parts_to_delay_insert: 1000, state: "nonsense" });
    expect(row.state).toBe("rejecting");
    expect(row.eta_minutes).toBe(-1);
    expect(toPartsPressureRow({ eta_minutes: -1, net_parts_per_min: -2 }).eta_minutes).toBe(-1);
  });
});

describe("insert sizes", () => {
  it("names the table by parameter and counts one insert per query id", () => {
    const sql = flat(buildInsertSizesQuery());
    expect(sql).toContain("database = {database:String}");
    expect(sql).toContain("table = {table:String}");
    expect(sql).toContain("GROUP BY if(query_id != '', query_id, part_name)");
    expect(sql).toContain("event_type = 'NewPart'");
    expect(sql).toContain("INTERVAL 24 HOUR");
    expect(sql).toContain(`LIMIT ${INSERT_SIZE_MAX_INSERTS}`);
    expect(sql).toContain("countIf(insert_rows < 1000) AS small");
    expect(sql).toContain("countIf(insert_rows >= 1000 AND insert_rows <= 100000) AS medium");
    expect(sql).toContain("countIf(insert_rows > 100000) AS large");
  });

  it("maps a result row, an empty result and the cap", () => {
    expect(toInsertSizes({ inserts: "3", small: "1", medium: "1", large: "1", median_rows: "3000" })).toEqual({
      available: true, reason: null, hours: 24, inserts: 3, small: 1, medium: 1, large: 1, median_rows: 3000, truncated: false,
    });
    expect(toInsertSizes(undefined).inserts).toBe(0);
    expect(toInsertSizes({ inserts: INSERT_SIZE_MAX_INSERTS }).truncated).toBe(true);
    expect(unavailableInsertSizes("part_log_missing")).toMatchObject({ available: false, reason: "part_log_missing", inserts: 0 });
  });
});

describe("node read", () => {
  it("counts the nodes of the clusters this node is in", () => {
    const sql = flat(buildNodeReadQuery());
    expect(sql).toContain("hostName() AS host");
    expect(sql).toContain("uniqExact(host_name, port) AS nodes");
    expect(sql).toContain("HAVING max(is_local) = 1");
  });

  it("maps the tuple ClickHouse returns, as numbers or as text", () => {
    expect(toNodeRead({ host: "ch-1a", widest: [6, "prod"] })).toEqual({ host: "ch-1a", nodes: 6, cluster: "prod" });
    expect(toNodeRead({ host: "ch-1a", widest: ["6", "prod"] })).toEqual({ host: "ch-1a", nodes: 6, cluster: "prod" });
  });

  it("reads one node when the server lists no cluster or sends nothing", () => {
    expect(toNodeRead({ host: "solo", widest: [0, ""] })).toEqual({ host: "solo", nodes: 1, cluster: null });
    expect(toNodeRead(undefined)).toEqual({ host: "", nodes: 1, cluster: null });
  });
});
