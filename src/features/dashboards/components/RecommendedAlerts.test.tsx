import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DashboardDetail, PanelAlertWithStatus, RecommendedAlert } from "@/api/dashboards";

import { dismiss } from "../alertPresets";
import { RecommendedAlertsBanner } from "./RecommendedAlerts";

const api = vi.hoisted(() => ({ createAlert: vi.fn() }));
vi.mock("@/api/dashboards", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/api/dashboards")>()), ...api }));
const alerting = vi.hoisted(() => ({ listChannels: vi.fn() }));
vi.mock("@/api/alerting", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/api/alerting")>()), ...alerting }));
const perms = vi.hoisted(() => ({ granted: new Set<string>(["alerting:view", "alerting:edit"]) }));
vi.mock("@/stores", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores")>();
  const state = { user: { id: "u1" }, hasPermission: (p: string) => perms.granted.has(p) };
  return { ...actual, useRbacStore: (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state) };
});

const stat = (y: string, unit: "s" | "count"): unknown => ({ version: 2, type: "stat", x: null, y: [y], series: null, unit, decimals: 0, thresholds: [], colorScheme: "violet", reduce: "last", links: [], baseline: null });
const DELAY: RecommendedAlert = {
  panelId: "p1", panelTitle: "Max replica delay", templateId: "replication", name: "Max replica delay alert", severity: "critical",
  config: { kind: "threshold", column: "delay", reduce: "last", op: ">=", value: 300, forEvaluations: 3, everyMinutes: 1, range: "15m" },
};
const READ_ONLY: RecommendedAlert = {
  panelId: "p2", panelTitle: "Read-only replicas", templateId: "replication", name: "Read-only replicas alert", severity: "critical",
  config: { kind: "threshold", column: "replicas", reduce: "last", op: ">=", value: 1, forEvaluations: 3, everyMinutes: 1, range: "15m" },
};

function detail(overrides: Record<string, unknown> = {}): DashboardDetail {
  const meta = { dashboardId: "d1", position: 0, layout: { x: 0, y: 0, w: 6, h: 3 }, createdAt: 0, updatedAt: 0, kind: "chart", sql: "SELECT 1", fleet: false };
  return {
    dashboard: { id: "d1", title: "Replication", description: "", ownerId: "u1", timeRange: "6h", refreshSeconds: 60, connectionScope: { kind: "any" }, variables: [], annotations: [], version: 1, createdAt: 0, updatedAt: 0 },
    panels: [{ ...meta, id: "p1", title: "Max replica delay", viz: stat("delay", "s") }, { ...meta, id: "p2", title: "Read-only replicas", viz: stat("replicas", "count") }],
    shares: [], pinned: false, lint: {}, alertCounts: {}, scope: { kind: "any" },
    access: { owner: true, view: true, edit: true, delete: true, share: true },
    recommendedAlerts: [DELAY, READ_ONLY],
    ...overrides,
  } as unknown as DashboardDetail;
}

interface Options {
  detail?: DashboardDetail;
  alerts?: Array<{ panelId: string }>;
  connectionId?: string | null;
  channels?: unknown[];
}

function setup(options: Options = {}): void {
  alerting.listChannels.mockResolvedValue(options.channels ?? [{ id: "ch1", name: "ops-slack", type: "slack", enabled: true }]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <RecommendedAlertsBanner
          detail={options.detail ?? detail()}
          alerts={options.alerts as PanelAlertWithStatus[] | undefined}
          view={{ range: { kind: "relative", value: "6h" }, values: {}, compare: null, hiddenAnnotations: [] } as never}
          connectionId={options.connectionId === undefined ? "c1" : options.connectionId}
        />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

const banner = (): HTMLElement | null => screen.queryByTestId("recommended-alerts");

async function openDialog(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "Set up alerts" }));
  await screen.findByRole("dialog");
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
  perms.granted = new Set(["alerting:view", "alerting:edit"]);
});

describe("RecommendedAlertsBanner", () => {
  it("says how many alerts are recommended and that none is set up", () => {
    setup();
    expect(banner()?.textContent).toContain("This dashboard has 2 recommended alerts. None is set up.");
  });

  it("is absent on a dashboard with no recommended alerts, or from a server that sends none", () => {
    setup({ detail: detail({ recommendedAlerts: [] }) });
    expect(banner()).toBeNull();
    cleanup();
    setup({ detail: detail({ recommendedAlerts: undefined }) });
    expect(banner()).toBeNull();
  });

  it("is absent once every recommended panel has an alert, and counts the ones that do", () => {
    setup({ alerts: [{ panelId: "p1" }, { panelId: "p2" }] });
    expect(banner()).toBeNull();
    cleanup();
    setup({ alerts: [{ panelId: "p1" }] });
    expect(banner()?.textContent).toContain("1 is set up.");
    cleanup();
    // Without the alert list (no alerting:view), the counts that came with the dashboard decide.
    setup({ detail: detail({ alertCounts: { p1: 1, p2: 1 } }) });
    expect(banner()).toBeNull();
  });

  it("is absent without alerting:edit, and without edit access to the dashboard", () => {
    perms.granted = new Set(["alerting:view"]);
    setup();
    expect(banner()).toBeNull();
    cleanup();
    perms.granted = new Set(["alerting:view", "alerting:edit"]);
    setup({ detail: detail({ access: { owner: false, view: true, edit: false, delete: false, share: false } }) });
    expect(banner()).toBeNull();
  });

  it("stays away once dismissed, for that user and dashboard only", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss recommended alerts" }));
    expect(banner()).toBeNull();
    cleanup();
    setup();
    expect(banner()).toBeNull();
    cleanup();
    const other = detail();
    setup({ detail: { ...other, dashboard: { ...other.dashboard, id: "d2" } } });
    expect(banner()).not.toBeNull();
  });

  it("is absent when it was dismissed earlier", () => {
    dismiss("u1", "d1");
    setup();
    expect(banner()).toBeNull();
  });
});

