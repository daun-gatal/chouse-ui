/**
 * Reading a result on a login whose profile has `readonly = 1`. ClickHouse
 * cannot be given `max_result_rows`, `max_result_bytes`, `result_overflow_mode`
 * or `output_format_json_quote_64bit_integers` there (code 164), so the
 * executor keeps them itself: it reads the response a row at a time, stops at
 * the first row past a ceiling, and hands the caller a result in the format it
 * asked for.
 *
 * `JSON` and `JSONEachRow` are asked of the server as
 * `JSONCompactEachRowWithNamesAndTypes`: one row a line, so a result can be cut
 * between rows, and with the column types, so 64-bit integers a server quotes
 * by default (observed on 23.8: `"5"`; 25.8 prints `5`) can be turned back into
 * numbers for a caller that asked for them unquoted.
 */

import { Readable } from "node:stream";

// `ResultSet` is reached through the namespace so that a test which replaces the client module with a partial
// stand-in (several do) can still load the executor: a named import of something the stand-in lacks fails at link time.
import * as clickhouseClient from "@clickhouse/client";
import { ClickHouseError, type ClickHouseSettings, type DataFormat, type ResultSet } from "@clickhouse/client";

import { logger } from "../../utils/logger";

/** The row and size ceilings of one result. 0 means none, as in ClickHouse. */
export interface ResultLimits {
  maxRows: number;
  maxBytes: number;
  /** `break` returns the rows read so far; `throw` (ClickHouse's default) fails the request. */
  overflow: "break" | "throw";
}

