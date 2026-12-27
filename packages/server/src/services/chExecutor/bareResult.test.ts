import { describe, expect, it } from "bun:test";
import { Readable } from "node:stream";

import { ClickHouseError, ResultSet, type DataFormat } from "@clickhouse/client";

import { cappedBody, cappedResult, overflowError, planBareRead, resultLimits, splitTypeArguments, unquoteFor } from "./bareResult";
import { POOL_BASE_SETTINGS } from "./clientPool";

/** A server answer: the lines of a response, split into chunks as a socket would deliver them. */
function answer(format: DataFormat, lines: string[], headers: Record<string, string> = {}): { source: ResultSet<"JSONEachRow">; closed: () => boolean } {
  const text = lines.map((line) => `${line}\n`).join("");
  const chunks: Buffer[] = [];
  for (let i = 0; i < text.length; i += 37) chunks.push(Buffer.from(text.slice(i, i + 37)));
  const body = Readable.from(chunks, { objectMode: false });
  return { source: new ResultSet(body, format, "chouse:p:u1:q", () => undefined, headers) as ResultSet<"JSONEachRow">, closed: () => body.destroyed };
}

function numbers(count: number): string[] {
  return ['["n","s"]', '["UInt64","String"]', ...Array.from({ length: count }, (_, i) => `["${i}","row ${i}"]`)];
}

describe("resultLimits", () => {
  it("is the pool's ceilings unless the request set its own", () => {
    expect(resultLimits({}, POOL_BASE_SETTINGS)).toEqual({ maxRows: 10_000, maxBytes: 10_000_000, overflow: "break" });
    expect(resultLimits({ max_result_rows: 500, max_result_bytes: 0, result_overflow_mode: "throw" }, POOL_BASE_SETTINGS)).toEqual({ maxRows: 500, maxBytes: 0, overflow: "throw" });
    expect(resultLimits({ max_result_rows: undefined }, POOL_BASE_SETTINGS).maxRows).toBe(10_000);
  });

  it("has no ceiling, and ClickHouse's default mode, when nothing set one", () => {
    expect(resultLimits({})).toEqual({ maxRows: 0, maxBytes: 0, overflow: "throw" });
  });
});

describe("planBareRead", () => {
  it("asks for a row a line with types when the caller wants JSON or JSONEachRow", () => {
    expect(planBareRead("JSON", {})).toMatchObject({ wireFormat: "JSONCompactEachRowWithNamesAndTypes", shape: "json", headerLines: 2, unquote64: false });
    expect(planBareRead("JSONEachRow", { output_format_json_quote_64bit_integers: 0 })).toMatchObject({ wireFormat: "JSONCompactEachRowWithNamesAndTypes", shape: "rows", unquote64: true });
    expect(planBareRead("JSONEachRow", { output_format_json_quote_64bit_integers: 1 }).unquote64).toBe(false);
  });

  it("leaves any other format as it is and knows its header lines", () => {
    expect(planBareRead("JSONCompactEachRowWithNamesAndTypes", {})).toMatchObject({ wireFormat: "JSONCompactEachRowWithNamesAndTypes", shape: "lines", headerLines: 2 });
    expect(planBareRead("CSVWithNames", {})).toMatchObject({ wireFormat: "CSVWithNames", shape: "lines", headerLines: 1 });
    expect(planBareRead("TabSeparatedRaw", {})).toMatchObject({ shape: "lines", headerLines: 0 });
  });
});

