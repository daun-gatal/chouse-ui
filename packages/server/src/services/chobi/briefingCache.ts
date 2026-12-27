/**
 * One briefing per viewer per short window, shared by every route that serves
 * it (`/api/chobi/briefing`, `/api/fleet/briefing`): the same person gets the
 * same answer from both, and neither rebuilds what the other just built.
 */

import { filterTables } from "../../middleware/dataAccess";
import { InProcessApiClient } from "../ai/registry/inProcessApi";
import { buildBriefing, type Briefing } from "./briefing";

export interface BriefingRequest {
  userId: string;
  permissions: readonly string[];
  superAdmin: boolean;
  /** An administrator whose token is not narrowed: data access rules do not restrict them. */
  admin: boolean;
  /** The caller's own bearer token; every read behind the briefing is made with it. */
  token: string;
  /** Skip the cache, for an explicit refresh. */
  fresh: boolean;
}

/** A briefing is many reads; one per user per window is plenty for a view people glance at. */
const BRIEFING_TTL_MS = 30_000;
const MAX_CACHED_BRIEFINGS = 500;
const briefings = new Map<string, { value: Briefing; expiresAt: number }>();

/** The cache key covers what decides the briefing's content: the user and the permissions in this token. */
function cacheKey(request: BriefingRequest): string {
  return `${request.userId}|${request.admin ? "a" : "u"}|${request.superAdmin ? "*" : [...request.permissions].sort().join(",")}`;
}

export function resetBriefingCache(): void {
  briefings.clear();
}

export async function loadBriefing(request: BriefingRequest, now: number = Date.now()): Promise<Briefing> {
  const key = cacheKey(request);
  const cached = briefings.get(key);
  if (cached && cached.expiresAt > now && !request.fresh) return cached.value;

  const value = await buildBriefing(
    new InProcessApiClient(request.token),
    { id: request.userId, permissions: request.permissions, superAdmin: request.superAdmin },
    now,
    // The rule Monitoring › Metrics › Parts pressure filters its rows with.
    (connectionId, database, tables) => filterTables(request.userId, request.admin, database, tables, connectionId),
  );
  if (briefings.size >= MAX_CACHED_BRIEFINGS) {
    for (const [k, entry] of briefings) if (entry.expiresAt <= now) briefings.delete(k);
    if (briefings.size >= MAX_CACHED_BRIEFINGS) briefings.delete(briefings.keys().next().value ?? "");
  }
  briefings.set(key, { value, expiresAt: now + BRIEFING_TTL_MS });
  return value;
}
