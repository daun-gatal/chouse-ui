/**
 * Whole-result download (`POST /query/export`): turns the editor's row stream
 * into a CSV, TSV or JSON Lines file, one bounded chunk at a time.
 *
 * The response is framed, one JSON object per line, because the browser has to
 * fetch it with its bearer token (a token never goes in a URL) and so can read
 * the frames, while an HTTP response has no other way to say "this file was cut
 * short" or "the query failed" after the first byte was sent:
 *
 *   {"t":"d","s":"<next piece of the file>","rows":<rows so far>}
 *   {"t":"e","rows":N,"bytes":B,"truncated":null | "rows" | "bytes","maxRows":…,"maxBytes":…}
 *   {"t":"err","message":"…","rows":N,"bytes":B}
 */

export const EXPORT_FORMATS = ["csv", "tsv", "jsonl"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** Hard caps of one download. Constants on purpose: nothing a request sends can raise them. */
export const EXPORT_MAX_ROWS = 1_000_000;
export const EXPORT_MAX_BYTES = 500 * 1024 * 1024;
export const EXPORT_MAX_SECONDS = 600;

/** File text gathered before one frame is sent; bounds what the server holds per download. */
const FRAME_CHARS = 64 * 1024;

export interface ExportLimits {
  maxRows: number;
  maxBytes: number;
  maxSeconds: number;
}

export const EXPORT_LIMITS: ExportLimits = {
  maxRows: EXPORT_MAX_ROWS,
  maxBytes: EXPORT_MAX_BYTES,
  maxSeconds: EXPORT_MAX_SECONDS,
};

export type ExportTruncation = "rows" | "bytes";

function cellText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * A spreadsheet runs a cell that starts with one of these as a formula, and a
 * formula can call out of the sheet. A result is other people's data (a
 * user-agent string, a comment, a name), so a CSV or TSV cell that starts
 * with one gets a single quote in front, which a spreadsheet shows as text.
 */
const FORMULA_START = /^[=+\-@\t\r\n]/;

