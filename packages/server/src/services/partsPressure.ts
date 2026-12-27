/**
 * Parts pressure — the one place that builds the SQL behind the "too many
 * parts" view. Both readers use it: the Metrics page (services/clickhouse.ts)
 * and the fleet snapshot (services/fleetMetrics.ts), so the page, the fleet
 * tile, the alerter and the CLI cannot disagree about a rate or a threshold.
 *
 * No imports from the rest of the server: both readers load this module, and
 * one of them is loaded by the other's tests.
 */

/** ClickHouse's own defaults, used only when system.merge_tree_settings gives nothing. */
export const DEFAULT_PARTS_TO_THROW_INSERT = 3000;
export const DEFAULT_PARTS_TO_DELAY_INSERT = 1000;
export const DEFAULT_MAX_AVG_PART_SIZE = 1073741824;

/**
 * What ClickHouse does to an insert into this table right now.
 * `not_applicable`: the parts of the worst partition average above
 * `max_avg_part_size_for_too_many_parts`, so neither threshold is applied.
 */
export type PartsPressureState = "ok" | "delaying" | "rejecting" | "not_applicable";

const STATES: readonly PartsPressureState[] = ["ok", "delaying", "rejecting", "not_applicable"];

export interface PartsPressureRow {
  database: string;
  table: string;
  active_parts: number;
  max_parts_in_partition: number;
  rows: number;
  bytes: number;
  merges_running: number;
  /** New parts written by inserts, per minute. */
  insert_parts_per_min: number;
  /** Parts merged away (the sources of finished merges), per minute. */
  merge_parts_per_min: number;
  /** Finished merges per minute. Each one also writes one part. */
  merges_per_min: number;
  /** Effective parts_to_throw_insert. */
  parts_threshold: number;
  /** Effective parts_to_delay_insert; 0 means inserts are never delayed. */
  parts_to_delay_insert: number;
  /** Effective max_avg_part_size_for_too_many_parts in bytes; 0 means the guard is off. */
  max_avg_part_size_for_too_many_parts: number;
  /** Average size in bytes of the active parts of the worst partition. */
  avg_part_bytes: number;
  state: PartsPressureState;
  net_parts_per_min: number;
  /** Minutes until the worst partition reaches parts_threshold; -1 when it is not heading there. */
  eta_minutes: number;
}

export interface PartsPressureQueryOptions {
  /** Rate lookback in minutes. */
  windowMinutes: number;
  /** How many tables to return, worst partition first. */
  limit: number;
  /** False leaves system.part_log out, for a server that does not have it: rates are then 0. */
  withPartLog?: boolean;
}

function positiveInteger(value: number, fallback: number, max: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}

/** One merge_tree_settings value as a number, or NULL when the server does not list it. */
function globalSetting(name: string): string {
  return `(SELECT toFloat64OrNull(value) FROM system.merge_tree_settings WHERE name = '${name}')`;
}

/**
 * A table's own `SETTINGS name = N` as text ('' when it has none), read from
 * `system.tables.engine_full`: the engine clause only, so a column's COMMENT
 * or DEFAULT, or the table's COMMENT, that happens to say
 * `parts_to_throw_insert = 5` is not read as the threshold (they are part of
 * `create_table_query`; observed on 23.8 and 25.8). The name must follow the
 * `SETTINGS` keyword, at its start or after a comma, which also keeps
 * `parts_to_throw_insert` from matching `inactive_parts_to_throw_insert`.
 * Backslashes are doubled once for ClickHouse's string literal.
 */
function tableSetting(name: string): string {
  return `extract(engine_full, '\\\\bSETTINGS\\\\s(?:.*,\\\\s*)?${name}\\\\s*=\\\\s*(\\\\d+)')`;
}

/**
 * The parts-pressure SELECT.
 *
 * The rate counts parts, not events. One finished merge (`MergeParts`, which
 * is logged once at the end; `MergePartsStart` is not counted) removes
 * `length(merged_from)` parts and writes one, so
 *   net = new parts - (parts merged away - merges).
 * Counting merge events instead reads a table that merges ten parts at a time
 * as falling behind when it is keeping up.
 *
 * The state follows ClickHouse's own check: the largest active part count of
 * any partition against the two thresholds, skipped when the parts of that
 * partition average above `max_avg_part_size_for_too_many_parts`.
 */
