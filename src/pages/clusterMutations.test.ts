import { describe, expect, it } from "vitest";

import type { MutationRow } from "@/hooks/useMonitoringTimeline";
import { groupFailingMutations, isPlainIdentifier, mutationKey, mutationState, shortMutationId } from "./clusterMutations";

function row(patch: Partial<MutationRow> = {}): MutationRow {
  return {
    database: "d", table: "t", mutation_id: "mutation_4.txt", command: "UPDATE b = toUInt32(s) WHERE 1", create_time: "2026-12-27 03:20:02",
    parts_to_do: 1, total_parts: 3, is_done: 0, is_killed: 0, latest_failed_part: "", latest_fail_reason: "", latest_fail_time: "1970-01-01 00:00:00",
    failed_part_pending: false, fail_recent: false, ...patch,
  };
}

/** A row as ClickHouse 25.8 and 23.8 report a mutation failing on a part right now. */
function failing(patch: Partial<MutationRow> = {}): MutationRow {
  return row({
    latest_failed_part: "2_2_2_0", latest_fail_reason: "Code: 6. DB::Exception: Cannot parse string 'x' as UInt32", latest_fail_time: "2026-12-27 03:20:10",
    failed_part_pending: true, fail_recent: true, ...patch,
  });
}

describe("mutationState", () => {
  it("keeps Done, Killed and Active", () => {
    expect(mutationState(row())).toBe("active");
    expect(mutationState(row({ is_done: 1, parts_to_do: 0 }))).toBe("done");
    expect(mutationState(row({ is_done: 1, is_killed: 1 }))).toBe("killed");
    // A finished mutation is never failing, whatever is left in its failure columns.
    expect(mutationState(failing({ is_done: 1 }))).toBe("done");
  });

  it("is Failing while the part it failed on is still waiting", () => {
    expect(mutationState(failing())).toBe("failing");
    // An old failure that is still blocking: not recent, but the part still waits.
    expect(mutationState(failing({ fail_recent: false }))).toBe("failing");
  });

  it("is Active again once the failed part went through, even with the old reason still shown", () => {
    expect(mutationState(failing({ failed_part_pending: false }))).toBe("active");
    expect(mutationState(failing({ failed_part_pending: false, fail_recent: false }))).toBe("active");
  });

  it("falls back to how recent the failure is when the server did not say whether the part waits", () => {
    expect(mutationState(failing({ failed_part_pending: null, fail_recent: true }))).toBe("failing");
    expect(mutationState(failing({ failed_part_pending: null, fail_recent: false }))).toBe("active");
    // No part named at all: only the time can tell.
    expect(mutationState(failing({ latest_failed_part: "", failed_part_pending: false, fail_recent: true }))).toBe("failing");
    expect(mutationState(failing({ latest_failed_part: "", failed_part_pending: false, fail_recent: false }))).toBe("active");
  });

  it("is failing with the reason hidden when ClickHouse withholds it (27.1+ without SELECT on the table)", () => {
    expect(mutationState(failing({ latest_fail_reason: "" }))).toBe("failing_hidden");
    expect(mutationState(failing({ latest_fail_reason: "", latest_failed_part: "", failed_part_pending: false, fail_recent: true }))).toBe("failing_hidden");
    expect(mutationState(failing({ latest_fail_reason: "", failed_part_pending: false, fail_recent: false }))).toBe("active");
  });
});

