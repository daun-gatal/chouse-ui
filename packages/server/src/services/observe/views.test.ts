import { describe, expect, it } from "bun:test";

import { costedConsumer, filteredColumns, usageCost } from "./views";

describe("filteredColumns", () => {
  it("gives each column its share of filter hits and its place in the key", () => {
    const filters = filteredColumns({ ts: 60, tenant: 30, status: 10 }, "tenant, toStartOfHour(ts), id");
    expect(filters).toEqual([
      { column: "ts", share: 0.6, inSortingKey: true, keyPosition: 2, keyWrapped: true, keyExpression: "toStartOfHour(ts)", firstKeyExpression: "tenant" },
      { column: "tenant", share: 0.3, inSortingKey: true, keyPosition: 1, keyWrapped: false, keyExpression: null, firstKeyExpression: "tenant" },
      { column: "status", share: 0.1, inSortingKey: false, keyPosition: null, keyWrapped: false, keyExpression: null, firstKeyExpression: "tenant" },
    ]);
  });

  it("reports a later key column with the expression it sits behind", () => {
    const [id] = filteredColumns({ id: 5 }, "toDate(ts), region, id");
    expect(id).toMatchObject({ keyPosition: 3, keyWrapped: false, firstKeyExpression: "toDate(ts)", inSortingKey: true });
  });

  it("finds a column in a key whose functions take several arguments", () => {
    // The old reading stripped everything up to the last "(" and broke on this key.
    const [id] = filteredColumns({ id: 1 }, "intDiv(id, 10), ts");
    expect(id).toMatchObject({ inSortingKey: true, keyPosition: 1, keyWrapped: true, keyExpression: "intDiv(id, 10)" });
  });

  it("says not in key for a table without a sorting key", () => {
    expect(filteredColumns({ id: 3 }, "")).toEqual([
      { column: "id", share: 1, inSortingKey: false, keyPosition: null, keyWrapped: false, keyExpression: null, firstKeyExpression: null },
    ]);
  });

  it("keeps the ten most-filtered columns, and returns none when nothing was filtered", () => {
    const counts = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`c${i}`, 100 - i]));
    const filters = filteredColumns(counts, "c0");
    expect(filters).toHaveLength(10);
    expect(filters[0].column).toBe("c0");
    expect(filteredColumns({}, "id")).toEqual([]);
  });
});

describe("usageCost", () => {
  const TIB = 1024 ** 4;

  it("charges bytes read at the per-TiB rate when there is no CPU time", () => {
    expect(usageCost({ readBytes: 2 * TIB, cpuSeconds: 0 }, { perTibRead: 5, perCpuHour: 0.4 })).toBe(10);
  });

  it("charges CPU time at the per-CPU-hour rate when nothing was read", () => {
    expect(usageCost({ readBytes: 0, cpuSeconds: 5400 }, { perTibRead: 5, perCpuHour: 0.4 })).toBeCloseTo(0.6, 10);
  });

  it("adds both parts", () => {
    expect(usageCost({ readBytes: TIB / 2, cpuSeconds: 7200 }, { perTibRead: 6, perCpuHour: 0.25 })).toBeCloseTo(3.5, 10);
  });

  it("is zero at zero rates, and each rate switches only its own part", () => {
    const usage = { readBytes: 3 * TIB, cpuSeconds: 36_000 };
    expect(usageCost(usage, { perTibRead: 0, perCpuHour: 0 })).toBe(0);
    expect(usageCost(usage, { perTibRead: 0, perCpuHour: 2 })).toBe(20);
    expect(usageCost(usage, { perTibRead: 2, perCpuHour: 0 })).toBe(6);
  });

  it("applies the CPU rate: a consumer that used CPU costs more than its read part alone", () => {
    // The old formula was TiB read × rate only, so the configured CPU rate changed nothing.
    const usage = { readBytes: TIB, cpuSeconds: 3600 };
    const rates = { perTibRead: 5, perCpuHour: 3 };
    const readPartOnly = (usage.readBytes / TIB) * rates.perTibRead;
    expect(usageCost(usage, rates)).toBe(8);
    expect(usageCost(usage, rates)).toBeGreaterThan(readPartOnly);
    expect(usageCost(usage, { ...rates, perCpuHour: 6 })).toBe(11);
  });

  it("gives rows from before CPU time was collected their read part only", () => {
    expect(usageCost({ readBytes: TIB, cpuSeconds: 0 }, { perTibRead: 5, perCpuHour: 3 })).toBe(5);
  });
});

describe("costedConsumer", () => {
  it("reports CPU time in hours next to the seconds it came from", () => {
    const line = costedConsumer(
      { kind: "user", id: "u1", readBytes: 1024 ** 4, cpuSeconds: 5400 },
      "Ada",
      { perTibRead: 5, perCpuHour: 0.4 },
    );
    expect(line).toEqual({ kind: "user", id: "u1", readBytes: 1024 ** 4, cpuSeconds: 5400, cpuHours: 1.5, label: "Ada", cost: 5.6 });
  });

  it("reports zero CPU-hours for a consumer with no CPU time recorded", () => {
    const line = costedConsumer({ readBytes: 0, cpuSeconds: 0 }, "x", { perTibRead: 5, perCpuHour: 0.4 });
    expect(line.cpuHours).toBe(0);
    expect(line.cost).toBe(0);
  });
});