export function buildPartsPressureQuery(options: PartsPressureQueryOptions): string {
  const window = positiveInteger(options.windowMinutes, 10, 1440);
  const limit = positiveInteger(options.limit, 20, 1000);
  const logAgg = options.withPartLog === false
    ? `log_agg AS (
        SELECT '' AS database, '' AS table, 0. AS insert_parts_per_min, 0. AS merge_parts_per_min, 0. AS merges_per_min
        WHERE 0
      ),`
    : `log_agg AS (
        SELECT
          database,
          table,
          countIf(event_type = 'NewPart') / ${window}.0 AS insert_parts_per_min,
          sumIf(length(merged_from), event_type = 'MergeParts') / ${window}.0 AS merge_parts_per_min,
          countIf(event_type = 'MergeParts') / ${window}.0 AS merges_per_min
        FROM system.part_log
        WHERE event_time >= now() - INTERVAL ${window} MINUTE
          AND event_date >= toDate(now() - INTERVAL ${window} MINUTE)
          AND event_type IN ('NewPart', 'MergeParts')
          AND error = 0
        GROUP BY database, table
      ),`;
  return `
    WITH
      ${globalSetting("parts_to_throw_insert")} AS global_throw_raw,
      if(global_throw_raw > 0, global_throw_raw, ${DEFAULT_PARTS_TO_THROW_INSERT}) AS global_throw,
      ifNull(${globalSetting("parts_to_delay_insert")}, ${DEFAULT_PARTS_TO_DELAY_INSERT}) AS global_delay,
      ifNull(${globalSetting("max_avg_part_size_for_too_many_parts")}, ${DEFAULT_MAX_AVG_PART_SIZE}) AS global_guard,
      parts_agg AS (
        SELECT
          database,
          table,
          sum(part_count) AS active_parts,
          max(part_count) AS max_parts_in_partition,
          argMax(part_bytes, part_count) AS worst_partition_bytes,
          sum(part_rows) AS rows,
          sum(part_bytes) AS bytes
        FROM (
          SELECT
            database,
            table,
            partition_id,
            count() AS part_count,
            sum(rows) AS part_rows,
            sum(bytes_on_disk) AS part_bytes
          FROM system.parts
          WHERE active
            AND database NOT IN ('system', 'information_schema', 'INFORMATION_SCHEMA')
          GROUP BY database, table, partition_id
        )
        GROUP BY database, table
      ),
      merges_agg AS (
        SELECT database, table, count() AS merges_running
        FROM system.merges
        GROUP BY database, table
      ),
      ${logAgg}
      settings_agg AS (
        SELECT
          database,
          name AS table,
          ${tableSetting("parts_to_throw_insert")} AS table_throw,
          ${tableSetting("parts_to_delay_insert")} AS table_delay,
          ${tableSetting("max_avg_part_size_for_too_many_parts")} AS table_guard
        FROM system.tables
        WHERE database NOT IN ('system', 'information_schema', 'INFORMATION_SCHEMA')
      )
    SELECT
      p.database AS database,
      p.table AS table,
      p.active_parts AS active_parts,
      p.max_parts_in_partition AS max_parts_in_partition,
      p.rows AS rows,
      p.bytes AS bytes,
      coalesce(m.merges_running, 0) AS merges_running,
      coalesce(l.insert_parts_per_min, 0) AS insert_parts_per_min,
      coalesce(l.merge_parts_per_min, 0) AS merge_parts_per_min,
      coalesce(l.merges_per_min, 0) AS merges_per_min,
      if(toFloat64OrZero(s.table_throw) > 0, toFloat64OrZero(s.table_throw), global_throw) AS parts_threshold,
      if(s.table_delay != '', toFloat64OrZero(s.table_delay), global_delay) AS parts_to_delay_insert,
      if(s.table_guard != '', toFloat64OrZero(s.table_guard), global_guard) AS max_avg_part_size_for_too_many_parts,
      if(p.max_parts_in_partition > 0, p.worst_partition_bytes / p.max_parts_in_partition, 0) AS avg_part_bytes,
      multiIf(
        max_avg_part_size_for_too_many_parts > 0 AND avg_part_bytes > max_avg_part_size_for_too_many_parts, 'not_applicable',
        p.max_parts_in_partition >= parts_threshold, 'rejecting',
        parts_to_delay_insert > 0 AND p.max_parts_in_partition >= parts_to_delay_insert, 'delaying',
        'ok'
      ) AS state,
      round(insert_parts_per_min - (merge_parts_per_min - merges_per_min), 4) AS net_parts_per_min,
      if(
        net_parts_per_min > 0 AND state != 'not_applicable',
        greatest(0, parts_threshold - p.max_parts_in_partition) / net_parts_per_min,
        -1
      ) AS eta_minutes
    FROM parts_agg p
    LEFT JOIN merges_agg m ON p.database = m.database AND p.table = m.table
    LEFT JOIN log_agg l ON p.database = l.database AND p.table = l.table
    LEFT JOIN settings_agg s ON p.database = s.database AND p.table = s.table
    ORDER BY max_parts_in_partition DESC
    LIMIT ${limit}
  `;
}

