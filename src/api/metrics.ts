/**
 * Metrics API
 */

import { api } from './client';

// ============================================
// Types
// ============================================

export interface SystemStats {
  version: string;
  uptime: number;
  databaseCount: number;
  tableCount: number;
  totalRows: number;
  totalSize: string;
  memoryUsage: string;
  memoryTotal: string;
  memoryPercentage: number;
  cpuLoad: number;
  activeConnections: number;
  activeQueries: number;
}

export interface RecentQuery {
  query: string;
  duration: number;
  status: 'Success' | 'Error';
  time: string;
}

// ============================================
// Production Metrics Types
// ============================================

export interface QueryLatencyMetrics {
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  max_ms: number;
  avg_ms: number;
  slow_queries_count: number;
}

export interface DiskMetrics {
  name: string;
  path: string;
  free_space: number;
  total_space: number;
  used_space: number;
  used_percent: number;
}

export interface MergeMetrics {
  merges_running: number;
  mutations_running: number;
  merged_rows_per_sec: number;
  merged_bytes_per_sec: number;
  merges_mutations_memory: number;
  pending_mutations: number;
}

export interface ReplicationMetrics {
  database: string;
  table: string;
  absolute_delay: number;
  queue_size: number;
  is_leader: boolean;
  is_readonly: boolean;
  total_replicas: number;
  active_replicas: number;
}

export interface CacheMetrics {
  mark_cache_hits: number;
  mark_cache_misses: number;
  mark_cache_hit_ratio: number;
  uncompressed_cache_hits: number;
  uncompressed_cache_misses: number;
  uncompressed_cache_hit_ratio: number;
  compiled_expression_cache_count: number;
}

export interface ResourceMetrics {
  cpu_load: number;
  memory_resident: number;
  memory_tracking: number;
  background_pool_tasks: number;
  background_schedule_pool_tasks: number;
  background_merges_mutations_pool_tasks: number;
  global_threads: number;
  local_threads: number;
  file_descriptors_used: number;
  file_descriptors_max: number;
  read_rate: number; // Bytes read per second
  // New metrics
  load_average_15?: number;
  total_parts?: number;
  max_parts_per_partition?: number;
  primary_key_cache_bytes?: number;
  primary_key_cache_files?: number;

}

export interface ErrorMetrics {
  exception_code: number;
  exception_name: string;
  count: number;
  sample_error: string;
  last_occurred: string;
}

export interface InsertThroughputMetrics {
  timestamp: number;
  rows_per_second: number;
  bytes_per_second: number;
  inserts_per_second: number;
}

export interface TopTableBySize {
  database: string;
  table: string;
  rows: number;
  bytes_on_disk: number;
  compressed_size: string;
  parts_count: number;
}

/**
 * What ClickHouse does to an insert into the table right now. `not_applicable`:
 * the parts of the worst partition average above the size guard, so neither
 * threshold is applied.
 */
export type PartsPressureState = 'ok' | 'delaying' | 'rejecting' | 'not_applicable';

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
  /** Finished merges per minute; each also writes one part. */
  merges_per_min?: number;
  /** Effective parts_to_throw_insert (the reject threshold). */
  parts_threshold: number;
  /** Effective parts_to_delay_insert; 0 means inserts are never delayed. */
  parts_to_delay_insert?: number;
  /** Effective max_avg_part_size_for_too_many_parts in bytes; 0 means the guard is off. */
  max_avg_part_size_for_too_many_parts?: number;
  /** Average size in bytes of the active parts of the worst partition. */
  avg_part_bytes?: number;
  state?: PartsPressureState;
  net_parts_per_min: number;
  eta_minutes: number;
}

const PARTS_PRESSURE_STATES: readonly PartsPressureState[] = ['ok', 'delaying', 'rejecting', 'not_applicable'];

