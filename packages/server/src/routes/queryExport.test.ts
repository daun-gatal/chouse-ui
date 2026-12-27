import { describe, it, expect, mock } from "bun:test";
import { exportHeader, exportRow, exportStream, isNumericType, type ExportLimits } from "./queryExport";

const LIMITS: ExportLimits = { maxRows: 1000, maxBytes: 1_000_000, maxSeconds: 60 };

interface Frame {
  t: string;
  s?: string;
  rows?: number;
  bytes?: number;
  truncated?: string | null;
  message?: string;
  maxRows?: number;
  maxBytes?: number;
}

async function readFrames(stream: ReadableStream<Uint8Array>): Promise<Frame[]> {
  const text = await new Response(stream).text();
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Frame);
}

function fileOf(frames: Frame[]): string {
  return frames.filter((f) => f.t === "d").map((f) => f.s ?? "").join("");
}

const META = JSON.stringify({ t: "m", names: ["id", "name"], types: ["UInt64", "String"], qid: "chouse:p:u1:abc" });
const END = JSON.stringify({ t: "e", rows: 0 });

/** A row stream like `streamQueryRows`, counting how many lines were taken from it. */
function source(rows: unknown[][], state: { taken: number; returned: boolean }, fail?: { after: number; message: string }): AsyncGenerator<string> {
  return (async function* (): AsyncGenerator<string> {
    try {
      yield META;
      let sent = 0;
      for (const row of rows) {
        if (fail && sent === fail.after) {
          yield JSON.stringify({ t: "err", message: fail.message });
          throw new Error("driver error");
        }
        state.taken += 1;
        sent += 1;
        yield JSON.stringify(row);
      }
      yield END;
    } finally {
      state.returned = true;
    }
  })();
}

describe("export file formats", () => {
  it("writes CSV with a header, quoting every value and doubling quotes", () => {
    expect(exportHeader("csv", ["id", 'a "b"'])).toBe('"id","a ""b"""\r\n');
    expect(exportRow("csv", ["a", "b", "c", "d"], [1, 'x,"y"\nz', null, { k: [1] }])).toBe('"1","x,""y""\nz",,"{""k"":[1]}"\r\n');
  });

  it("keeps NULL apart from an empty string in CSV", () => {
    expect(exportRow("csv", ["a", "b"], [null, ""])).toBe(',""\r\n');
  });

  it("writes TSV with ClickHouse's escapes", () => {
    expect(exportHeader("tsv", ["id", "na\tme"])).toBe("id\tna\\tme\n");
    expect(exportRow("tsv", ["a", "b", "c"], ["x\ty\\z\n", null, [1, 2]])).toBe("x\\ty\\\\z\\n\t\\N\t[1,2]\n");
  });

  it("writes JSON Lines with one object per row and no header", () => {
    expect(exportHeader("jsonl", ["id"])).toBe("");
    expect(exportRow("jsonl", ["id", "v"], ["18446744073709551615", null])).toBe('{"id":"18446744073709551615","v":null}\n');
    expect(exportRow("jsonl", ["__proto__", "id"], ["evil", 1])).toBe('{"__proto__":"evil","id":1}\n');
  });
});

