/**
 * Which ClickHouse node answers the active connection, and how many nodes its
 * cluster lists. Monitoring views read one node; this lets them say which.
 */

import { useQuery, type UseQueryResult } from "@tanstack/react-query";

import { getNodeRead, type NodeRead } from "@/api/metrics";
import { useAuthStore, useRbacStore } from "@/stores";

/** A load balancer may hand the next request to another node, so the answer is not kept for long. */
const STALE_MS = 60_000;

export function nodeReadKey(userId: string | null, connectionId: string | null): readonly [string, string | null, string | null] {
  return ["node-read", userId, connectionId];
}

export function useNodeRead(): UseQueryResult<NodeRead> {
  const userId = useRbacStore((state) => state.user?.id ?? null);
  const activeConnectionId = useAuthStore((state) => state.activeConnectionId);
  const sessionId = useAuthStore((state) => state.sessionId);
  return useQuery({
    queryKey: nodeReadKey(userId, activeConnectionId),
    queryFn: getNodeRead,
    enabled: Boolean(activeConnectionId && sessionId),
    staleTime: STALE_MS,
    retry: false,
    refetchOnWindowFocus: false,
  });
}
