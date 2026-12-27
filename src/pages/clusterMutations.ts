/**
 * What Monitoring › Cluster › Mutations says about a mutation beyond the raw
 * system.mutations row: whether its failure is still current, and which
 * mutations of a table are stuck behind the same part.
 */

import type { MutationRow } from "@/hooks/useMonitoringTimeline";

export type MutationState = "active" | "done" | "failing" | "failing_hidden" | "killed";

export interface MutationGroupInfo {
  /** The oldest holds the others up; the rest wait behind it. */
  role: "oldest" | "behind";
  /** How many unfinished mutations of the table name the same failed part. */
  size: number;
  /** `mutation_id` of the oldest one in the group. */
  oldestId: string;
  part: string;
  /** Every member reports the same failure reason. */
  sameReason: boolean;
}

/** A row's identity: a mutation id is only unique within its table. */
export function mutationKey(m: Pick<MutationRow, "database" | "table" | "mutation_id">): string {
  return JSON.stringify([m.database, m.table, m.mutation_id]);
}

/**
 * system.mutations keeps `latest_fail_*` for as long as the mutation is
 * unfinished on some servers, so a reason alone does not mean it is failing
 * now. The failure is current while the part it names is still waiting; where
 * no part is named (or the server did not say whether it waits), a failure in
 * the last minutes counts.
 */
function hasCurrentFailure(m: MutationRow): boolean {
  if (m.latest_failed_part && m.failed_part_pending !== null) return m.failed_part_pending;
  return m.fail_recent;
}

export function mutationState(m: MutationRow): MutationState {
  if (m.is_killed) return "killed";
  if (m.is_done) return "done";
  if (!hasCurrentFailure(m)) return "active";
  // From ClickHouse 27.1 the reason is empty for a role without SELECT on the table.
  return m.latest_fail_reason ? "failing" : "failing_hidden";
}

export function isFailingState(state: MutationState): boolean {
  return state === "failing" || state === "failing_hidden";
}

/** `mutation_12.txt` reads as `mutation_12`; a Replicated id (`0000000012`) is already short. */
export function shortMutationId(mutationId: string): string {
  return mutationId.replace(/\.txt$/, "");
}

/** Oldest first: by creation time, then by id with numbers compared as numbers (`mutation_4` before `mutation_10`). */
function byAge(a: MutationRow, b: MutationRow): number {
  if (a.create_time !== b.create_time) return a.create_time < b.create_time ? -1 : 1;
  return a.mutation_id.localeCompare(b.mutation_id, undefined, { numeric: true });
}

/**
 * Groups of two or more currently failing mutations of one table that name
 * the same failed part, keyed by `mutationKey`. ClickHouse copies the oldest
 * one's failure onto every mutation queued behind it, so only the oldest is
 * the cause. A mutation failing alone, or naming no part, is in no group.
 */
export function groupFailingMutations(rows: MutationRow[]): Map<string, MutationGroupInfo> {
  const byPart = new Map<string, MutationRow[]>();
  for (const m of rows) {
    if (!m.latest_failed_part || !isFailingState(mutationState(m))) continue;
    const key = JSON.stringify([m.database, m.table, m.latest_failed_part]);
    const members = byPart.get(key);
    if (members) members.push(m);
    else byPart.set(key, [m]);
  }
  const groups = new Map<string, MutationGroupInfo>();
  for (const members of byPart.values()) {
    if (members.length < 2) continue;
    const sorted = [...members].sort(byAge);
    const oldest = sorted[0];
    const sameReason = sorted.every((m) => m.latest_fail_reason === oldest.latest_fail_reason);
    sorted.forEach((m, index) => {
      groups.set(mutationKey(m), {
        role: index === 0 ? "oldest" : "behind",
        size: sorted.length,
        oldestId: oldest.mutation_id,
        part: oldest.latest_failed_part,
        sameReason,
      });
    });
  }
  return groups;
}

/** The fix catalog takes plain names only; anything else has to be killed by hand. */
export function isPlainIdentifier(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}