describe("spreadsheet formulas in CSV and TSV", () => {
  const DANGEROUS = ["=HYPERLINK(\"http://evil\",\"x\")", "+cmd|' /C calc'!A0", "-2+3+cmd|' /C calc'!A0", "@SUM(1+1)*cmd|' /C calc'!A0", "\t=1+1", "\r=1+1", "\n=1+1"];

  it("puts a single quote in front of text a spreadsheet would run", () => {
    for (const value of DANGEROUS) {
      expect(exportRow("csv", ["a"], [value])).toBe(`"'${value.replace(/"/g, '""')}"\r\n`);
      expect(exportRow("tsv", ["a"], [value]).startsWith("'")).toBe(true);
    }
    expect(exportRow("csv", ["a", "b"], ["=1+1", "safe"])).toBe('"\'=1+1","safe"\r\n');
    expect(exportRow("tsv", ["a", "b"], ["=1+1", "\t=x"])).toBe("'=1+1\t'\\t=x\n");
  });

  it("does the same to a column name", () => {
    expect(exportHeader("csv", ["=cmd", "id"])).toBe('"\'=cmd","id"\r\n');
    expect(exportHeader("tsv", ["@x", "id"])).toBe("'@x\tid\n");
  });

  it("leaves numbers alone: a number value, and any value of a numeric column", () => {
    expect(exportRow("csv", ["a", "b"], [-5, -1.5e-7])).toBe('"-5","-1.5e-7"\r\n');
    // A 64-bit integer or a non-finite float arrives as a string; its column type says it is a number.
    expect(exportRow("csv", ["a", "b", "c"], ["-9223372036854775808", "-inf", "+5"], [true, true, false])).toBe('"-9223372036854775808","-inf","\'+5"\r\n');
    expect(exportRow("tsv", ["a", "b"], ["-7", "-7"], [true, false])).toBe("-7\t'-7\n");
  });

  it("does not touch text that only contains such a character, NULL, or JSON Lines", () => {
    expect(exportRow("csv", ["a", "b", "c"], ["a=b", "x-y", null])).toBe('"a=b","x-y",\r\n');
    expect(exportRow("csv", ["a"], [["-1", "=2"]])).toBe('"[""-1"",""=2""]"\r\n');
    expect(exportRow("jsonl", ["a"], ["=1+1"])).toBe('{"a":"=1+1"}\n');
  });

  it("knows a numeric column type", () => {
    for (const type of ["Int64", "UInt8", "Float64", "Decimal(18, 2)", "Decimal64(2)", "Nullable(Int32)", "LowCardinality(Nullable(UInt16))", "Int256"]) expect(isNumericType(type)).toBe(true);
    for (const type of ["String", "Nullable(String)", "DateTime", "IntervalDay", "Array(Int64)", "Map(String, Int64)", "Tuple(Int8)", "", undefined]) expect(isNumericType(type)).toBe(false);
  });

  it("reads the column types from the stream's first line", async () => {
    const lines = (async function* (): AsyncGenerator<string> {
      yield JSON.stringify({ t: "m", names: ["n", "s"], types: ["Int64", "String"], qid: "q" });
      yield JSON.stringify(["-5", "-5"]);
      yield JSON.stringify(["7", "=SUM(A1)"]);
      yield END;
    })();
    const frames = await readFrames(exportStream({ lines, format: "csv", limits: LIMITS, kill: async () => undefined }));
    expect(fileOf(frames)).toBe('"n","s"\r\n"-5","\'-5"\r\n"7","\'=SUM(A1)"\r\n');
  });
});