const NUMERIC_TYPE = /^(?:(?:Nullable|LowCardinality)\()*(?:U?Int(?:8|16|32|64|128|256)|Float(?:32|64)|Decimal)/;

/**
 * True for a ClickHouse column type whose values are numbers. Such a value is
 * never given the quote: `-5`, `-inf` or a 64-bit integer the server sent as
 * a string is a number, not text someone chose.
 */
export function isNumericType(type: string | undefined): boolean {
  return type !== undefined && NUMERIC_TYPE.test(type);
}

/** The cell's text, with the quote in front when it is text a spreadsheet would run. */
function guarded(value: unknown, numeric: boolean): string {
  const text = cellText(value);
  if (numeric || typeof value === "number" || typeof value === "boolean") return text;
  return FORMULA_START.test(text) ? `'${text}` : text;
}

/** RFC 4180: every value quoted, quotes doubled. NULL is an empty unquoted field, so it differs from "". */
function csvCell(value: unknown, numeric: boolean): string {
  if (value === null || value === undefined) return "";
  return `"${guarded(value, numeric).replace(/"/g, '""')}"`;
}

const TSV_ESCAPES: Record<string, string> = { "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r" };

/** ClickHouse's TabSeparated escaping, so the file loads back with `FORMAT TSVWithNames`. */
function tsvCell(value: unknown, numeric: boolean): string {
  if (value === null || value === undefined) return "\\N";
  return guarded(value, numeric).replace(/[\\\t\n\r]/g, (ch) => TSV_ESCAPES[ch] ?? ch);
}

/** The header line of a file, or "" for a format that has none. A column name is text like any other. */
export function exportHeader(format: ExportFormat, names: readonly string[]): string {
  if (format === "csv") return `${names.map((name) => csvCell(name, false)).join(",")}\r\n`;
  if (format === "tsv") return `${names.map((name) => tsvCell(name, false)).join("\t")}\n`;
  return "";
}

/**
 * One row of a file, with its line ending. `numeric[i]` says column `i` has a
 * numeric type (`isNumericType`); JSON Lines is not a spreadsheet format and
 * is written as it is.
 */
export function exportRow(format: ExportFormat, names: readonly string[], values: readonly unknown[], numeric: readonly boolean[] = []): string {
  if (format === "csv") return `${names.map((_, i) => csvCell(values[i], numeric[i] === true)).join(",")}\r\n`;
  if (format === "tsv") return `${names.map((_, i) => tsvCell(values[i], numeric[i] === true)).join("\t")}\n`;
  const row: Record<string, unknown> = {};
  names.forEach((name, i) => {
    Object.defineProperty(row, name, {
      value: values[i] ?? null,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  });
  return `${JSON.stringify(row)}\n`;
}

export function exportContentType(format: ExportFormat): string {
  if (format === "csv") return "text/csv";
  if (format === "tsv") return "text/tab-separated-values";
  return "application/x-ndjson";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

export interface ExportStreamOptions {
  /** The editor's row stream (`ClickHouseService.streamQueryRows`): a meta line, compact row arrays, an end line. */
  lines: AsyncGenerator<string>;
  format: ExportFormat;
  limits?: ExportLimits;
  /** Told the id ClickHouse runs the statement under, as soon as the stream names it. */
  onQueryId?: (queryId: string) => void;
  /** Stops the statement in ClickHouse. Called when the download ends before the result does. */
  kill: () => Promise<void>;
  /** What to tell the person when the statement fails; defaults to the error's own message. */
  describeError?: (error: unknown) => string;
  /**
   * Called once when the download is over, however it ends: the whole result,
   * a cap, a failed statement, the time limit, or a client that went away.
   */
  onSettled?: () => void;
}

/**
 * The framed response body. Rows are pulled from ClickHouse only when the
 * client has taken the previous frame (`pull`, not `start`), so a slow
 * download slows the read instead of filling server memory.
 */
export function exportStream(options: ExportStreamOptions): ReadableStream<Uint8Array> {
  const { lines, format, kill } = options;
  const limits = options.limits ?? EXPORT_LIMITS;
  const describeError = options.describeError ?? ((error: unknown): string => (error instanceof Error ? error.message : String(error)));
  const encoder = new TextEncoder();

  let names: string[] = [];
  let numeric: boolean[] = [];
  let rows = 0;
  let bytes = 0;
  let finished = false;
  let timedOut = false;
  let reported: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const frame = (value: Record<string, unknown>): Uint8Array => encoder.encode(`${JSON.stringify(value)}\n`);

  let told = false;
  const tellSettled = (): void => {
    if (told) return;
    told = true;
    options.onSettled?.();
  };

  const settle = (): void => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    timer = null;
    tellSettled();
  };

  /** End the read early: ask ClickHouse to stop, then let the generator release its response. */
  const stopEarly = (): void => {
    void kill();
    void lines.return(undefined).catch(() => undefined);
  };

  return new ReadableStream<Uint8Array>({
    start(): void {
      timer = setTimeout(() => {
        timedOut = true;
        void kill();
        void lines.return(undefined).catch(() => undefined);
        // The statement is stopped; a client that never takes another frame must not keep the download counted as running.
        tellSettled();
      }, limits.maxSeconds * 1000);
    },

    async pull(controller): Promise<void> {
      if (finished) return;
      let text = "";
      let truncated: ExportTruncation | null = null;
      let ended = false;

      try {
        while (text.length < FRAME_CHARS) {
          if (timedOut) throw new Error("timed out");
          const next = await lines.next();
          if (finished) return;
          if (next.done) {
            ended = true;
            break;
          }
          const parsed: unknown = JSON.parse(next.value);
          if (Array.isArray(parsed)) {
            if (rows >= limits.maxRows) {
              truncated = "rows";
              break;
            }
            const line = exportRow(format, names, parsed, numeric);
            const size = Buffer.byteLength(line);
            if (bytes + size > limits.maxBytes) {
              truncated = "bytes";
              break;
            }
            text += line;
            bytes += size;
            rows += 1;
          } else if (isRecord(parsed) && parsed.t === "m") {
            names = stringList(parsed.names);
            numeric = stringList(parsed.types).map(isNumericType);
            if (typeof parsed.qid === "string" && parsed.qid) options.onQueryId?.(parsed.qid);
            const header = exportHeader(format, names);
            text += header;
            bytes += Buffer.byteLength(header);
          } else if (isRecord(parsed) && parsed.t === "err") {
            // The generator throws right after this line; keep its wording for the frame below.
            reported = typeof parsed.message === "string" ? parsed.message : null;
          }
        }
      } catch (error) {
        if (finished) return;
        settle();
        if (text) controller.enqueue(frame({ t: "d", s: text, rows }));
        const message = timedOut
          ? `The download was stopped after ${limits.maxSeconds} seconds, the longest a whole-result download may run. The file is incomplete.`
          : reported ?? describeError(error);
        controller.enqueue(frame({ t: "err", message, rows, bytes }));
        controller.close();
        if (timedOut) void lines.return(undefined).catch(() => undefined);
        return;
      }

      if (finished) return;
      if (text) controller.enqueue(frame({ t: "d", s: text, rows }));
      if (!ended && !truncated) return;

      settle();
      if (truncated) stopEarly();
      controller.enqueue(frame({ t: "e", rows, bytes, truncated, maxRows: limits.maxRows, maxBytes: limits.maxBytes }));
      controller.close();
    },

    cancel(): void {
      if (finished) return;
      settle();
      stopEarly();
    },
  });
}
