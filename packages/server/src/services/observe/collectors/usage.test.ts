import { describe, expect, it } from "bun:test";

import { attributedBytes, attributedCpuSeconds, LOG_FLUSH_LAG_MS, mergeShapeDay, SHAPE_BACKFILL_STEP_DAYS, SHAPE_WINDOW_DAYS, shapePlan, usageReadsQuery, usageRollup, type UsageReadRow } from "./usage";

const DAY = 24 * 3600 * 1000;
const STEP = SHAPE_BACKFILL_STEP_DAYS * DAY;
const NOW = 1_800_000_000_000;
const UNTIL = NOW - LOG_FLUSH_LAG_MS;
const RUN = 15 * 60 * 1000;

describe("usage shapes plan", () => {
  it("starts with the newest days on the first run", () => {
    expect(shapePlan(0, 0, NOW, UNTIL)).toEqual({ windows: [{ from: UNTIL - STEP, to: UNTIL }], high: UNTIL, low: UNTIL - STEP, reset: false });
  });

  it("then reads what is new and fills in one older step per run until it spans 30 days", () => {
    let { high, low } = shapePlan(0, 0, NOW, UNTIL);
    const covered: Array<{ from: number; to: number }> = [{ from: low, to: high }];
    let now = NOW;
    for (let run = 0; run < 20; run++) {
      now += RUN;
      const plan = shapePlan(high, low, now, now - LOG_FLUSH_LAG_MS);
      expect(plan.reset).toBe(false);
      for (const w of plan.windows) expect(w.to - w.from).toBeLessThanOrEqual(STEP);
      covered.push(...plan.windows);
      ({ high, low } = plan);
    }
    expect(high).toBe(now - LOG_FLUSH_LAG_MS);
    // Ten 3-day steps in: the rollups span the full 30 days.
    expect(low).toBeLessThanOrEqual(now - SHAPE_WINDOW_DAYS * DAY);
    // The windows never overlap (rollups add up) and leave no gap.
    const sorted = [...covered].sort((a, b) => a.from - b.from);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i].from).toBe(sorted[i - 1].to);
  });

  it("only reads new rows once 30 days are covered", () => {
    const low = NOW - SHAPE_WINDOW_DAYS * DAY;
    const plan = shapePlan(UNTIL - RUN, low, NOW, UNTIL);
    expect(plan.windows).toEqual([{ from: UNTIL - RUN, to: UNTIL }]);
    expect(plan.low).toBe(low);
  });

  it("restarts from the newest step after a pause longer than a step, instead of one long read", () => {
    const plan = shapePlan(UNTIL - 10 * DAY, UNTIL - 40 * DAY, NOW, UNTIL);
    expect(plan).toEqual({ windows: [{ from: UNTIL - STEP, to: UNTIL }], high: UNTIL, low: UNTIL - STEP, reset: true });
  });

  it("reads nothing new when run again within the flush lag", () => {
    const plan = shapePlan(UNTIL, NOW - SHAPE_WINDOW_DAYS * DAY, NOW, UNTIL);
    expect(plan.windows).toEqual([]);
  });
});

describe("mergeShapeDay", () => {
  it("adds runs and rows, keeps the larger user count and the first sample", () => {
    const merged = mergeShapeDay(
      { runs: 30, users: 4, p95Ms: 100, readRowsSum: 3000, sample: "SELECT a" },
      { runs: 10, users: 6, p95Ms: 300, readRowsSum: 500, sample: "SELECT b" },
    );
    expect(merged).toEqual({ runs: 40, users: 6, p95Ms: 150, readRowsSum: 3500, sample: "SELECT a" });
  });

  it("takes the new window as is when nothing is stored", () => {
    const add = { runs: 5, users: 1, p95Ms: 12, readRowsSum: 50, sample: null };
    expect(mergeShapeDay(undefined, add)).toEqual(add);
    expect(mergeShapeDay({ runs: 0, users: 0, p95Ms: 0, readRowsSum: 0, sample: null }, add)).toEqual(add);
  });

  it("fills a missing sample from the new window", () => {
    expect(mergeShapeDay({ runs: 1, users: 1, p95Ms: 1, readRowsSum: 1, sample: null }, { runs: 1, users: 1, p95Ms: 1, readRowsSum: 1, sample: "SELECT x" }).sample).toBe("SELECT x");
  });
});

