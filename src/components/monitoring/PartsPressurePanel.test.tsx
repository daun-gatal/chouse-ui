import type { ReactElement, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";

import type { PartsPressureRow } from "@/api/metrics";
import { useAuthStore, useRbacStore } from "@/stores";
import { server } from "@/test/mocks/server";

import { PartsPressureSummary, PartsPressureTable } from "./PartsPressurePanel";

const GIB = 1073741824;

function row(over: Partial<PartsPressureRow> = {}): PartsPressureRow {
  return {
    database: "default",
    table: "events",
    active_parts: 1300,
    max_parts_in_partition: 1240,
    rows: 1,
    bytes: 1,
    merges_running: 0,
    insert_parts_per_min: 12,
    merge_parts_per_min: 10,
    merges_per_min: 1,
    parts_threshold: 3000,
    parts_to_delay_insert: 1000,
    max_avg_part_size_for_too_many_parts: GIB,
    avg_part_bytes: 4096,
    state: "delaying",
    net_parts_per_min: 3,
    eta_minutes: 586,
    ...over,
  };
}

const CALM = row({ table: "calm", max_parts_in_partition: 5, active_parts: 5, state: "ok", net_parts_per_min: -1, eta_minutes: -1 });
const LARGE = row({ table: "archive", max_parts_in_partition: 5000, avg_part_bytes: 2 * GIB, state: "not_applicable", net_parts_per_min: 0, eta_minutes: -1 });

function wrap(ui: ReactElement): ReactElement {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Providers = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );
  return <Providers>{ui}</Providers>;
}

function signIn(permissions: string[]): void {
  useAuthStore.setState({ activeConnectionId: "conn-1", sessionId: "session-1" });
  useRbacStore.setState({ isAuthenticated: true, permissions, hasPermission: (permission: string) => permissions.includes(permission) });
}

function serveInsertSizes(body: Record<string, unknown>, status = 200): void {
  server.use(
    http.get("/api/metrics/parts-pressure/insert-sizes", () =>
      status === 200 ? HttpResponse.json({ success: true, data: body }) : HttpResponse.json({ success: false, error: { message: "boom" } }, { status }),
    ),
  );
}

function serveWriters(pipelines: Array<Record<string, unknown>>): { calls: () => number } {
  let calls = 0;
  server.use(
    http.get("/api/observe/pipelines", () => {
      calls += 1;
      return HttpResponse.json({ success: true, data: { pipelines } });
    }),
  );
  return { calls: () => calls };
}

const SIZES = { available: true, reason: null, hours: 24, inserts: 10, small: 7, medium: 2, large: 1, median_rows: 40, truncated: false };

const WRITER = {
  id: "writer:clickhouse-go|etl->default.events",
  kind: "writer",
  engine: "clickhouse-go",
  name: "clickhouse-go (etl) → default.events",
  sourceLabel: "clickhouse-go",
  sourceNode: "client:etl|clickhouse-go",
  targetNode: "table:default.events",
  status: "inefficient",
  statusReason: "120 inserts/min averaging 40 rows; batch or enable async_insert",
  statusSince: 0,
  unsupported: null,
  attrs: { insertsPerMinute: 120, medianRows: 40 },
  units24h: 0,
  errors24h: 0,
  sparkline: [],
  lagSeconds: null,
  backlog: null,
  lastSuccessAt: null,
};