describe("groupFailingMutations", () => {
  const three = [
    failing({ mutation_id: "mutation_6.txt", command: "UPDATE b = b + 10 WHERE 1" }),
    failing({ mutation_id: "mutation_4.txt" }),
    failing({ mutation_id: "mutation_5.txt", command: "UPDATE b = b + 1 WHERE 1" }),
  ];

  it("marks the oldest of the mutations stuck on one part and puts the rest behind it", () => {
    const groups = groupFailingMutations(three);
    expect(groups.get(mutationKey(three[1]))).toEqual({ role: "oldest", size: 3, oldestId: "mutation_4.txt", part: "2_2_2_0", sameReason: true });
    expect(groups.get(mutationKey(three[0]))).toMatchObject({ role: "behind", size: 3, oldestId: "mutation_4.txt" });
    expect(groups.get(mutationKey(three[2]))).toMatchObject({ role: "behind", oldestId: "mutation_4.txt" });
  });

  it("orders by creation time first, then by id with numbers compared as numbers", () => {
    const sameSecond = [failing({ mutation_id: "mutation_10.txt" }), failing({ mutation_id: "mutation_9.txt" })];
    expect(groupFailingMutations(sameSecond).get(mutationKey(sameSecond[1]))?.role).toBe("oldest");
    const earlier = [failing({ mutation_id: "mutation_3.txt", create_time: "2026-12-27 03:20:05" }), failing({ mutation_id: "mutation_7.txt", create_time: "2026-12-27 03:20:01" })];
    expect(groupFailingMutations(earlier).get(mutationKey(earlier[1]))?.role).toBe("oldest");
    const replicated = [failing({ mutation_id: "0000000012" }), failing({ mutation_id: "0000000003" })];
    expect(groupFailingMutations(replicated).get(mutationKey(replicated[0]))).toMatchObject({ role: "behind", oldestId: "0000000003" });
  });

  it("gives a mutation failing alone no group", () => {
    expect(groupFailingMutations([failing(), row({ mutation_id: "mutation_5.txt" })]).size).toBe(0);
    expect(groupFailingMutations([]).size).toBe(0);
  });

  it("keeps tables and databases apart", () => {
    const rows = [
      failing({ table: "t", mutation_id: "mutation_1.txt" }),
      failing({ table: "u", mutation_id: "mutation_1.txt" }),
      failing({ database: "e", table: "t", mutation_id: "mutation_2.txt" }),
    ];
    expect(groupFailingMutations(rows).size).toBe(0);
    const both = [...rows, failing({ table: "u", mutation_id: "mutation_2.txt" })];
    const groups = groupFailingMutations(both);
    expect(groups.size).toBe(2);
    expect(groups.get(mutationKey(both[1]))).toMatchObject({ role: "oldest", size: 2 });
    expect(groups.has(mutationKey(both[0]))).toBe(false);
  });

  it("keeps different failed parts apart", () => {
    const rows = [
      failing({ mutation_id: "mutation_1.txt" }),
      failing({ mutation_id: "mutation_2.txt", latest_failed_part: "3_3_3_0" }),
      failing({ mutation_id: "mutation_3.txt", latest_failed_part: "3_3_3_0" }),
    ];
    const groups = groupFailingMutations(rows);
    expect(groups.has(mutationKey(rows[0]))).toBe(false);
    expect(groups.get(mutationKey(rows[1]))).toMatchObject({ role: "oldest", size: 2, part: "3_3_3_0" });
  });

  it("ignores finished, killed and recovered rows, and rows that name no part", () => {
    const rows = [
      failing({ mutation_id: "mutation_1.txt" }),
      failing({ mutation_id: "mutation_2.txt", is_done: 1 }),
      failing({ mutation_id: "mutation_3.txt", is_done: 1, is_killed: 1 }),
      failing({ mutation_id: "mutation_4.txt", failed_part_pending: false }),
      failing({ mutation_id: "mutation_5.txt", latest_failed_part: "", failed_part_pending: false }),
      failing({ mutation_id: "mutation_6.txt", latest_failed_part: "", failed_part_pending: false }),
    ];
    expect(groupFailingMutations(rows).size).toBe(0);
  });

  it("groups rows whose reason is hidden, and says when the reasons differ", () => {
    const hidden = [failing({ mutation_id: "mutation_1.txt", latest_fail_reason: "" }), failing({ mutation_id: "mutation_2.txt", latest_fail_reason: "" })];
    expect(groupFailingMutations(hidden).get(mutationKey(hidden[0]))).toMatchObject({ role: "oldest", sameReason: true });
    const mixed = [failing({ mutation_id: "mutation_1.txt" }), failing({ mutation_id: "mutation_2.txt", latest_fail_reason: "Code: 241. Memory limit exceeded" })];
    expect(groupFailingMutations(mixed).get(mutationKey(mixed[0]))).toMatchObject({ size: 2, sameReason: false });
  });
});

describe("helpers", () => {
  it("shortens a MergeTree mutation id and leaves a Replicated one", () => {
    expect(shortMutationId("mutation_4.txt")).toBe("mutation_4");
    expect(shortMutationId("0000000012")).toBe("0000000012");
  });

  it("tells the same id in two tables apart", () => {
    expect(mutationKey(row({ table: "a" }))).not.toBe(mutationKey(row({ table: "b" })));
  });

  it("accepts only names the fix catalog takes", () => {
    expect(isPlainIdentifier("orders_2026")).toBe(true);
    expect(isPlainIdentifier("my-table")).toBe(false);
    expect(isPlainIdentifier("")).toBe(false);
  });
});
