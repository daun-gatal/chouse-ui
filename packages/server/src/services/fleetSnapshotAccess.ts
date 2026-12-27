/**
 * What of a fleet snapshot a viewer may be shown. Snapshots are collected by
 * CHouse itself, so their rows hold what the viewer may not see elsewhere:
 *
 * - tables their data access rules hide: the `parts_pressure` rows, and the
 *   replica behind the largest lag in `summary`. An administrator gets these
 *   as stored; anyone else gets only the tables `filterTables` allows, the
 *   same check the Metrics parts-pressure route makes.
 * - other people's statements and error text: `query_preview` of
 *   `longest_query` and `top_memory_query`, and `exception_preview` of
 *   `last_exception`. They are shown only to a viewer who may read everyone's
 *   statements (`query:history:view:all`, or an administrator), the rule the
 *   Metrics page applies to `sample_error`.
 *
 * Counts, durations, users, query ids, timestamps and error codes stay: they
 * name no table and quote no statement.
 */

import { filterTables } from "../middleware/dataAccess";

export interface SnapshotViewer {
  userId: string;
  /** An administrator on an unscoped sign-in: sees every table. */
  admin: boolean;
  /** May read everyone's statements (`routes/observe/access.ts:canSeeAllQueryText`). Absent means no. */
  allQueryText?: boolean;
}

/** The metrics whose rows carry the first characters of a running statement. */
const STATEMENT_METRICS: ReadonlySet<string> = new Set(["longest_query", "top_memory_query"]);

/**
 * The error's name as ClickHouse prints it at the end of an exception
 * (`… (UNKNOWN_TABLE) (version 25.8.1.1 (official build))`), or null. The
 * name is the server's own word for the code and quotes nothing of the statement.
 */
export function exceptionName(text: unknown): string | null {
  if (typeof text !== "string") return null;
  return /\(([A-Z][A-Z0-9_]{2,})\)(?:\s*\(version [^()]*(?:\([^()]*\))?\))?\s*$/.exec(text)?.[1] ?? null;
}

/** A row without its statement text, flagged so a client can say so instead of showing nothing. */
function withoutStatement(row: SnapshotRow): SnapshotRow {
  return { ...row, query_preview: "", query_preview_hidden: true };
}

/** A row without its error text; the code stays, and the error's name when the text ends with one. */
function withoutErrorText(row: SnapshotRow): SnapshotRow {
  const name = exceptionName(row.exception_preview);
  return { ...row, exception_preview: "", exception_preview_hidden: true, ...(name ? { exception_name: name } : {}) };
}

export type SnapshotRow = Record<string, unknown>;

export interface VisibleSnapshot {
  data: SnapshotRow[];
  /** How many rows were left out because their table may not be shown. */
  hiddenRows: number;
}

/**
 * The database and table of a `database.table.replica` string, or null when
 * the split is not certain. Names may contain dots, so only exactly three
 * non-empty parts are trusted; anything else is treated as not showable.
 */
export function replicaTable(value: unknown): { database: string; table: string } | null {
  if (typeof value !== "string") return null;
  const parts = value.split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) return null;
  return { database: parts[0], table: parts[1] };
}

/**
 * Answers "may this viewer be shown this table" for one request, asking the
 * data access rules once per connection and database however many snapshot
 * rows repeat a table.
 */
export class SnapshotTableGate {
  private readonly known = new Map<string, boolean>();

  constructor(private readonly viewer: SnapshotViewer) {}

  private key(connectionId: string, database: string, table: string): string {
    return JSON.stringify([connectionId, database, table]);
  }

  private async resolve(connectionId: string, tables: Array<{ database: string; table: string }>): Promise<void> {
    const unknown = new Map<string, Set<string>>();
    for (const { database, table } of tables) {
      if (this.known.has(this.key(connectionId, database, table))) continue;
      const names = unknown.get(database) ?? new Set<string>();
      names.add(table);
      unknown.set(database, names);
    }
    for (const [database, names] of unknown) {
      const allowed = new Set(await filterTables(this.viewer.userId, false, database, [...names], connectionId));
      for (const table of names) this.known.set(this.key(connectionId, database, table), allowed.has(table));
    }
  }

  /** The rows of one metric's payload this viewer may be shown. */
  async visible(connectionId: string, metric: string, rows: SnapshotRow[]): Promise<VisibleSnapshot> {
    if (this.viewer.admin) return { data: rows, hiddenRows: 0 };

    if (STATEMENT_METRICS.has(metric)) {
      return { data: this.viewer.allQueryText === true ? rows : rows.map(withoutStatement), hiddenRows: 0 };
    }
    if (metric === "last_exception") {
      return { data: this.viewer.allQueryText === true ? rows : rows.map(withoutErrorText), hiddenRows: 0 };
    }

    if (metric === "parts_pressure") {
      const named = rows.map((row) => ({ row, database: typeof row.database === "string" ? row.database : "", table: typeof row.table === "string" ? row.table : "" }));
      await this.resolve(connectionId, named.filter((r) => r.database !== "" && r.table !== ""));
      // A row that does not name its table cannot be shown to be allowed.
      const data = named.filter((r) => this.known.get(this.key(connectionId, r.database, r.table)) === true).map((r) => r.row);
      return { data, hiddenRows: rows.length - data.length };
    }

    if (metric === "summary") {
      const data: SnapshotRow[] = [];
      for (const row of rows) {
        if (row.max_lag_replica === null || row.max_lag_replica === undefined || row.max_lag_replica === "") {
          data.push(row);
          continue;
        }
        const target = replicaTable(row.max_lag_replica);
        if (target) await this.resolve(connectionId, [target]);
        const shown = target !== null && this.known.get(this.key(connectionId, target.database, target.table)) === true;
        // The lag itself stays; the flag lets a client say a table is hidden instead of "no replicas".
        data.push(shown ? row : { ...row, max_lag_replica: null, max_lag_replica_hidden: true });
      }
      return { data, hiddenRows: 0 };
    }

    if (metric === "schema_totals") {
      return { data: rows, hiddenRows: 0 };
    }

    return { data: [], hiddenRows: rows.length };
  }
}

/** Only objects are rows; a stored payload that is anything else is shown as empty. */
export function snapshotRows(payload: unknown): SnapshotRow[] {
  if (!Array.isArray(payload)) return [];
  return payload.filter((row): row is SnapshotRow => typeof row === "object" && row !== null && !Array.isArray(row));
}
