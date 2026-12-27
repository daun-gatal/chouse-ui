/**
 * The usage collector's rollups and the cost built from them, on a real
 * (SQLite) evidence store: CPU seconds are stored beside bytes, add up across
 * runs, and reach a consumer's cost at the per-CPU-hour rate.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";

import { closeDatabase } from "../../../rbac/db";
import { runMigrations } from "../../../rbac/db/migrations";
import * as h from "../../../rbac/db/migrationTestHarness";
import { executorOverClient, serviceActor, type ClientLike } from "../../chExecutor";
import type { CollectorContext } from "../collector";
import { capacity } from "../views";
import { LOG_FLUSH_LAG_MS, usageCollector, type UsageReadRow } from "./usage";

const CONNECTION = "conn-usage";
const DAY = 86_400_000;
const NOW = Date.now();
const TODAY = Math.floor(NOW / DAY) * DAY;
const TIB = 1024 ** 4;

const group = (tbl: string, tableCount: number, reads: number, bytes: number, cpuSeconds: number): UsageReadRow => ({
  tbl, table_count: tableCount, src: "", job_id: "", pat_id: "", rbac_user_id: "", user: "etl", client: "dbt", day_ms: TODAY, reads, bytes, cpu_seconds: cpuSeconds,
});

/** A context whose ClickHouse answers the reads query with `rows` and every other query with nothing. */
function context(rows: UsageReadRow[], nowMs: number): CollectorContext {
  const watermarks = new Map<string, number>();
  const client = {
    query: async ({ query }: { query: string }) => ({
      query_id: "q",
      response_headers: {},
      json: async () => (query.includes("AS cpu_seconds") ? rows : []),
    }),
  } as unknown as ClientLike;
  return {
    connection: { id: CONNECTION, name: "lab" } as CollectorContext["connection"],
    client: executorOverClient(() => client, serviceActor("collector")),
    capabilities: {} as CollectorContext["capabilities"],
    nowMs,
    getWatermark: async (step = "") => watermarks.get(step) ?? 0,
    setWatermark: async (value, step = "") => { watermarks.set(step, value); },
  };
}

async function rollups(): Promise<Array<{ table: string; reads: number; bytes: number; cpu: number }>> {
  const rows = await h.rawAll(sql`SELECT database_name, table_name, reads, read_bytes, cpu_seconds FROM obs_usage_rollups
    WHERE connection_id = ${CONNECTION} AND principal_kind <> '_filters' ORDER BY database_name, table_name`);
  return rows.map((r) => ({ table: `${String(r.database_name)}.${String(r.table_name)}`, reads: Number(r.reads), bytes: Number(r.read_bytes), cpu: Number(r.cpu_seconds) }));
}

beforeAll(async () => {
  await h.freshDatabase("sqlite");
  await runMigrations({ skipSeed: true });
}, 60_000);

afterAll(async () => {
  await closeDatabase();
});

describe("usage rollups", () => {
  it("stores each table's share of bytes and CPU seconds, and adds the next run to it", async () => {
    // One join over two tables (1 TiB, 3600 CPU s) and one single-table query (1 TiB, 1800 CPU s), all by one client.
    const first = [group("shop.orders", 2, 1, TIB, 3600), group("shop.items", 2, 1, TIB, 3600), group("shop.orders", 1, 1, TIB, 1800)];
    await usageCollector.run(context(first, NOW));
    expect(await rollups()).toEqual([
      { table: "shop.items", reads: 1, bytes: TIB / 2, cpu: 1800 },
      { table: "shop.orders", reads: 2, bytes: TIB * 1.5, cpu: 3600 },
    ]);

    await usageCollector.run(context([group("shop.items", 1, 2, TIB / 2, 900)], NOW + LOG_FLUSH_LAG_MS));
    expect(await rollups()).toEqual([
      { table: "shop.items", reads: 3, bytes: TIB, cpu: 2700 },
      { table: "shop.orders", reads: 2, bytes: TIB * 1.5, cpu: 3600 },
    ]);
  });

  it("charges a consumer for its bytes and its CPU time at the configured rates", async () => {
    await h.rawRun(sql`DELETE FROM obs_cost_rates`);
    await h.rawRun(sql`INSERT INTO obs_cost_rates (id, currency, per_tib_read, per_cpu_hour) VALUES (1, 'EUR', 4, 2)`);
    const result = await capacity(CONNECTION, () => true, true);
    const cost = result.cost as { currency: string; perTibRead: number; perCpuHour: number; byConsumer: Array<{ kind: string; id: string; readBytes: number; cpuSeconds: number; cost: number }> };
    expect(cost).toMatchObject({ currency: "EUR", perTibRead: 4, perCpuHour: 2 });
    expect(cost.byConsumer).toHaveLength(1);
    // 2.5 TiB × 4 + (6300 s = 1.75 h) × 2. The read part alone, which is all that was charged before, is 10.
    expect(cost.byConsumer[0]).toMatchObject({ kind: "client", id: "etl|dbt", readBytes: TIB * 2.5, cpuSeconds: 6300 });
    expect(cost.byConsumer[0].cost).toBeCloseTo(13.5, 10);
  });

  it("charges rows from before CPU time was collected for their bytes only", async () => {
    await h.rawRun(sql`INSERT INTO obs_usage_rollups (connection_id, database_name, table_name, principal_kind, principal_id, day, reads, read_bytes, filter_columns)
      VALUES ('conn-old', 'shop', 'orders', 'client', 'etl|dbt', ${TODAY}, 5, ${TIB}, '{}')`);
    const result = await capacity("conn-old", () => true, true);
    const cost = result.cost as { byConsumer: Array<{ cpuSeconds: number; cost: number }> };
    expect(cost.byConsumer[0]).toMatchObject({ cpuSeconds: 0, cost: 4 });
  });

  it("returns no cost section to a caller who may not see cost", async () => {
    expect((await capacity(CONNECTION, () => true, false)).cost).toBeNull();
  });
});