describe("exportStream", () => {
  it("streams the whole result and reports the totals", async () => {
    const state = { taken: 0, returned: false };
    const kill = mock(async () => undefined);
    const seen: string[] = [];
    const frames = await readFrames(exportStream({ lines: source([[1, "a"], [2, "b"]], state), format: "csv", limits: LIMITS, kill, onQueryId: (id) => seen.push(id) }));

    expect(fileOf(frames)).toBe('"id","name"\r\n"1","a"\r\n"2","b"\r\n');
    const end = frames[frames.length - 1];
    expect(end).toMatchObject({ t: "e", rows: 2, truncated: null, maxRows: 1000, maxBytes: 1_000_000 });
    expect(end.bytes).toBe(Buffer.byteLength(fileOf(frames)));
    expect(seen).toEqual(["chouse:p:u1:abc"]);
    expect(kill).not.toHaveBeenCalled();
  });

  it("writes only the header for an empty result", async () => {
    const frames = await readFrames(exportStream({ lines: source([], { taken: 0, returned: false }), format: "tsv", limits: LIMITS, kill: async () => undefined }));
    expect(fileOf(frames)).toBe("id\tname\n");
    expect(frames[frames.length - 1]).toMatchObject({ t: "e", rows: 0, truncated: null });
  });

  it("stops at the row cap, says so, and stops the query", async () => {
    const state = { taken: 0, returned: false };
    const kill = mock(async () => undefined);
    const rows = Array.from({ length: 10 }, (_, i) => [i, "r"]);
    const frames = await readFrames(exportStream({ lines: source(rows, state), format: "jsonl", limits: { ...LIMITS, maxRows: 3 }, kill }));

    expect(fileOf(frames).trim().split("\n")).toHaveLength(3);
    expect(frames[frames.length - 1]).toMatchObject({ t: "e", rows: 3, truncated: "rows", maxRows: 3 });
    expect(kill).toHaveBeenCalledTimes(1);
    expect(state.taken).toBe(4);
    expect(state.returned).toBe(true);
  });

  it("does not call a result of exactly the cap truncated", async () => {
    const kill = mock(async () => undefined);
    const frames = await readFrames(exportStream({ lines: source([[1, "a"], [2, "b"]], { taken: 0, returned: false }), format: "csv", limits: { ...LIMITS, maxRows: 2 }, kill }));
    expect(frames[frames.length - 1]).toMatchObject({ t: "e", rows: 2, truncated: null });
    expect(kill).not.toHaveBeenCalled();
  });

  it("stops before the byte cap is passed, on a whole row", async () => {
    const kill = mock(async () => undefined);
    const rows = Array.from({ length: 50 }, (_, i) => [i, "x".repeat(20)]);
    const frames = await readFrames(exportStream({ lines: source(rows, { taken: 0, returned: false }), format: "csv", limits: { ...LIMITS, maxBytes: 200 }, kill }));

    const file = fileOf(frames);
    const end = frames[frames.length - 1];
    expect(end).toMatchObject({ t: "e", truncated: "bytes", maxBytes: 200 });
    expect(Buffer.byteLength(file)).toBeLessThanOrEqual(200);
    expect(file.endsWith("\r\n")).toBe(true);
    expect(end.rows).toBe(file.trim().split("\r\n").length - 1);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it("reports a query error mid-stream after the rows already sent", async () => {
    const frames = await readFrames(exportStream({
      lines: source([[1, "a"], [2, "b"]], { taken: 0, returned: false }, { after: 1, message: "Code: 241. Memory limit exceeded" }),
      format: "csv",
      limits: LIMITS,
      kill: async () => undefined,
    }));
    expect(fileOf(frames)).toBe('"id","name"\r\n"1","a"\r\n');
    expect(frames[frames.length - 1]).toEqual({ t: "err", message: "Code: 241. Memory limit exceeded", rows: 1, bytes: Buffer.byteLength(fileOf(frames)) });
  });

  it("uses the caller's wording when the stream fails without an error line", async () => {
    const failing = (async function* (): AsyncGenerator<string> {
      throw new Error("raw driver text");
    })();
    const frames = await readFrames(exportStream({ lines: failing, format: "csv", limits: LIMITS, kill: async () => undefined, describeError: () => "Not allowed to read this table" }));
    expect(frames).toEqual([{ t: "err", message: "Not allowed to read this table", rows: 0, bytes: 0 }]);
  });

  it("stops the query and the read when the client goes away", async () => {
    const state = { taken: 0, returned: false };
    const kill = mock(async () => undefined);
    const rows = Array.from({ length: 100_000 }, (_, i) => [i, "row"]);
    const reader = exportStream({ lines: source(rows, state), format: "csv", limits: { ...LIMITS, maxRows: 1_000_000, maxBytes: 1_000_000_000 }, kill }).getReader();

    await reader.read();
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(kill).toHaveBeenCalledTimes(1);
    expect(state.returned).toBe(true);
    expect(state.taken).toBeLessThan(rows.length);
  });

  it("reads from ClickHouse only as fast as the client takes frames", async () => {
    const state = { taken: 0, returned: false };
    const rows = Array.from({ length: 100_000 }, (_, i) => [i, "row"]);
    const reader = exportStream({ lines: source(rows, state), format: "csv", limits: { ...LIMITS, maxRows: 1_000_000, maxBytes: 1_000_000_000 }, kill: async () => undefined }).getReader();

    await reader.read();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // One frame was taken and at most one more is waiting: the rest of the result is still in ClickHouse.
    expect(state.taken).toBeLessThan(20_000);
    await reader.cancel();
  });

  it("stops after the longest allowed run time and says the file is incomplete", async () => {
    const kill = mock(async () => undefined);
    const slow = (async function* (): AsyncGenerator<string> {
      yield META;
      yield JSON.stringify([1, "a"]);
      await new Promise((resolve) => setTimeout(resolve, 80));
      yield JSON.stringify([2, "b"]);
      yield END;
    })();
    const frames = await readFrames(exportStream({ lines: slow, format: "csv", limits: { ...LIMITS, maxSeconds: 0.02 }, kill }));
    const last = frames[frames.length - 1];
    expect(last.t).toBe("err");
    expect(last.message).toContain("0.02 seconds");
    expect(last.message).toContain("incomplete");
    expect(kill).toHaveBeenCalledTimes(1);
  });

  describe("onSettled", () => {
    const rows = (count: number): unknown[][] => Array.from({ length: count }, (_, i) => [i, "row"]);
    const quiet = async (): Promise<void> => undefined;

    it("is called once when the whole result was sent", async () => {
      const onSettled = mock(() => undefined);
      await readFrames(exportStream({ lines: source(rows(3), { taken: 0, returned: false }), format: "csv", limits: LIMITS, kill: quiet, onSettled }));
      expect(onSettled).toHaveBeenCalledTimes(1);
    });

    it("is called once when a cap ends the download", async () => {
      for (const limits of [{ ...LIMITS, maxRows: 2 }, { ...LIMITS, maxBytes: 60 }]) {
        const onSettled = mock(() => undefined);
        const frames = await readFrames(exportStream({ lines: source(rows(50), { taken: 0, returned: false }), format: "csv", limits, kill: quiet, onSettled }));
        expect(frames[frames.length - 1].truncated).not.toBeNull();
        expect(onSettled).toHaveBeenCalledTimes(1);
      }
    });

    it("is called once when the statement fails", async () => {
      const onSettled = mock(() => undefined);
      const frames = await readFrames(exportStream({ lines: source(rows(5), { taken: 0, returned: false }, { after: 1, message: "boom" }), format: "csv", limits: LIMITS, kill: quiet, onSettled }));
      expect(frames[frames.length - 1].t).toBe("err");
      expect(onSettled).toHaveBeenCalledTimes(1);
    });

    it("is called once when the client goes away, and not before", async () => {
      const onSettled = mock(() => undefined);
      const reader = exportStream({ lines: source(rows(100_000), { taken: 0, returned: false }), format: "csv", limits: { ...LIMITS, maxRows: 1_000_000, maxBytes: 1_000_000_000 }, kill: quiet, onSettled }).getReader();
      await reader.read();
      expect(onSettled).not.toHaveBeenCalled();
      await reader.cancel();
      expect(onSettled).toHaveBeenCalledTimes(1);
    });

    it("is called once when the client goes away before reading anything", async () => {
      const onSettled = mock(() => undefined);
      await exportStream({ lines: source(rows(10), { taken: 0, returned: false }), format: "csv", limits: LIMITS, kill: quiet, onSettled }).cancel();
      expect(onSettled).toHaveBeenCalledTimes(1);
    });

    it("is called at the time limit even when the client takes no more frames, and only once when it then does", async () => {
      const onSettled = mock(() => undefined);
      let returned = false;
      const never = (async function* (): AsyncGenerator<string> {
        yield META;
        await new Promise((resolve) => setTimeout(resolve, 60));
        yield END;
      })();
      const origReturn = never.return.bind(never);
      never.return = (value) => {
        returned = true;
        return origReturn(value);
      };
      const stream = exportStream({ lines: never, format: "csv", limits: { ...LIMITS, maxSeconds: 0.02 }, kill: quiet, onSettled });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(onSettled).toHaveBeenCalledTimes(1);
      expect(returned).toBe(true);
      const frames = await readFrames(stream);
      expect(frames[frames.length - 1].t).toBe("err");
      expect(onSettled).toHaveBeenCalledTimes(1);
    });

    it("does not enqueue or close on a cancelled controller when pull() resolves after cancel()", async () => {
      let releaseNext!: (value: IteratorResult<string>) => void;
      const pending = (async function* (): AsyncGenerator<string> {
        yield META;
        await new Promise<void>((resolve) => {
          releaseNext = () => resolve();
        });
        yield JSON.stringify([1, "a"]);
      })();
      const reader = exportStream({ lines: pending, format: "csv", limits: LIMITS, kill: quiet }).getReader();
      const readPromise = reader.read();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await reader.cancel();
      releaseNext({ value: JSON.stringify([1, "a"]), done: false });
      await expect(readPromise).resolves.toEqual({ value: undefined, done: true });
    });
  });
});
