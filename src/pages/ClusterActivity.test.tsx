import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MutationRow } from "@/hooks/useMonitoringTimeline";
import { useAuthStore, useRbacStore } from "@/stores";

import ClusterActivityPage from "./ClusterActivity";

const state = vi.hoisted(() => ({ mutations: [] as unknown[] }));
const idle = vi.hoisted(() => ({
  data: undefined,
  isLoading: false,
  isFetching: false,
  isError: false,
  error: null,
  refetch: async (): Promise<void> => undefined,
}));

vi.mock("@/hooks/useMonitoringTimeline", () => ({
  useMutations: () => ({ ...idle, data: state.mutations }),
  useMutationFailedAttempts: () => ({ data: 4, isError: false }),
  useReplicationQueue: () => idle,
  useReplicaStatus: () => idle,
  useBlockedTaskSummary: () => idle,
  useClusterTopology: () => idle,
  useDistributionQueue: () => idle,
  useDistributedDDLQueue: () => idle,
}));

vi.mock("@/features/observe/hooks", () => ({
  useRemediationActions: () => ({ data: undefined, isLoading: false }),
  useRemediationCatalog: () => ({ data: undefined }),
  useProposeAction: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDecideAction: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRunAction: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRollbackAction: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

function row(patch: Partial<MutationRow> = {}): MutationRow {
  return {
    database: "shop", table: "orders", mutation_id: "mutation_4.txt", command: "UPDATE b = toUInt32(s) WHERE 1", create_time: "2026-12-27 03:20:02",
    parts_to_do: 1, total_parts: 3, is_done: 0, is_killed: 0, latest_failed_part: "2_2_2_0",
    latest_fail_reason: "Code: 6. DB::Exception: Cannot parse string 'x' as UInt32", latest_fail_time: "2026-12-27 03:20:10",
    failed_part_pending: true, fail_recent: true, ...patch,
  };
}

/** Three mutations of one table stuck on the same part, newest first, and an unrelated healthy one. */
const MUTATIONS: MutationRow[] = [
  row({ mutation_id: "mutation_6.txt", command: "UPDATE b = b + 10 WHERE 1" }),
  row({ mutation_id: "mutation_5.txt", command: "UPDATE b = b + 1 WHERE 1" }),
  row(),
  row({ table: "customers", mutation_id: "mutation_9.txt", command: "DELETE WHERE id = 7", latest_failed_part: "", latest_fail_reason: "", latest_fail_time: "", failed_part_pending: false, fail_recent: false }),
];

function statusCells(): Array<string | null> {
  return screen.getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell")[0].textContent);
}

function renderPage(onboardingView?: string): void {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ClusterActivityPage embedded onboardingView={onboardingView} />
    </QueryClientProvider>,
  );
}

describe("Cluster activity › Mutations", () => {
  beforeEach(() => {
    state.mutations = MUTATIONS;
    useAuthStore.setState({ activeConnectionId: "conn-1", sessionId: "session-1" });
    useRbacStore.setState({ isAuthenticated: true, permissions: [] });
  });

  afterEach(() => cleanup());

  it("groups the mutations stuck behind one failing part and opens the oldest", () => {
    renderPage();

    expect(statusCells()).toEqual(["FailingBehind mutation_4", "FailingBehind mutation_4", "FailingOldest of 3", "Active"]);

    const toggles = screen.getAllByRole("button", { name: /^Why mutation_\d+ is failing$/ });
    expect(toggles).toHaveLength(1);
    fireEvent.click(toggles[0]);
    expect(toggles[0].getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/^All 3 name part/).textContent).toBe("All 3 name part 2_2_2_0 and the same error");
  });

  it("keeps a row in its group when the search hides the rest of it", () => {
    renderPage();

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "b + 10" } });

    expect(statusCells()).toEqual(["FailingBehind mutation_4"]);
    expect(screen.queryByRole("button", { name: /^Why mutation_\d+ is failing$/ })).toBeNull();
  });

  it("shows the empty state when no mutation is loaded", () => {
    state.mutations = [];
    renderPage();

    expect(screen.queryByRole("table")).toBeNull();
  });
});

describe("Cluster activity › guided view", () => {
  beforeEach(() => {
    state.mutations = MUTATIONS;
    useAuthStore.setState({ activeConnectionId: "conn-1", sessionId: "session-1" });
    useRbacStore.setState({ isAuthenticated: true, permissions: [] });
  });

  afterEach(() => cleanup());

  it("lands on the view the guide names and still lets the viewer switch", () => {
    renderPage("simulator");
    expect(screen.queryAllByRole("row")).toHaveLength(0);

    // The guide is still set (a running tour keeps the parameter in the URL).
    fireEvent.click(screen.getByRole("button", { name: /^Mutations/ }));
    expect(statusCells()).toHaveLength(4);
  });
});
