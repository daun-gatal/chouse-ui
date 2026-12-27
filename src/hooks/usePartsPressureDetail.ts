/**
 * What the Parts pressure row opens to explain a table: how large its inserts
 * are (system.part_log) and who writes it (the Data › Pipelines writer rows).
 * Both are fetched only while a row is open.
 */

import { useQuery, type UseQueryResult } from "@tanstack/react-query";

import { getInsertSizes, type InsertSizes } from "@/api/metrics";
import { listPipelines, type Pipeline } from "@/api/observe";
import { RBAC_PERMISSIONS, useAuthStore, useRbacStore } from "@/stores";

const STALE_MS = 60_000;

/** One writer of a table, as Data › Pipelines reports it. */
export interface TableWriter {
  id: string;
  client: string;
  user: string;
  insertsPerMinute: number | null;
  medianRows: number | null;
  inefficient: boolean;
  /** Why it is flagged, in the collector's words. */
  reason: string | null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** `client:<user>|<client>` → the user. The pipeline's name has it too, but a client name may hold parentheses. */
function writerUser(sourceNode: string | null): string {
  if (!sourceNode?.startsWith("client:")) return "";
  const rest = sourceNode.slice("client:".length);
  const bar = rest.indexOf("|");
  return bar === -1 ? rest : rest.slice(0, bar);
}

/** The writer rows whose target is this table, busiest first. */
export function writersOfTable(pipelines: readonly Pipeline[], database: string, table: string): TableWriter[] {
  const target = `table:${database}.${table}`;
  return pipelines
    .filter((pipeline) => pipeline.kind === "writer" && pipeline.targetNode === target)
    .map((pipeline) => ({
      id: pipeline.id,
      client: pipeline.engine || "client",
      user: writerUser(pipeline.sourceNode),
      insertsPerMinute: numberOrNull(pipeline.attrs.insertsPerMinute),
      medianRows: numberOrNull(pipeline.attrs.medianRows),
      inefficient: pipeline.status === "inefficient",
      reason: pipeline.statusReason,
    }))
    .sort((a, b) => (b.insertsPerMinute ?? 0) - (a.insertsPerMinute ?? 0));
}

/** The account and connection are part of each key: neither answer is the same for another person or server. */
export const partsDetailKeys = {
  insertSizes: (userId: string | null, connectionId: string | null, database: string, table: string) =>
    ["parts-insert-sizes", userId, connectionId, database, table] as const,
  writers: (userId: string | null, connectionId: string | null) => ["parts-writers", userId, connectionId] as const,
};

export function useInsertSizes(database: string, table: string, enabled: boolean = true): UseQueryResult<InsertSizes> {
  const userId = useRbacStore((state) => state.user?.id ?? null);
  const activeConnectionId = useAuthStore((state) => state.activeConnectionId);
  const sessionId = useAuthStore((state) => state.sessionId);
  return useQuery({
    queryKey: partsDetailKeys.insertSizes(userId, activeConnectionId, database, table),
    queryFn: () => getInsertSizes(database, table),
    enabled: enabled && Boolean(activeConnectionId && sessionId),
    staleTime: STALE_MS,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

export interface TableWritersResult {
  /** False without `observe:view`: nothing is fetched and the caller shows nothing. */
  allowed: boolean;
  writers: TableWriter[];
  isLoading: boolean;
  isError: boolean;
}

/**
 * The writers of one table. One request serves every open row (the list is
 * per connection, the table is picked here), and none is sent without
 * `observe:view`.
 */
export function useTableWriters(database: string, table: string, enabled: boolean = true): TableWritersResult {
  const allowed = useRbacStore((state) => state.hasPermission(RBAC_PERMISSIONS.OBSERVE_VIEW));
  const userId = useRbacStore((state) => state.user?.id ?? null);
  const activeConnectionId = useAuthStore((state) => state.activeConnectionId);
  const query = useQuery({
    queryKey: partsDetailKeys.writers(userId, activeConnectionId),
    queryFn: () => listPipelines({ connectionId: activeConnectionId ?? undefined, kind: "writer" }),
    enabled: enabled && allowed && Boolean(activeConnectionId),
    staleTime: STALE_MS,
    retry: false,
    refetchOnWindowFocus: false,
  });
  return {
    allowed,
    writers: query.data ? writersOfTable(query.data, database, table) : [],
    isLoading: allowed && query.isLoading,
    isError: query.isError,
  };
}
