import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RemediationAction } from "@/api/remediation";
import type { MutationRow } from "@/hooks/useMonitoringTimeline";
import { groupFailingMutations } from "./clusterMutations";
import { MutationsTable } from "./MutationsTable";

const state = vi.hoisted(() => ({
  granted: new Set<string>(),
  actions: [] as unknown[],
  attempts: { data: undefined as number | undefined, isError: false },
  attemptCalls: [] as Array<{ target: unknown; enabled: unknown }>,
  propose: vi.fn(),
}));

vi.mock("@/stores", async () => {
  const actual = await vi.importActual<typeof import("@/stores/rbac")>("@/stores/rbac");
  return {
    RBAC_PERMISSIONS: actual.RBAC_PERMISSIONS,
    useAuthStore: (select: (s: { activeConnectionId: string }) => unknown) => select({ activeConnectionId: "c1" }),
    useRbacStore: () => ({
      hasPermission: (p: string) => state.granted.has(p),
      hasAnyPermission: (ps: string[]) => ps.some((p) => state.granted.has(p)),
    }),
  };
});

const idle = vi.hoisted(() => ({ mutateAsync: vi.fn(), isPending: false }));
vi.mock("@/features/observe/hooks", () => ({
  useRemediationActions: (_filter: unknown, enabled: boolean) => ({ data: enabled ? state.actions : undefined, isLoading: false }),
  useRemediationCatalog: () => ({ data: undefined }),
  useProposeAction: () => ({ mutateAsync: state.propose, isPending: false }),
  useDecideAction: () => idle,
  useRunAction: () => idle,
  useRollbackAction: () => idle,
}));

vi.mock("@/hooks/useMonitoringTimeline", () => ({
  useMutationFailedAttempts: (target: unknown, options: { enabled?: boolean }) => {
    state.attemptCalls.push({ target, enabled: options.enabled });
    return state.attempts;
  },
}));

function row(patch: Partial<MutationRow> = {}): MutationRow {
  return {
    database: "d", table: "t", mutation_id: "mutation_4.txt", command: "UPDATE b = toUInt32(s) WHERE 1", create_time: "2026-12-27 03:20:02",
    parts_to_do: 1, total_parts: 3, is_done: 0, is_killed: 0, latest_failed_part: "2_2_2_0",
    latest_fail_reason: "Code: 6. DB::Exception: Cannot parse string 'x' as UInt32", latest_fail_time: "2026-12-27 03:20:10",
    failed_part_pending: true, fail_recent: true, ...patch,
  };
}

const STUCK = [
  row({ mutation_id: "mutation_6.txt", command: "UPDATE b = b + 10 WHERE 1" }),
  row({ mutation_id: "mutation_5.txt", command: "UPDATE b = b + 1 WHERE 1" }),
  row(),
];

function render(rows: MutationRow[]): void {
  const ui: ReactElement = <MutationsTable rows={rows} groups={groupFailingMutations(rows)} />;
  rtlRender(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);
}

function bodyRows(): HTMLElement[] {
  return screen.getAllByRole("row").slice(1);
}