function finiteOrZero(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The state of a parts-pressure row. The server sends it; a row without one (a
 * fleet snapshot stored before the server knew the delay threshold) is judged
 * by the same rule from the numbers it does carry, and a threshold it does not
 * carry cannot be passed.
 */
export function partsPressureState(row: {
  state?: unknown;
  max_parts_in_partition?: unknown;
  parts_threshold?: unknown;
  parts_to_delay_insert?: unknown;
  max_avg_part_size_for_too_many_parts?: unknown;
  avg_part_bytes?: unknown;
}): PartsPressureState {
  const sent = PARTS_PRESSURE_STATES.find((state) => state === row.state);
  if (sent) return sent;
  const worst = finiteOrZero(row.max_parts_in_partition);
  const reject = finiteOrZero(row.parts_threshold);
  const delay = finiteOrZero(row.parts_to_delay_insert);
  const guard = finiteOrZero(row.max_avg_part_size_for_too_many_parts);
  if (guard > 0 && finiteOrZero(row.avg_part_bytes) > guard) return 'not_applicable';
  if (reject > 0 && worst >= reject) return 'rejecting';
  if (delay > 0 && worst >= delay) return 'delaying';
  return 'ok';
}

export type InsertSizesUnavailableReason = 'part_log_missing' | 'part_log_denied';

/** Inserts into one table over the last `hours`, by rows written. */
export interface InsertSizes {
  available: boolean;
  reason: InsertSizesUnavailableReason | null;
  hours: number;
  inserts: number;
  /** Fewer than 1,000 rows. */
  small: number;
  /** 1,000 to 100,000 rows. */
  medium: number;
  /** More than 100,000 rows. */
  large: number;
  median_rows: number;
  truncated: boolean;
}

/** The node that answers this connection and how many nodes its cluster lists. */
export interface NodeRead {
  host: string;
  nodes: number;
  cluster: string | null;
}

export interface DdlImpactEstimate {
  database: string;
  table: string;
  kind: 'update' | 'delete';
  where: string;
  affected_rows: number;
  total_rows: number;
  parts_to_rewrite: number;
  bytes_to_rewrite: number;
  est_duration_seconds: number;
  disk_free_bytes: number;
  disk_sufficient: boolean;
}

export interface NetworkMetrics {
  tcp_connections: number;
  http_connections: number;
  interserver_connections: number;
  mysql_connections: number;
  postgresql_connections: number;
  network_send_speed: number;
  network_receive_speed: number;
}

export interface MemoryHistoryMetric {
  timestamp: number;
  memory_resident_gb: number;
}

export interface SystemHistoryMetric {
  timestamp: number;
  queries: number;
  merges: number;
  mutations: number;
  parts: number;
}

export interface MergeHistoryMetric {
  timestamp: number;
  merges_running: number;
  mutations_running: number;
  merged_rows_per_sec: number;
  merged_bytes_per_sec: number;
  memory_usage: number;
}

export interface NetworkHistoryMetric {
  timestamp: number;
  network_send_speed: number;
  network_receive_speed: number;
}

export interface PerformanceHistoryMetric {
  timestamp: number;
  // CPU metrics (normalized ratio)
  cpu_user: number;
  cpu_system: number;
  cpu_wait: number;
  cpu_io_wait: number;
  // CPU usage in cores
  cpu_cores: number;
  // Load average
  load_average_15: number;
  // Query throughput
  queries_per_sec: number;
  selected_rows_per_sec: number;
  // Data throughput (bytes/sec)
  selected_bytes_per_sec: number;
  inserted_bytes_per_sec: number;
  read_from_disk_bytes_per_sec: number;
  read_from_fs_bytes_per_sec: number;
  write_to_disk_bytes_per_sec: number;
  write_to_fs_bytes_per_sec: number;
  // Process throughput
  inserted_rows_per_sec: number;
  merged_rows_per_sec: number;
  // Delayed inserts (backpressure indicator)
  delayed_inserts_per_sec: number;
  delayed_inserts_wait_sec: number;
}



export interface StorageCacheMetric {
  timestamp: number;
  // S3 metrics
  s3_read_bytes_per_sec: number;
  s3_read_microseconds: number;
  s3_read_errors_per_sec: number;
  // Disk S3 metrics
  disk_s3_put_requests_per_sec: number;
  disk_s3_get_requests_per_sec: number;
  // Cache hit rates (0-1 ratio)
  fs_cache_hit_rate: number;
  page_cache_hit_rate: number;
  // Filesystem cache size
  filesystem_cache_size: number;
}

export interface ConcurrencyMetric {
  timestamp: number;
  running_queries: number;
  running_merges: number;
  tcp_connections: number;
  http_connections: number;
  mysql_connections: number;
  interserver_connections: number;
  total_mergetree_parts: number;
  max_parts_per_partition: number;
}

export interface ZooKeeperMetric {
  timestamp: number;
  transactions_per_sec: number;
  wait_seconds: number;
  bytes_sent_per_sec: number;
  bytes_received_per_sec: number;
}

export interface ProductionMetrics {
  latency: QueryLatencyMetrics;
  disks: DiskMetrics[];
  merges: MergeMetrics;
  replication: ReplicationMetrics[];
  cache: CacheMetrics;
  network: NetworkMetrics;
  resources: ResourceMetrics;
  errors: ErrorMetrics[];
  insertThroughput: InsertThroughputMetrics[];
  topTables: TopTableBySize[];
  memory_history: MemoryHistoryMetric[];
  system_history: SystemHistoryMetric[];
  network_history: NetworkHistoryMetric[];
  // Comprehensive metrics
  performance_history: PerformanceHistoryMetric[];
  detailed_memory_history: DetailedMemoryMetric[];
  storage_cache_history: StorageCacheMetric[];
  concurrency_history: ConcurrencyMetric[];
  merges_history: MergeHistoryMetric[];
  zookeeper_history: ZooKeeperMetric[];
}

// ============================================
// API Functions
// ============================================

/**
 * Get system statistics
 */
export async function getSystemStats(): Promise<SystemStats> {
  return api.get<SystemStats>('/metrics/stats');
}

/**
 * Get recent queries. The server scopes them: everyone's from query_log with
 * query:history:view:all, otherwise only the caller's own CHouse queries.
 * @param limit - Number of queries to fetch
 * @param username - Optional ClickHouse user; it can only narrow the result
 */
export async function getRecentQueries(limit: number = 10, username?: string): Promise<RecentQuery[]> {
  return api.get<RecentQuery[]>('/metrics/recent-queries', {
    params: { limit, username },
  });
}

/** One row of the statement log, as the Logs page shows it. */
export interface QueryLogRow {
  type: string;
  event_date: string;
  event_time: string;
  event_timestamp: number;
  query_id: string;
  query: string;
  query_duration_ms: number;
  read_rows: number;
  read_bytes: number;
  memory_usage: number;
  user: string;
  exception: string;
  /** The CHouse account the statement was sent for, read by the server from its query id. */
  rbac_user_id: string | null;
}

export interface QueryLogRequest {
  limit: number;
  hoursBack: number;
  sortBy: string;
  sortDir: 'asc' | 'desc';
  /** An absolute window (`YYYY-MM-DD HH:MM:SS`); it replaces `hoursBack`. */
  range?: { start: string; end: string };
  /** A ClickHouse user to narrow to. */
  username?: string;
}

/**
 * Get the statement log. The server builds the query and scopes it: everyone's
 * statements with query:history:view:all, otherwise only the caller's own.
 */
export async function getQueryLogs(request: QueryLogRequest): Promise<QueryLogRow[]> {
  return api.post<QueryLogRow[]>('/metrics/query-logs', request);
}

/**
 * Get all production metrics in one optimized call
 * @param interval - Time interval in minutes (default: 60)
 */
export async function getProductionMetrics(interval: number = 60): Promise<ProductionMetrics> {
  return api.get<ProductionMetrics>('/metrics/production', {
    params: { interval },
  });
}

/**
 * Get query latency percentiles
 * @param interval - Time interval in minutes (default: 60)
 */
export async function getQueryLatency(interval: number = 60): Promise<QueryLatencyMetrics> {
  return api.get<QueryLatencyMetrics>('/metrics/latency', {
    params: { interval },
  });
}

/**
 * Get disk space usage metrics
 */
export async function getDiskMetrics(): Promise<DiskMetrics[]> {
  return api.get<DiskMetrics[]>('/metrics/disks');
}

/**
 * Get merge and mutation metrics
 */
export async function getMergeMetrics(): Promise<MergeMetrics> {
  return api.get<MergeMetrics>('/metrics/merges');
}

/**
 * Get replication status metrics
 */
export async function getReplicationMetrics(): Promise<ReplicationMetrics[]> {
  return api.get<ReplicationMetrics[]>('/metrics/replication');
}

/**
 * Get cache hit ratio metrics
 */
export async function getCacheMetrics(): Promise<CacheMetrics> {
  return api.get<CacheMetrics>('/metrics/cache');
}

/**
 * Get resource usage metrics
 */
export async function getResourceMetrics(): Promise<ResourceMetrics> {
  return api.get<ResourceMetrics>('/metrics/resources');
}

/**
 * Get error breakdown metrics
 * @param interval - Time interval in minutes (default: 60)
 */
export async function getErrorMetrics(interval: number = 60): Promise<ErrorMetrics[]> {
  return api.get<ErrorMetrics[]>('/metrics/errors', {
    params: { interval },
  });
}

/**
 * Get insert throughput time series
 * @param interval - Time interval in minutes (default: 60)
 */
export async function getInsertThroughput(interval: number = 60): Promise<InsertThroughputMetrics[]> {
  return api.get<InsertThroughputMetrics[]>('/metrics/insert-throughput', {
    params: { interval },
  });
}

/**
 * Get top tables by size
 * @param limit - Number of tables to return (default: 10)
 */
export async function getTopTables(limit: number = 10): Promise<TopTableBySize[]> {
  return api.get<TopTableBySize[]>('/metrics/top-tables', {
    params: { limit },
  });
}

/**
 * Get per-table parts pressure (insert-vs-merge race + projected "too many parts" eta)
 * @param interval - Rate window in minutes (default: 10)
 */
export async function getPartsPressure(interval: number = 10): Promise<PartsPressureRow[]> {
  return api.get<PartsPressureRow[]>('/metrics/parts-pressure', {
    params: { interval },
  });
}

/**
 * Inserts into one table over the last 24 hours, by rows written. `available`
 * is false (with a reason) when the server has no part log to read.
 */
export async function getInsertSizes(database: string, table: string): Promise<InsertSizes> {
  return api.get<InsertSizes>('/metrics/parts-pressure/insert-sizes', {
    params: { database, table },
  });
}

/** Which node answers this connection, and the size of its cluster. */
export async function getNodeRead(): Promise<NodeRead> {
  return api.get<NodeRead>('/metrics/node');
}

/**
 * Read-only impact estimate for an ALTER … UPDATE/DELETE mutation. The server
 * parses and estimates only — it never executes the statement.
 */
export async function simulateDdl(statement: string): Promise<DdlImpactEstimate> {
  return api.post<DdlImpactEstimate>('/metrics/ddl/simulate', { statement });
}

/**
 * Execute a custom metrics query (SELECT only)
 */
export async function executeMetricsQuery<T = Record<string, unknown>>(
  query: string
): Promise<{ meta: unknown[]; data: T[]; statistics: unknown; rows: number }> {
  return api.get('/metrics/custom', {
    params: { query },
  });
}


export interface DetailedMemoryMetric {
  timestamp: number;
  memory_tracking: number;
  memory_resident: number;
  jemalloc_allocated: number;
  jemalloc_resident: number;
  primary_key_memory: number;
  index_granularity_memory: number;
  merges_mutations_memory: number;
  cache_bytes: number;
}