describe("attributedBytes", () => {
  const group = (tbl: string, tableCount: number, reads: number, bytes: number): { tbl: string; table_count: number; reads: number; bytes: number } => ({ tbl, table_count: tableCount, reads, bytes });

  it("counts a query that read several tables once in its consumer's total", () => {
    // One join over two tables that read 3000 bytes, and one single-table query that read 1000:
    // query_log reports the join's 3000 on both of its tables.
    const rows = [group("d.a", 2, 1, 3000), group("d.b", 2, 1, 3000), group("d.a", 1, 1, 1000)];
    const total = rows.reduce((sum, r) => sum + attributedBytes(r), 0);
    expect(total).toBe(4000);
  });

  it("gives each table an equal share of a query's bytes", () => {
    expect(attributedBytes(group("d.a", 2, 1, 3000))).toBe(1500);
    expect(attributedBytes(group("d.a", 3, 4, 9000))).toBe(3000);
    expect(attributedBytes(group("d.a", 1, 7, 700))).toBe(700);
  });

  it("never divides by zero", () => {
    expect(attributedBytes({ bytes: 500, table_count: 0 })).toBe(500);
  });
});

describe("attributedCpuSeconds", () => {
  it("splits a query's CPU time like its bytes, so a consumer's total counts each query once", () => {
    // A join over two tables that used 6 CPU seconds, and a single-table query that used 1.
    const rows = [{ cpu_seconds: 6, table_count: 2 }, { cpu_seconds: 6, table_count: 2 }, { cpu_seconds: 1, table_count: 1 }];
    expect(rows.reduce((sum, r) => sum + attributedCpuSeconds(r), 0)).toBe(7);
    expect(attributedCpuSeconds({ cpu_seconds: 9, table_count: 3 })).toBe(3);
  });

  it("reads a missing or unusable figure as no CPU time", () => {
    expect(attributedCpuSeconds({ cpu_seconds: 4, table_count: 0 })).toBe(4);
    expect(attributedCpuSeconds({ cpu_seconds: Number.NaN, table_count: 2 })).toBe(0);
    // An older row shape without the column.
    expect(attributedCpuSeconds({ table_count: 1 } as unknown as UsageReadRow)).toBe(0);
  });
});

describe("usage reads statement", () => {
  const query = usageReadsQuery();

  it("reads CPU seconds from ProfileEvents, summed per group and in seconds", () => {
    expect(query).toContain("sum(ProfileEvents['OSCPUVirtualTimeMicroseconds']) / 1e6 AS cpu_seconds");
  });

  it("keeps the per-table split inputs and the window parameters", () => {
    expect(query).toContain("length(user_tables) AS table_count");
    expect(query).toContain("sum(read_bytes) AS bytes");
    expect(query).toContain("{since:Int64}");
    expect(query).toContain("{until:Int64}");
    expect(query).toMatch(/GROUP BY tbl, table_count, /);
  });
});

describe("usageRollup", () => {
  // ClickHouse sends UInt64 as strings in JSON; the row is typed as numbers but arrives like this.
  const row = { tbl: "shop.order.items", src: "", job_id: "", pat_id: "", rbac_user_id: "u-1", user: "svc", client: "chouse", day_ms: "1800000000000", table_count: "2", reads: "3", bytes: "4096", cpu_seconds: 1.5 } as unknown as UsageReadRow;

  it("maps a query_log group to its rollup row, with the table's share of bytes and CPU", () => {
    expect(usageRollup(row)).toEqual({
      database: "shop", table: "order.items", principalKind: "person", principalId: "u-1",
      day: 1_800_000_000_000, reads: 3, readBytes: 2048, cpuSeconds: 0.75,
    });
  });

  it("attributes to a job, and to an outside client by user and client name", () => {
    expect(usageRollup({ ...row, src: "scheduled_query", job_id: "job-9" })).toMatchObject({ principalKind: "job", principalId: "job-9" });
    expect(usageRollup({ ...row, rbac_user_id: "", client: "dbt" })).toMatchObject({ principalKind: "client", principalId: "svc|dbt" });
  });
});