function numberOf(value: unknown, fallback: number = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function isState(value: unknown): value is PartsPressureState {
  return STATES.some((state) => state === value);
}

/**
 * The state of a row from its own numbers. ClickHouse computes it in the
 * query; this is the same rule for a row that carries no state, such as a
 * fleet snapshot stored by an older server.
 */
export function partsPressureState(row: {
  max_parts_in_partition: number;
  parts_threshold: number;
  parts_to_delay_insert: number;
  max_avg_part_size_for_too_many_parts: number;
  avg_part_bytes: number;
}): PartsPressureState {
  const guard = row.max_avg_part_size_for_too_many_parts;
  if (guard > 0 && row.avg_part_bytes > guard) return "not_applicable";
  if (row.parts_threshold > 0 && row.max_parts_in_partition >= row.parts_threshold) return "rejecting";
  if (row.parts_to_delay_insert > 0 && row.max_parts_in_partition >= row.parts_to_delay_insert) return "delaying";
  return "ok";
}

/** One result row of {@link buildPartsPressureQuery} with every number coerced (ClickHouse sends UInt64 as text). */
export function toPartsPressureRow(raw: Record<string, unknown>): PartsPressureRow {
  const numbers = {
    max_parts_in_partition: numberOf(raw.max_parts_in_partition),
    parts_threshold: numberOf(raw.parts_threshold) || DEFAULT_PARTS_TO_THROW_INSERT,
    parts_to_delay_insert: numberOf(raw.parts_to_delay_insert),
    max_avg_part_size_for_too_many_parts: numberOf(raw.max_avg_part_size_for_too_many_parts),
    avg_part_bytes: numberOf(raw.avg_part_bytes),
  };
  return {
    database: String(raw.database ?? ""),
    table: String(raw.table ?? ""),
    active_parts: numberOf(raw.active_parts),
    rows: numberOf(raw.rows),
    bytes: numberOf(raw.bytes),
    merges_running: numberOf(raw.merges_running),
    insert_parts_per_min: numberOf(raw.insert_parts_per_min),
    merge_parts_per_min: numberOf(raw.merge_parts_per_min),
    merges_per_min: numberOf(raw.merges_per_min),
    ...numbers,
    state: isState(raw.state) ? raw.state : partsPressureState(numbers),
    net_parts_per_min: numberOf(raw.net_parts_per_min),
    eta_minutes: numberOf(raw.eta_minutes, -1),
  };
}

/** Rows written by one insert: the bucket bounds of the insert-size distribution. */
export const INSERT_SIZE_SMALL_BELOW = 1000;
export const INSERT_SIZE_LARGE_ABOVE = 100000;
/** Hours of system.part_log the distribution covers. */
export const INSERT_SIZE_HOURS = 24;
/** Seconds ClickHouse may spend on the distribution. */
export const INSERT_SIZE_TIMEOUT_SECONDS = 15;
/** Most inserts read from the log; past it the result says it is truncated. */
export const INSERT_SIZE_MAX_INSERTS = 500000;

export type InsertSizesUnavailableReason = "part_log_missing" | "part_log_denied";

export interface InsertSizes {
  available: boolean;
  /** Why there is nothing to show; null when available. */
  reason: InsertSizesUnavailableReason | null;
  hours: number;
  inserts: number;
  /** Inserts that wrote fewer than 1,000 rows. */
  small: number;
  /** Inserts that wrote 1,000 to 100,000 rows. */
  medium: number;
  /** Inserts that wrote more than 100,000 rows. */
  large: number;
  median_rows: number;
  /** True when the log held more inserts than were read. */
  truncated: boolean;
}

/**
 * Inserts into one table by rows written, from system.part_log. Grouped by
 * query id because one insert writes a part per partition it touches (and a
 * part per materialized-view target, which are other tables and are filtered
 * out here): it is still one insert. A row with no query id counts on its own.
 * The table is named by the `database` and `table` query parameters.
 */
export function buildInsertSizesQuery(): string {
  return `
    SELECT
      count() AS inserts,
      countIf(insert_rows < ${INSERT_SIZE_SMALL_BELOW}) AS small,
      countIf(insert_rows >= ${INSERT_SIZE_SMALL_BELOW} AND insert_rows <= ${INSERT_SIZE_LARGE_ABOVE}) AS medium,
      countIf(insert_rows > ${INSERT_SIZE_LARGE_ABOVE}) AS large,
      if(inserts > 0, quantileExact(0.5)(insert_rows), 0) AS median_rows
    FROM (
      SELECT sum(rows) AS insert_rows
      FROM system.part_log
      WHERE event_type = 'NewPart'
        AND error = 0
        AND database = {database:String}
        AND table = {table:String}
        AND event_date >= toDate(now() - INTERVAL ${INSERT_SIZE_HOURS} HOUR)
        AND event_time >= now() - INTERVAL ${INSERT_SIZE_HOURS} HOUR
      GROUP BY if(query_id != '', query_id, part_name)
      LIMIT ${INSERT_SIZE_MAX_INSERTS}
    )
  `;
}

export function unavailableInsertSizes(reason: InsertSizesUnavailableReason): InsertSizes {
  return { available: false, reason, hours: INSERT_SIZE_HOURS, inserts: 0, small: 0, medium: 0, large: 0, median_rows: 0, truncated: false };
}

export function toInsertSizes(raw: Record<string, unknown> | undefined): InsertSizes {
  const inserts = numberOf(raw?.inserts);
  return {
    available: true,
    reason: null,
    hours: INSERT_SIZE_HOURS,
    inserts,
    small: numberOf(raw?.small),
    medium: numberOf(raw?.medium),
    large: numberOf(raw?.large),
    median_rows: numberOf(raw?.median_rows),
    truncated: inserts >= INSERT_SIZE_MAX_INSERTS,
  };
}

export interface NodeRead {
  /** hostName() of the node that answered. */
  host: string;
  /** Distinct nodes of the widest cluster this node is part of; 1 when it is in none. */
  nodes: number;
  /** That cluster's name, or null. */
  cluster: string | null;
}

/**
 * Which node answers and how many its cluster lists. A node can be in several
 * clusters of system.clusters (one per topology); the widest one that holds
 * this node is the one a reader would call "the cluster".
 */
export function buildNodeReadQuery(): string {
  return `
    SELECT
      hostName() AS host,
      (
        SELECT (max(nodes), argMax(cluster, nodes))
        FROM (
          SELECT cluster, uniqExact(host_name, port) AS nodes
          FROM system.clusters
          GROUP BY cluster
          HAVING max(is_local) = 1
        )
      ) AS widest
  `;
}

export function toNodeRead(raw: Record<string, unknown> | undefined): NodeRead {
  const widest = Array.isArray(raw?.widest) ? raw.widest : [];
  const nodes = numberOf(widest[0]);
  const cluster = typeof widest[1] === "string" && widest[1] !== "" ? widest[1] : null;
  return {
    host: String(raw?.host ?? ""),
    nodes: nodes >= 1 ? Math.floor(nodes) : 1,
    cluster: nodes >= 1 ? cluster : null,
  };
}