describe("unquoteFor", () => {
  it("turns quoted wide integers into numbers, wherever the type holds them", () => {
    expect(unquoteFor("UInt64")?.("5")).toBe(5);
    expect(unquoteFor("Int64")?.("-3")).toBe(-3);
    expect(unquoteFor("UInt128")?.("5")).toBe(5);
    expect(unquoteFor("Int256")?.("-9")).toBe(-9);
    expect(unquoteFor("Nullable(UInt64)")?.(null)).toBeNull();
    expect(unquoteFor("LowCardinality(Nullable(UInt64))")?.("4")).toBe(4);
    expect(unquoteFor("Array(UInt64)")?.(["1", "2"])).toEqual([1, 2]);
    expect(unquoteFor("Map(String, UInt64)")?.({ k: "2" })).toEqual({ k: 2 });
    expect(unquoteFor("Tuple(UInt64, String)")?.(["3", "7"])).toEqual([3, "7"]);
    expect(unquoteFor("Tuple(n UInt64, s String)")?.({ n: "3", s: "7" })).toEqual({ n: 3, s: "7" });
    expect(unquoteFor("Tuple(n UInt64, s String)")?.(["3", "7"])).toEqual([3, "7"]);
    expect(unquoteFor("Array(Tuple(a Array(Int64), b DateTime64(3, 'UTC')))")?.([{ a: ["1"], b: "2024-01-01 00:00:00.000" }])).toEqual([{ a: [1], b: "2024-01-01 00:00:00.000" }]);
  });

  it("leaves every other type alone, digits or not", () => {
    for (const type of ["String", "UInt32", "Float64", "Decimal(18, 2)", "DateTime64(3, 'UTC')", "Array(String)", "Map(String, String)", "Tuple(String, UInt8)", "Enum8('UInt64' = 1)", "AggregateFunction(sum, UInt64)"]) {
      expect(unquoteFor(type)).toBeNull();
    }
    expect(unquoteFor("UInt64")?.("not a number")).toBe("not a number");
    expect(unquoteFor("UInt64")?.(7)).toBe(7);
  });

  it("splits type arguments at top-level commas only", () => {
    expect(splitTypeArguments("String, Map(String, UInt64), Enum8('a,b' = 1, 'c)' = 2)")).toEqual(["String", "Map(String, UInt64)", "Enum8('a,b' = 1, 'c)' = 2)"]);
  });
});