describe("RecommendedAlertsDialog", () => {
  it("lists each alert in words, all chosen, and needs a channel before it creates", async () => {
    setup();
    await openDialog();
    const rows = screen.getAllByTestId("preset-row");
    expect(rows.map((r) => r.textContent)).toEqual([
      "Max replica delayCritical when ≥ 5 min for 3 checks in a row, checked every minute",
      "Read-only replicasCritical when ≥ 1 for 3 checks in a row, checked every minute",
    ]);
    const create = screen.getByRole("button", { name: "Create 2 alerts" });
    expect(create).toHaveProperty("disabled", true);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Notify ops-slack" }));
    expect(create).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("checkbox", { name: "Notify ops-slack" }));
    expect(create).toHaveProperty("disabled", true);
    expect(api.createAlert).not.toHaveBeenCalled();
  });

  it("counts the chosen alerts and creates only those", async () => {
    api.createAlert.mockResolvedValue({});
    setup();
    await openDialog();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Notify ops-slack" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Create the alert on Read-only replicas" }));
    fireEvent.click(screen.getByRole("button", { name: "Create 1 alert" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.createAlert).toHaveBeenCalledTimes(1);
    expect(api.createAlert).toHaveBeenCalledWith("d1", "p1", {
      name: "Max replica delay alert", severity: "critical", connectionId: "c1", channelIds: ["ch1"], enabled: true,
      config: { ...DELAY.config, values: {} },
    });
  });

  it("cannot create with nothing chosen", async () => {
    setup();
    await openDialog();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Notify ops-slack" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Create the alert on Max replica delay" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Create the alert on Read-only replicas" }));
    expect(screen.getByRole("button", { name: "Create 0 alerts" })).toHaveProperty("disabled", true);
  });

  it("says there is no channel, links to where one is made, and cannot create", async () => {
    setup({ channels: [] });
    await openDialog();
    const link = await screen.findByRole("link", { name: "Add a channel in Admin › Alerting" });
    expect(link.getAttribute("href")).toBe("/admin/alerting?view=channels");
    expect(screen.getByText(/There is no notification channel yet/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create 2 alerts" })).toHaveProperty("disabled", true);
  });

  it("says when the channels could not be read", async () => {
    alerting.listChannels.mockRejectedValue(new Error("Permission 'alerting:view' required for this action"));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<MemoryRouter><QueryClientProvider client={client}><RecommendedAlertsBanner detail={detail()} alerts={undefined} view={{ range: { kind: "relative", value: "6h" }, values: {} } as never} connectionId="c1" /></QueryClientProvider></MemoryRouter>);
    await openDialog();
    expect((await screen.findByRole("alert")).textContent).toContain("alerting:view");
    expect(screen.getByRole("button", { name: "Create 2 alerts" })).toHaveProperty("disabled", true);
  });

  it("needs a connection", async () => {
    setup({ connectionId: null });
    await openDialog();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Notify ops-slack" }));
    expect(screen.getByText(/Choose a connection first/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create 2 alerts" })).toHaveProperty("disabled", true);
  });

  it("reports the alert that failed, keeps the one created, and retries only the rest", async () => {
    api.createAlert.mockImplementation((_d: string, panelId: string) => (panelId === "p2" ? Promise.reject(new Error("Unknown notification channel: ch1")) : Promise.resolve({})));
    setup();
    await openDialog();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Notify ops-slack" }));
    fireEvent.click(screen.getByRole("button", { name: "Create 2 alerts" }));
    expect((await screen.findByTestId("preset-result")).textContent).toContain("1 created, 1 not created");
    const [first, second] = screen.getAllByTestId("preset-row");
    expect(first.textContent).toContain("Created");
    expect(second.textContent).toContain("Not created: Unknown notification channel: ch1");
    expect(screen.getByRole("dialog")).toBeTruthy();
    api.createAlert.mockResolvedValue({});
    fireEvent.click(screen.getByRole("button", { name: "Create 1 alert" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.createAlert.mock.calls.map((call) => call[1])).toEqual(["p1", "p2", "p2"]);
  });
});
