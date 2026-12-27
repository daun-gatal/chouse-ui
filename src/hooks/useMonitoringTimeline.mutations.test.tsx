/**
 * The mutations statements must run on ClickHouse 23.8 (no `is_killed`
 * column) and report whether a failure is still current.
 */

import type { ReactElement, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useMutationFailedAttempts, useMutations } from "./useMonitoringTimeline";

const executeQuery = vi.fn<(sql: string) => Promise<{ data: Array<Record<string, unknown>> }>>();

vi.mock("@/api", () => ({
  queryApi: { executeQuery: (sql: string) => executeQuery(sql) },
}));

function wrapper({ children }: { children: ReactNode }): ReactElement {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** A row as ClickHouse 23.8 returns it: counters as strings, no `is_killed`. */
const ROW_23_8 = {
  database: "d", table: "t", mutation_id: "mutation_4.txt", command: "UPDATE b = toUInt32(s) WHERE 1", create_time_str: "2026-12-27 03:18:47",
  parts_to_do: "1", total_parts: "3", is_done: 0, latest_failed_part: "2_2_2_0", latest_fail_reason: "Code: 6. DB::Exception: Cannot parse string 'x' as UInt32",
  latest_fail_time_str: "2026-12-27 03:19:20", failed_part_pending: 1, fail_recent: 1,
};

describe("useMutations", () => {
  beforeEach(() => {
    executeQuery.mockReset();
  });

  it("never names is_killed outright, and asks the server whether the failure is current", async () => {
    executeQuery.mockResolvedValue({ data: [] });
    const { result } = renderHook(() => useMutations(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const sql = executeQuery.mock.calls[0][0];
    expect(sql).toContain("COLUMNS('^is_killed$')");
    expect(sql.replace("COLUMNS('^is_killed$')", "")).not.toContain("is_killed");
    expect(sql).not.toContain("latest_fail_error_code_name");
    expect(sql).toContain("has(m.parts_to_do_names, m.latest_failed_part) AS failed_part_pending");
    expect(sql).toContain("m.latest_fail_time >= now() - INTERVAL 15 MINUTE AS fail_recent");
  });

  it("maps a 23.8 row (no is_killed) and a newer one", async () => {
    executeQuery.mockResolvedValue({ data: [ROW_23_8, { ...ROW_23_8, mutation_id: "mutation_5.txt", is_done: 1, is_killed: 1, failed_part_pending: 0, fail_recent: 0 }] });
    const { result } = renderHook(() => useMutations(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.[0]).toEqual({
      database: "d", table: "t", mutation_id: "mutation_4.txt", command: "UPDATE b = toUInt32(s) WHERE 1", create_time: "2026-12-27 03:18:47",
      parts_to_do: 1, total_parts: 3, is_done: 0, is_killed: 0, latest_failed_part: "2_2_2_0", latest_fail_reason: "Code: 6. DB::Exception: Cannot parse string 'x' as UInt32",
      latest_fail_time: "2026-12-27 03:19:20", failed_part_pending: true, fail_recent: true,
    });
    expect(result.current.data?.[1]).toMatchObject({ is_killed: 1, failed_part_pending: false, fail_recent: false });
  });

  it("reports an unknown pending state as null, not as false", async () => {
    const { failed_part_pending: _dropped, ...withoutPending } = ROW_23_8;
    executeQuery.mockResolvedValue({ data: [withoutPending] });
    const { result } = renderHook(() => useMutations(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.[0].failed_part_pending).toBeNull();
  });
});

describe("useMutationFailedAttempts", () => {
  beforeEach(() => {
    executeQuery.mockReset();
  });

  it("counts failed MutatePart rows for the table and source part in the last hour", async () => {
    executeQuery.mockResolvedValue({ data: [{ attempts: "11" }] });
    const { result } = renderHook(() => useMutationFailedAttempts({ database: "d", table: "t", part: "2_2_2_0" }), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toBe(11);
    const sql = executeQuery.mock.calls[0][0].replace(/\s+/g, " ");
    expect(sql).toContain("FROM system.part_log WHERE event_type = 'MutatePart' AND error != 0 AND database = 'd' AND table = 't' AND has(merged_from, '2_2_2_0')");
    expect(sql).toContain("event_time >= now() - INTERVAL 1 HOUR");
  });

  it("escapes names read back from the server", async () => {
    executeQuery.mockResolvedValue({ data: [{ attempts: 0 }] });
    const { result } = renderHook(() => useMutationFailedAttempts({ database: "it's", table: "a\\b", part: "x' OR 1=1 --" }), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const sql = executeQuery.mock.calls[0][0];
    expect(sql).toContain("database = 'it\\'s'");
    expect(sql).toContain("table = 'a\\\\b'");
    expect(sql).toContain("has(merged_from, 'x\\' OR 1=1 --')");
  });

  it("is an error, not zero, when part_log cannot be read, and sends nothing while disabled", async () => {
    executeQuery.mockRejectedValue(new Error("Unknown table expression identifier 'system.part_log'"));
    const failed = renderHook(() => useMutationFailedAttempts({ database: "d", table: "t", part: "p" }), { wrapper });
    await waitFor(() => expect(failed.result.current.isError).toBe(true));
    expect(failed.result.current.data).toBeUndefined();
    executeQuery.mockClear();
    const off = renderHook(() => useMutationFailedAttempts({ database: "d", table: "t", part: "" }, { enabled: false }), { wrapper });
    expect(off.result.current.fetchStatus).toBe("idle");
    expect(executeQuery).not.toHaveBeenCalled();
  });
});