describe("cappedResult", () => {
  it("gives a JSON caller one document with meta, rows and statistics", async () => {
    const { source } = answer("JSONCompactEachRowWithNamesAndTypes", numbers(3), { "x-clickhouse-summary": '{"read_rows":"3","read_bytes":"24"}' });
    const result = cappedResult(source, "JSON", planBareRead("JSON", {}), () => undefined);
    expect(result.query_id).toBe("chouse:p:u1:q");
    const json = (await result.json()) as unknown as { meta: unknown; data: unknown[]; rows: number; statistics: { elapsed: number; rows_read: number; bytes_read: number } };
    expect(json.meta).toEqual([{ name: "n", type: "UInt64" }, { name: "s", type: "String" }]);
    expect(json.data).toEqual([{ n: "0", s: "row 0" }, { n: "1", s: "row 1" }, { n: "2", s: "row 2" }]);
    expect(json.rows).toBe(3);
    expect(json.statistics.rows_read).toBe(3);
    expect(json.statistics.bytes_read).toBe(24);
    expect(json.statistics.elapsed).toBeGreaterThanOrEqual(0);
  });

  it("gives a JSONEachRow caller its rows, and numbers for the wide integers it asked unquoted", async () => {
    const { source } = answer("JSONCompactEachRowWithNamesAndTypes", numbers(2));
    const rows = await cappedResult(source, "JSONEachRow", planBareRead("JSONEachRow", { output_format_json_quote_64bit_integers: 0 }), () => undefined).json();
    expect(rows).toEqual([{ n: 0, s: "row 0" }, { n: 1, s: "row 1" }]);
  });

  it("is an empty result when the statement returned no rows, or nothing at all", async () => {
    const none = cappedResult(answer("JSONCompactEachRowWithNamesAndTypes", numbers(0)).source, "JSON", planBareRead("JSON", {}), () => undefined);
    expect(await none.json()).toMatchObject({ meta: [{ name: "n", type: "UInt64" }, { name: "s", type: "String" }], data: [], rows: 0 });
    const nothing = cappedResult(answer("JSONCompactEachRowWithNamesAndTypes", []).source, "JSON", planBareRead("JSON", {}), () => undefined);
    expect(await nothing.json()).toMatchObject({ meta: [], data: [], rows: 0 });
    expect(await cappedResult(answer("JSONCompactEachRowWithNamesAndTypes", []).source, "JSONEachRow", planBareRead("JSONEachRow", {}), () => undefined).json()).toEqual([]);
  });

  it("cuts a result at the row ceiling, stops the statement and lets go of the response (break)", async () => {
    const { source, closed } = answer("JSONCompactEachRowWithNamesAndTypes", numbers(50_000));
    let stopped = 0;
    const result = cappedResult(source, "JSON", planBareRead("JSON", {}, POOL_BASE_SETTINGS), () => stopped++);
    const json = (await result.json()) as unknown as { data: unknown[]; rows: number };
    expect(json.data).toHaveLength(10_000);
    expect(json.rows).toBe(10_000);
    expect(stopped).toBe(1);
    expect(closed()).toBe(true);
  });

  it("does not stop a statement whose result fits exactly", async () => {
    let stopped = 0;
    const result = cappedResult(answer("JSONCompactEachRowWithNamesAndTypes", numbers(5)).source, "JSONEachRow", planBareRead("JSONEachRow", { max_result_rows: 5, result_overflow_mode: "break" }), () => stopped++);
    expect(await result.json()).toHaveLength(5);
    expect(stopped).toBe(0);
  });

  it("cuts a result at the size ceiling (break)", async () => {
    const lines = numbers(1000);
    let stopped = 0;
    const result = cappedResult(answer("JSONCompactEachRowWithNamesAndTypes", lines).source, "JSONEachRow", planBareRead("JSONEachRow", { max_result_rows: 0, max_result_bytes: 200, result_overflow_mode: "break" }), () => stopped++);
    const rows = await result.json();
    const kept = lines.slice(0, 2 + rows.length).reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
    expect(rows.length).toBeGreaterThan(0);
    expect(kept).toBeLessThanOrEqual(200);
    expect(kept + Buffer.byteLength(lines[2 + rows.length]) + 1).toBeGreaterThan(200);
    expect(stopped).toBe(1);
  });

  it("fails as ClickHouse does when the mode is throw, and stops the statement", async () => {
    for (const settings of [{ max_result_rows: 100, result_overflow_mode: "throw" }, { max_result_rows: 100 }, { max_result_bytes: 300, result_overflow_mode: "throw" }]) {
      let stopped = 0;
      const { source, closed } = answer("JSONCompactEachRowWithNamesAndTypes", numbers(5000));
      const failure = await cappedResult(source, "JSON", planBareRead("JSON", settings), () => stopped++).json().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ClickHouseError);
      expect((failure as ClickHouseError).code).toBe("396");
      expect((failure as ClickHouseError).type).toBe("TOO_MANY_ROWS_OR_BYTES");
      expect((failure as ClickHouseError).message).toContain("readonly = 1");
      expect(stopped).toBe(1);
      expect(closed()).toBe(true);
    }
  });

  it("reads everything when there is no ceiling", async () => {
    let stopped = 0;
    const rows = await cappedResult(answer("JSONCompactEachRowWithNamesAndTypes", numbers(20_000)).source, "JSONEachRow", planBareRead("JSONEachRow", { max_result_rows: 0, max_result_bytes: 0 }), () => stopped++).json();
    expect(rows).toHaveLength(20_000);
    expect(stopped).toBe(0);
  });

  it("streams another format's lines as they are, counting rows after the header", async () => {
    let stopped = 0;
    const plan = planBareRead("JSONCompactEachRowWithNamesAndTypes", { max_result_rows: 3, result_overflow_mode: "break" });
    const result = cappedResult(answer("JSONCompactEachRowWithNamesAndTypes", numbers(10)).source, "JSONCompactEachRowWithNamesAndTypes", plan, () => stopped++);
    const seen: string[] = [];
    for await (const batch of result.stream()) for (const row of batch) seen.push(row.text);
    expect(seen).toEqual(numbers(3));
    expect(stopped).toBe(1);
  });

  it("returns text for a text format", async () => {
    const result = cappedResult(answer("TabSeparatedRaw", ["GRANT SELECT ON d.* TO u", "GRANT SHOW ON *.* TO u"]).source, "TabSeparatedRaw", planBareRead("TabSeparatedRaw", {}, POOL_BASE_SETTINGS), () => undefined);
    expect(await result.text()).toBe("GRANT SELECT ON d.* TO u\nGRANT SHOW ON *.* TO u\n");
  });

  it("leaves totals out of the rows", async () => {
    const lines = [...numbers(2), "", '["2","total"]'];
    const json = (await cappedResult(answer("JSONCompactEachRowWithNamesAndTypes", lines).source, "JSON", planBareRead("JSON", {}), () => undefined).json()) as unknown as { rows: number };
    expect(json.rows).toBe(2);
  });

  it("lets go of the server's response when the caller stops reading", async () => {
    const { source, closed } = answer("JSONCompactEachRowWithNamesAndTypes", numbers(50_000));
    const result = cappedResult(source, "JSONEachRow", planBareRead("JSONEachRow", {}), () => undefined);
    for await (const batch of result.stream()) {
      expect(batch.length).toBeGreaterThan(0);
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closed()).toBe(true);
  });

  it("reports an error the server wrote into the body as that error, not as broken JSON", async () => {
    const lines = [...numbers(2), "Code: 241. DB::Exception: Memory limit (total) exceeded: would use 3.5 GiB. (MEMORY_LIMIT_EXCEEDED) (version 23.8.16.16 (official build))"];
    const failure = await cappedResult(answer("JSONCompactEachRowWithNamesAndTypes", lines).source, "JSON", planBareRead("JSON", {}), () => undefined).json().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ClickHouseError);
    expect((failure as ClickHouseError).code).toBe("241");
    expect((failure as ClickHouseError).type).toBe("MEMORY_LIMIT_EXCEEDED");
    expect((failure as ClickHouseError).message).toContain("Memory limit (total) exceeded");
  });

  it("passes on an error the server sends in the middle of a result", async () => {
    const body = new Readable({ read() {} });
    body.push(Buffer.from('["n"]\n["UInt64"]\n["1"]\n'));
    const source = new ResultSet(body, "JSONCompactEachRowWithNamesAndTypes", "q", () => undefined, {}) as ResultSet<"JSONEachRow">;
    const pending = cappedResult(source, "JSONEachRow", planBareRead("JSONEachRow", {}), () => undefined).json();
    body.destroy(new Error("socket hang up"));
    await expect(pending).rejects.toThrow("socket hang up");
  });

  it("closes the underlying source if the result stream is destroyed before reading starts", async () => {
    let sourceClosed = 0;
    const source = {
      query_id: "q",
      response_headers: {},
      async *stream() {
        yield [];
      },
      close() {
        sourceClosed++;
      },
    };
    const result = cappedResult(source, "JSONEachRow", planBareRead("JSONEachRow", {}), () => undefined);
    (result as unknown as { _stream: Readable })._stream.destroy();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sourceClosed).toBe(1);
  });

  it("calls stop() before yielding the final buffered chunk on break overflow", async () => {
    const { source } = answer("JSONCompactEachRowWithNamesAndTypes", numbers(10));
    let stopped = 0;
    let stoppedWhenLastChunkArrived = 0;
    const result = cappedResult(source, "JSONEachRow", planBareRead("JSONEachRow", { max_result_rows: 2, result_overflow_mode: "break" }), () => stopped++);
    for await (const batch of result.stream()) {
      expect(batch.length).toBeGreaterThan(0);
      stoppedWhenLastChunkArrived = stopped;
      break;
    }
    expect(stoppedWhenLastChunkArrived).toBe(1);
    expect(stopped).toBe(1);
  });

  it("counts header line bytes against maxBytes so huge column aliases cannot bypass max_result_bytes", async () => {
    const hugeHeader = `["${"a".repeat(300)}"]`;
    const lines = [hugeHeader, '["String"]', '["x"]'];
    let stopped = 0;
    const result = cappedResult(
      answer("JSONCompactEachRowWithNamesAndTypes", lines).source,
      "JSONEachRow",
      planBareRead("JSONEachRow", { max_result_bytes: 100, result_overflow_mode: "throw" }),
      () => stopped++,
    );
    await expect(result.json()).rejects.toThrow("Limit for result exceeded, max bytes: 100");
    expect(stopped).toBe(1);
  });

  it("handles __proto__ column and tuple field names as own data properties", async () => {
    const lines = ['["__proto__","safe"]', '["UInt64","String"]', '["42","ok"]'];
    const result = cappedResult(
      answer("JSONCompactEachRowWithNamesAndTypes", lines).source,
      "JSONEachRow",
      planBareRead("JSONEachRow", { output_format_json_quote_64bit_integers: 0 }),
      () => undefined,
    );
    const rows = (await result.json()) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(Object.hasOwn(rows[0], "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(rows[0])).toBe(Object.prototype);
    expect(rows[0]["__proto__"]).toBe(42);

    const convert = unquoteFor("Tuple(`__proto__` UInt64, safe String)");
    expect(convert).not.toBeNull();
    const input = JSON.parse('{"__proto__":"7","safe":"ok"}') as Record<string, unknown>;
    const converted = convert!(input) as Record<string, unknown>;
    expect(Object.hasOwn(converted, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(converted)).toBe(Object.prototype);
    expect(converted["__proto__"]).toBe(7);
  });
});

describe("cappedBody", () => {
  const body = (): Readable => Readable.from([Buffer.from("a".repeat(60)), Buffer.from("b".repeat(60))], { objectMode: false });
  const read = async (stream: Readable): Promise<string> => {
    let text = "";
    for await (const chunk of stream) text += String(chunk);
    return text;
  };

  it("is the body itself when there is no size ceiling", () => {
    const stream = body();
    expect(cappedBody(stream, { maxRows: 10, maxBytes: 0, overflow: "break" }, () => undefined)).toBe(stream);
  });

  it("cuts at the ceiling and stops the statement (break)", async () => {
    let stopped = 0;
    expect(await read(cappedBody(body(), { maxRows: 0, maxBytes: 100, overflow: "break" }, () => stopped++))).toBe("a".repeat(60) + "b".repeat(40));
    expect(stopped).toBe(1);
  });

  it("fails at the ceiling when the mode is throw", async () => {
    let stopped = 0;
    await expect(read(cappedBody(body(), { maxRows: 0, maxBytes: 100, overflow: "throw" }, () => stopped++))).rejects.toThrow("Limit for result exceeded, max bytes: 100");
    expect(stopped).toBe(1);
  });

  it("passes a body under the ceiling through whole", async () => {
    let stopped = 0;
    expect(await read(cappedBody(body(), { maxRows: 0, maxBytes: 120, overflow: "throw" }, () => stopped++))).toHaveLength(120);
    expect(stopped).toBe(0);
  });

  it("destroys the underlying body if destroyed before reading starts", async () => {
    const raw = body();
    const capped = cappedBody(raw, { maxRows: 0, maxBytes: 100, overflow: "break" }, () => undefined);
    capped.destroy();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(raw.destroyed).toBe(true);
  });
});

describe("overflowError", () => {
  it("names the ceiling that was passed", () => {
    expect(overflowError({ maxRows: 7, maxBytes: 9, overflow: "throw" }, "rows").message).toContain("max rows: 7");
    expect(overflowError({ maxRows: 7, maxBytes: 9, overflow: "throw" }, "bytes").message).toContain("max bytes: 9");
  });
});