function ceiling(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** The ceilings a request would have had: the client's own defaults, then what the request set. */
export function resultLimits(settings: ClickHouseSettings, base: ClickHouseSettings = {}): ResultLimits {
  const effective: ClickHouseSettings = { ...base };
  for (const [name, value] of Object.entries(settings)) if (value !== undefined) effective[name] = value;
  return {
    maxRows: ceiling(effective.max_result_rows),
    maxBytes: ceiling(effective.max_result_bytes),
    overflow: String(effective.result_overflow_mode) === "break" ? "break" : "throw",
  };
}

/** How one result is read: what the server is asked for, and what the caller gets back. */
export interface BareRead {
  /** The format the server is asked for. */
  wireFormat: DataFormat;
  /** `json`: one `{meta, data, rows, statistics}` document. `rows`: an object a line. `lines`: the server's lines as they are. */
  shape: "json" | "rows" | "lines";
  /** Lines before the first data row (`…WithNames`, `…WithNamesAndTypes`). */
  headerLines: number;
  limits: ResultLimits;
  /** The caller asked for 64-bit integers as JSON numbers. */
  unquote64: boolean;
}

const ROW_STREAM: DataFormat = "JSONCompactEachRowWithNamesAndTypes";

export function planBareRead(format: DataFormat, settings: ClickHouseSettings, base: ClickHouseSettings = {}): BareRead {
  const limits = resultLimits(settings, base);
  const asked = settings.output_format_json_quote_64bit_integers;
  const unquote64 = asked !== undefined && String(asked) === "0";
  if (format === "JSON") return { wireFormat: ROW_STREAM, shape: "json", headerLines: 2, limits, unquote64 };
  if (format === "JSONEachRow") return { wireFormat: ROW_STREAM, shape: "rows", headerLines: 2, limits, unquote64 };
  const headerLines = /WithNamesAndTypes$/.test(format) ? 2 : /WithNames$/.test(format) ? 1 : 0;
  return { wireFormat: format, shape: "lines", headerLines, limits, unquote64: false };
}

/** The error ClickHouse raises for `result_overflow_mode = 'throw'`, so callers that read its code or type behave the same. */
export function overflowError(limits: ResultLimits, what: "rows" | "bytes"): ClickHouseError {
  const limit = what === "rows" ? `max rows: ${limits.maxRows}` : `max bytes: ${limits.maxBytes}`;
  return new ClickHouseError({
    message: `Limit for result exceeded, ${limit}. CHouse keeps this limit itself here: the connection's ClickHouse user is read-only at the profile level (readonly = 1). `,
    code: "396",
    type: "TOO_MANY_ROWS_OR_BYTES",
  });
}

type Convert = (value: unknown) => unknown;

const WIDE_INTEGER = /^U?Int(?:64|128|256)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Split a type's arguments at top-level commas, leaving nested types and quoted names whole. */
export function splitTypeArguments(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === "`" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

/**
 * What `output_format_json_quote_64bit_integers = 0` does to a column of this
 * type, done here: (U)Int64/128/256 become numbers, also inside `Nullable`,
 * `LowCardinality`, `Array`, `Map` values and `Tuple` elements (observed on
 * 23.8 and 25.8). Null when the type holds none; any other type is left alone.
 */
export function unquoteFor(type: string): Convert | null {
  const text = type.trim();
  if (WIDE_INTEGER.test(text)) return (value) => (typeof value === "string" && /^-?\d+$/.test(value) ? Number(value) : value);
  const wrapped = /^(Nullable|LowCardinality|Array|Map|Tuple)\((.*)\)$/s.exec(text);
  if (!wrapped) return null;
  const [, outer, inner] = wrapped;
  if (outer === "Nullable" || outer === "LowCardinality") return unquoteFor(inner);
  if (outer === "Array") {
    const item = unquoteFor(inner);
    return item && ((value) => (Array.isArray(value) ? value.map(item) : value));
  }
  const parts = splitTypeArguments(inner);
  if (outer === "Map") {
    const item = parts.length === 2 ? unquoteFor(parts[1]) : null;
    return item && ((value) => (isRecord(value) ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, item(entry)])) : value));
  }
  // A tuple's elements are `Type` or `name Type`; a named tuple is printed as an object or, on older settings, an array.
  const elements = parts.map((part) => {
    const named = /^(`(?:[^`\\]|\\.)+`|[A-Za-z_][A-Za-z0-9_]*)\s+(\S.*)$/s.exec(part);
    return named ? { name: named[1].replace(/^`|`$/g, ""), convert: unquoteFor(named[2]) } : { name: null, convert: unquoteFor(part) };
  });
  if (elements.every((element) => element.convert === null)) return null;
  return (value) => {
    if (Array.isArray(value)) return value.map((entry, i) => elements[i]?.convert?.(entry) ?? entry);
    if (!isRecord(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      Object.defineProperty(out, key, { value: entry, enumerable: true, writable: true, configurable: true });
    }
    for (const element of elements) {
      if (element.name !== null && element.convert && Object.hasOwn(out, element.name)) {
        Object.defineProperty(out, element.name, {
          value: element.convert(out[element.name]),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return out;
  };
}

/**
 * A server that fails after the answer began writes the error into the body
 * (`Code: 241. DB::Exception: …`), where a row was expected. Read as a row it
 * would be reported as broken JSON; this is the error itself.
 */
function errorInBody(text: string): ClickHouseError | null {
  const found = /^Code: (\d+)\. DB::Exception: (.*?)(?: \(([A-Z0-9_]+)\))?(?: \(version .*\))?\s*$/s.exec(text.trim());
  return found ? new ClickHouseError({ message: found[2], code: found[1], type: found[3] }) : null;
}

/** A line of the row stream as JSON, or the error the server wrote in its place. */
function parsed<T>(row: { text: string; json<R>(): R }): T {
  try {
    return row.json<T>();
  } catch (error) {
    throw errorInBody(row.text) ?? error;
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

function summaryOf(headers: Record<string, string | string[] | undefined>): { rows_read: number; bytes_read: number } {
  const header = headers["x-clickhouse-summary"];
  if (typeof header !== "string") return { rows_read: 0, bytes_read: 0 };
  try {
    const summary: unknown = JSON.parse(header);
    if (!isRecord(summary)) return { rows_read: 0, bytes_read: 0 };
    return { rows_read: Number(summary.read_rows) || 0, bytes_read: Number(summary.read_bytes) || 0 };
  } catch {
    return { rows_read: 0, bytes_read: 0 };
  }
}

interface RowSource {
  readonly query_id: string;
  readonly response_headers: Record<string, string | string[] | undefined>;
  stream<T>(): AsyncIterable<Array<{ text: string; json<R = T>(): R }>>;
  close(): void;
}

/**
 * The caller's bytes, a batch at a time. Rows are pulled from the server only
 * as the caller reads, and reading ends at the first row past a ceiling:
 * `stop` asks ClickHouse to stop the statement, and the result is either cut
 * there (`break`) or fails as ClickHouse's own overflow does (`throw`).
 */
async function* readCapped(source: RowSource, plan: BareRead, stop: () => void, startedAt: number, state: { finished: boolean; closeSource: () => void }): AsyncGenerator<Buffer> {
  const { limits } = plan;
  let names: string[] = [];
  let converts: Array<Convert | null> = [];
  let line = 0;
  let rows = 0;
  let bytes = 0;
  let overflow: "rows" | "bytes" | null = null;
  let opened = false;
  let stopped = false;
  const stopOnce = (): void => {
    if (stopped) return;
    stopped = true;
    stop();
  };

  try {
    reading: for await (const batch of source.stream<unknown[]>()) {
      let out = "";
      for (const row of batch) {
        const size = Buffer.byteLength(row.text) + 1;
        if (line < plan.headerLines) {
          if (limits.maxBytes > 0 && bytes + size > limits.maxBytes) {
            overflow = "bytes";
            stopOnce();
            if (out && limits.overflow === "break") yield Buffer.from(out);
            out = "";
            break reading;
          }
          bytes += size;
          if (plan.shape === "lines") out += `${row.text}\n`;
          else if (line === 0) names = stringList(parsed<unknown>(row));
          else {
            const types = stringList(parsed<unknown>(row));
            converts = types.map((type) => (plan.unquote64 ? unquoteFor(type) : null));
            if (plan.shape === "json") {
              out += `{"meta":${JSON.stringify(names.map((name, i) => ({ name, type: types[i] ?? "" })))},"data":[`;
              opened = true;
            }
          }
          line++;
          continue;
        }
        // Totals and extremes follow a blank line; they are not rows of the result.
        if (plan.shape !== "lines" && row.text.trim() === "") break reading;
        if (limits.maxRows > 0 && rows >= limits.maxRows) overflow = "rows";
        else if (limits.maxBytes > 0 && bytes + size > limits.maxBytes) overflow = "bytes";
        if (overflow) {
          stopOnce();
          if (out && limits.overflow === "break") yield Buffer.from(out);
          out = "";
          break reading;
        }
        if (plan.shape === "lines") out += `${row.text}\n`;
        else {
          const values = parsed<unknown[]>(row);
          const record: Record<string, unknown> = {};
          names.forEach((name, i) => {
            const convert = converts[i];
            const val = convert ? convert(values[i]) : values[i];
            Object.defineProperty(record, name, { value: val, enumerable: true, writable: true, configurable: true });
          });
          out += plan.shape === "json" ? `${rows > 0 ? "," : ""}${JSON.stringify(record)}` : `${JSON.stringify(record)}\n`;
        }
        rows++;
        bytes += size;
      }
      if (out) yield Buffer.from(out);
    }
    state.finished = true;
  } finally {
    // The read stopped early (a ceiling, totals, an error, or a caller that went away): let go of the response.
    if (!state.finished) state.closeSource();
  }

  if (overflow) {
    stopOnce();
    if (limits.overflow === "throw") throw overflowError(limits, overflow);
  }
  if (plan.shape === "json") {
    const statistics = { elapsed: (performance.now() - startedAt) / 1000, ...summaryOf(source.response_headers) };
    yield Buffer.from(`${opened ? "" : '{"meta":[],"data":['}],"rows":${rows},"statistics":${JSON.stringify(statistics)}}`);
  }
}

/** The result a caller asked for in `format`, read from `source` under the plan's ceilings. */
export function cappedResult<Format extends DataFormat>(source: RowSource, format: Format, plan: BareRead, stop: () => void, startedAt: number = performance.now()): ResultSet<Format> {
  const logError = (error: Error): void => logger.debug({ module: "ChExecutor", err: error.message }, "A result read on a read-only login ended with an error");
  let closed = false;
  const state = {
    finished: false,
    closeSource: (): void => {
      if (closed) return;
      closed = true;
      source.close();
    },
  };
  const stream = Readable.from(readCapped(source, plan, stop, startedAt, state), { objectMode: false });
  stream.once("close", () => {
    if (!state.finished) state.closeSource();
  });
  return new clickhouseClient.ResultSet<Format>(stream, format, source.query_id, logError, { ...source.response_headers });
}

/**
 * The size ceiling for a raw response (`exec`), whose format the executor does
 * not know: bytes are counted, rows are not. Past the ceiling the statement is
 * stopped and the body is cut (`break`) or fails (`throw`).
 */
export function cappedBody(body: Readable, limits: ResultLimits, stop: () => void): Readable {
  if (limits.maxBytes <= 0) return body;
  let completed = false;
  async function* read(): AsyncGenerator<Buffer> {
    let bytes = 0;
    try {
      for await (const chunk of body) {
        const piece = typeof chunk === "string" ? Buffer.from(chunk) : chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.alloc(0);
        if (bytes + piece.length > limits.maxBytes) {
          stop();
          if (limits.overflow === "throw") throw overflowError(limits, "bytes");
          if (limits.maxBytes > bytes) yield piece.subarray(0, limits.maxBytes - bytes);
          completed = true;
          return;
        }
        bytes += piece.length;
        yield piece;
      }
      completed = true;
    } finally {
      if (!completed) body.destroy();
    }
  }
  const stream = Readable.from(read(), { objectMode: false });
  stream.once("close", () => {
    if (!completed) body.destroy();
  });
  return stream;
}