describe("PartsPressureTable", () => {
  beforeEach(() => {
    signIn(["metrics:view:advanced", "observe:view"]);
  });

  it("shows both thresholds, the delay marker and a Delaying chip past the delay threshold", () => {
    render(wrap(<PartsPressureTable data={[row(), CALM]} />));

    const delaying = screen.getByRole("button", { name: /default\.events/ }).closest("tr");
    expect(delaying).not.toBeNull();
    const cells = within(delaying as HTMLElement);
    expect(cells.getByText("Delaying")).toBeTruthy();
    expect(cells.getByText("delay 1,000 · reject 3,000")).toBeTruthy();
    expect(cells.getByTestId("delay-marker")).toBeTruthy();

    const calm = within(screen.getByRole("button", { name: /default\.calm/ }).closest("tr") as HTMLElement);
    expect(calm.queryByText("Delaying")).toBeNull();
    expect(calm.queryByText("Rejecting")).toBeNull();
  });

  it("shows a Rejecting chip at the reject threshold", () => {
    render(wrap(<PartsPressureTable data={[row({ max_parts_in_partition: 3100, state: "rejecting" })]} />));
    expect(screen.getByText("Rejecting")).toBeTruthy();
  });

  it("says the limit does not apply when parts are large, with no chip and no marker", () => {
    render(wrap(<PartsPressureTable data={[LARGE]} />));
    expect(screen.getByText("limit does not apply · parts avg 2 GB")).toBeTruthy();
    expect(screen.queryByText("Rejecting")).toBeNull();
    expect(screen.queryByTestId("delay-marker")).toBeNull();
  });

  it("opens a row from the keyboard and shows insert sizes, writers and the limit sentence", async () => {
    serveInsertSizes(SIZES);
    serveWriters([WRITER, { ...WRITER, id: "writer:other", targetNode: "table:default.other", engine: "other-client" }]);
    const user = userEvent.setup();
    render(wrap(<PartsPressureTable data={[row(), CALM]} />));

    const toggle = screen.getByRole("button", { name: "Show why for default.events" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("What the limit means here")).toBeNull();

    toggle.focus();
    await user.keyboard("{Enter}");

    expect(screen.getByRole("button", { name: "Hide why for default.events" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("What the limit means here")).toBeTruthy();
    expect(screen.getByText(/holds 1,000 active parts, inserts into every partition are delayed; at 3,000 they are rejected/)).toBeTruthy();

    expect(await screen.findByText("< 1,000 rows")).toBeTruthy();
    expect(screen.getByText(/10 inserts · median 40 rows/)).toBeTruthy();

    expect(await screen.findByText("clickhouse-go")).toBeTruthy();
    expect(screen.getByText("etl")).toBeTruthy();
    expect(screen.getByText("Inefficient")).toBeTruthy();
    expect(screen.queryByText("other-client")).toBeNull();
    expect(screen.getByRole("link", { name: "Data › Pipelines" }).getAttribute("href")).toBe("/data/pipelines");

    await user.keyboard("{Enter}");
    expect(screen.queryByText("What the limit means here")).toBeNull();
  });

  it("opens a row by clicking it", async () => {
    serveInsertSizes(SIZES);
    serveWriters([]);
    const user = userEvent.setup();
    render(wrap(<PartsPressureTable data={[row()]} />));

    await user.click(screen.getByText("delay 1,000 · reject 3,000"));

    expect(screen.getByText("What the limit means here")).toBeTruthy();
  });

  it("hides the writers block without observe:view and sends no request for it", async () => {
    signIn(["metrics:view:advanced"]);
    serveInsertSizes(SIZES);
    const writers = serveWriters([WRITER]);
    const user = userEvent.setup();
    render(wrap(<PartsPressureTable data={[row()]} />));

    await user.click(screen.getByRole("button", { name: "Show why for default.events" }));

    expect(await screen.findByText("< 1,000 rows")).toBeTruthy();
    expect(screen.queryByText("Who writes it")).toBeNull();
    expect(writers.calls()).toBe(0);
  });

  it("hides the writers block when no writer is recorded for the table", async () => {
    serveInsertSizes(SIZES);
    serveWriters([]);
    const user = userEvent.setup();
    render(wrap(<PartsPressureTable data={[row()]} />));

    await user.click(screen.getByRole("button", { name: "Show why for default.events" }));

    await screen.findByText("< 1,000 rows");
    await waitFor(() => expect(screen.queryByText("Who writes it")).toBeNull());
  });

  it("says why insert sizes are unavailable instead of failing", async () => {
    serveInsertSizes({ ...SIZES, available: false, reason: "part_log_missing", inserts: 0, small: 0, medium: 0, large: 0 });
    serveWriters([]);
    const user = userEvent.setup();
    render(wrap(<PartsPressureTable data={[row()]} />));

    await user.click(screen.getByRole("button", { name: "Show why for default.events" }));

    expect(await screen.findByText("Unavailable: this server keeps no system.part_log.")).toBeTruthy();
    expect(screen.getByText("What the limit means here")).toBeTruthy();
  });

  it("shows an empty state when the table had no inserts, and an error when the request fails", async () => {
    serveInsertSizes({ ...SIZES, inserts: 0, small: 0, medium: 0, large: 0, median_rows: 0 });
    serveWriters([]);
    const user = userEvent.setup();
    const first = render(wrap(<PartsPressureTable data={[row()]} />));
    await user.click(screen.getByRole("button", { name: "Show why for default.events" }));
    expect(await screen.findByText("No inserts into this table in the last 24 h.")).toBeTruthy();
    first.unmount();

    serveInsertSizes({}, 500);
    render(wrap(<PartsPressureTable data={[row()]} />));
    await user.click(screen.getByRole("button", { name: "Show why for default.events" }));
    expect(await screen.findByText(/Couldn't load insert sizes/)).toBeTruthy();
  });
});

describe("PartsPressureSummary", () => {
  it("adds 'delaying now' to Worst fill when that table is delaying", () => {
    render(wrap(<PartsPressureSummary data={[row(), CALM]} windowMinutes={15} />));
    expect(screen.getByText("default.events · delaying now")).toBeTruthy();
  });

  it("leaves the subtitle alone for a calm table and skips a table the limit does not apply to", () => {
    render(wrap(<PartsPressureSummary data={[CALM, LARGE]} windowMinutes={15} />));
    expect(screen.getByText("default.calm")).toBeTruthy();
    expect(screen.queryByText(/now$/)).toBeNull();
  });
});