describe("MutationsTable", () => {
  beforeEach(() => {
    state.granted.clear();
    state.actions = [];
    state.attempts = { data: undefined, isError: false };
    state.attemptCalls = [];
    state.propose.mockReset();
    state.propose.mockResolvedValue({});
  });

  it("keeps every column and shows each state", () => {
    render([
      row({ mutation_id: "mutation_1.txt", is_done: 1, parts_to_do: 0, latest_failed_part: "", latest_fail_reason: "", failed_part_pending: false, fail_recent: false }),
      row({ mutation_id: "mutation_2.txt", is_done: 1, is_killed: 1 }),
      row({ mutation_id: "mutation_3.txt", latest_failed_part: "", latest_fail_reason: "", failed_part_pending: false, fail_recent: false }),
    ]);
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Status", "Database", "Table", "Command", "Progress", "Parts left", "Created", "Last failure"]);
    expect(bodyRows().map((r) => within(r).getAllByRole("cell")[0].textContent)).toEqual(["Done", "Killed", "Active"]);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows a mutation whose failed part went through as Active, with its old reason dimmed", () => {
    render([row({ failed_part_pending: false })]);
    const cells = within(bodyRows()[0]).getAllByRole("cell");
    expect(cells[0].textContent).toBe("Active");
    expect(cells[7].textContent).toContain("Cannot parse string");
    expect(cells[7].className).not.toContain("text-red-300");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says the reason is hidden instead of treating the mutation as healthy", () => {
    render([row({ latest_fail_reason: "" })]);
    const cells = within(bodyRows()[0]).getAllByRole("cell");
    expect(cells[0].textContent).toBe("Failing · reason hidden");
    expect(cells[7].textContent).toBe("Hidden without SELECT on the table");
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("ClickHouse hides the failure reason from a role without SELECT on this table.")).toBeTruthy();
  });

  it("ties the mutations stuck on one part together and opens only the oldest", () => {
    render(STUCK);
    expect(bodyRows().map((r) => within(r).getAllByRole("cell")[0].textContent)).toEqual(["FailingBehind mutation_4", "FailingBehind mutation_4", "FailingOldest of 3"]);
    const toggles = screen.getAllByRole("button");
    expect(toggles).toHaveLength(1);
    expect(toggles[0].getAttribute("aria-expanded")).toBe("false");
    expect(state.attemptCalls).toHaveLength(0);

    fireEvent.click(toggles[0]);
    expect(toggles[0].getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(toggles[0].getAttribute("aria-controls") ?? "")).not.toBeNull();
    expect(bodyRows()).toHaveLength(4);
    expect(screen.getByText(/^All 3 name part/).textContent).toBe("All 3 name part 2_2_2_0 and the same error");
    expect(screen.getByText(/^Oldest unfinished is/).textContent).toBe("Oldest unfinished is mutation_4");
    expect(screen.getByText("Counting failed attempts…")).toBeTruthy();
    expect(screen.getAllByText(/^(system\.mutations|create_time|system\.part_log)$/).map((s) => s.textContent)).toEqual(["system.mutations", "create_time", "system.part_log"]);
    expect(screen.getByText(/ClickHouse writes the first mutation's failure onto the ones queued behind it, so each row's error is not its own\. Start with the oldest\./)).toBeTruthy();
    // The part_log read starts on expand, for that table and part.
    expect(state.attemptCalls[0]).toEqual({ target: { database: "d", table: "t", part: "2_2_2_0" }, enabled: true });

    fireEvent.click(toggles[0]);
    expect(toggles[0].getAttribute("aria-expanded")).toBe("false");
    expect(bodyRows()).toHaveLength(3);
  });

  it("counts failed attempts, and says so when part_log cannot be read", () => {
    state.attempts = { data: 11, isError: false };
    render(STUCK);
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("11 failed attempts on that part in the last hour")).toBeTruthy();
  });

  it("shows the attempt count as unavailable on an error", () => {
    state.attempts = { data: undefined, isError: true };
    render([row()]);
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("Attempt count unavailable")).toBeTruthy();
    // A single failing mutation opens too, without the queue explanation.
    expect(screen.getByText(/^Fails on part/).textContent).toBe("Fails on part 2_2_2_0; no other mutation of this table names it");
    expect(screen.queryByText(/queued behind it/)).toBeNull();
  });

  it("shows the evidence but no kill control without a remediation permission", () => {
    render(STUCK);
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText(/^All 3 name part/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Propose kill" })).toBeNull();
  });

  it("shows no kill control to an approver who may not propose", () => {
    state.granted.add("remediation:approve_high");
    render(STUCK);
    fireEvent.click(screen.getByRole("button"));
    expect(screen.queryByRole("button", { name: "Propose kill" })).toBeNull();
  });

  it("proposes the kill of the oldest mutation through the remediation dialog, with no incident", async () => {
    state.granted.add("remediation:propose");
    render(STUCK);
    fireEvent.click(screen.getByRole("button"));
    fireEvent.click(screen.getByRole("button", { name: "Propose kill" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByLabelText<HTMLInputElement>("Mutation id").value).toBe("mutation_4.txt");
    fireEvent.click(within(dialog).getByRole("button", { name: "Propose fix" }));
    await waitFor(() => expect(state.propose).toHaveBeenCalledTimes(1));
    expect(state.propose.mock.calls[0][0]).toMatchObject({
      connectionId: "c1",
      params: { type: "kill_mutation", database: "d", table: "t", mutationId: "mutation_4.txt" },
      incidentSource: null,
      incidentId: null,
      notebookId: null,
    });
    expect(String(state.propose.mock.calls[0][0].rationale)).toContain("Oldest of 3 unfinished mutations of d.t that fail on part 2_2_2_0.");
  });

  it("shows the open proposal instead of a second Propose kill", () => {
    state.granted.add("remediation:propose");
    const proposed: RemediationAction = {
      id: "a1", connectionId: "c1", type: "kill_mutation", params: { type: "kill_mutation", database: "d", table: "t", mutationId: "mutation_4.txt" }, resumeAt: null,
      approvalClass: 2, status: "proposed", title: "Kill mutation", rationale: null, proposedBy: "u2", proposedSource: "user", incidentSource: null, incidentId: null, notebookId: null,
      previewSql: "KILL MUTATION WHERE database = 'd' AND table = 't' AND mutation_id = 'mutation_4.txt'", rollbackSql: null,
      verification: { description: "The mutation is no longer unfinished", sql: null, comparator: "eq", threshold: 0, withinSeconds: 120 }, windowOnly: false, createdAt: 0, updatedAt: 0,
    };
    state.actions = [proposed, { ...proposed, id: "a2", status: "rejected" }, { ...proposed, id: "a3", params: { ...proposed.params, mutationId: "mutation_9.txt" } }];
    render(STUCK);
    fireEvent.click(screen.getByRole("button", { name: "Why mutation_4 is failing" }));
    expect(screen.queryByRole("button", { name: "Propose kill" })).toBeNull();
    expect(screen.getAllByText("Kill mutation")).toHaveLength(1);
    expect(screen.getByText("High impact")).toBeTruthy();
  });

  it("does not offer a catalog kill for a table name the catalog refuses", () => {
    state.granted.add("remediation:propose");
    render([row({ table: "my-table" })]);
    fireEvent.click(screen.getByRole("button"));
    expect(screen.queryByRole("button", { name: "Propose kill" })).toBeNull();
    expect(screen.getByText(/kill this one with KILL MUTATION yourself/)).toBeTruthy();
  });
});
