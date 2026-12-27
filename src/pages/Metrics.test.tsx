import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { MemoryRouter, useSearchParams } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RBAC_PERMISSIONS, useAuthStore, useRbacStore } from "@/stores";
import { server } from "@/test/mocks/server";

import Metrics from "./Metrics";

const idle = vi.hoisted(() => ({
  data: undefined,
  isLoading: false,
  isFetching: false,
  error: null,
  dataUpdatedAt: 0,
  refetch: async (): Promise<void> => undefined,
}));

vi.mock("@/hooks", () => ({
  useMetrics: () => idle,
  useProductionMetrics: () => idle,
  usePartsPressure: () => ({ ...idle, data: [] }),
}));
vi.mock("@/hooks/useCanReadStatementLogs", () => ({ useCanReadStatementLogs: () => true }));
vi.mock("@/features/metrics/components/UPlotMetricItemComponent", () => ({ default: () => null }));
vi.mock("@/components/monitoring/ServerMemoryBreakdown", () => ({ ServerMemoryBreakdown: () => null }));
vi.mock("@/components/monitoring/TopResourceQueriesPanel", () => ({ TopResourceQueriesPanel: () => null }));
vi.mock("@/components/monitoring/ConnectionBreakdownPanel", () => ({ default: () => null }));

/** The Monitoring page's part in this: it hands the `guide` parameter down. */
function Host(): ReactElement {
  const [params] = useSearchParams();
  return <Metrics embedded onboardingView={params.get("guide") ?? undefined} />;
}

function renderAt(path: string): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Host />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function serveNode(data: { host: string; nodes: number; cluster: string | null }): { calls: () => number } {
  let calls = 0;
  server.use(
    http.get("/api/metrics/node", () => {
      calls += 1;
      return HttpResponse.json({ success: true, data });
    }),
  );
  return { calls: () => calls };
}

const selectedTab = (): string | null => screen.getByRole("tab", { selected: true }).textContent;

describe("Metrics sub-tabs", () => {
  beforeEach(() => {
    useAuthStore.setState({ activeConnectionId: "conn-1", sessionId: "session-1" });
    useRbacStore.setState({
      isAuthenticated: true,
      permissions: [RBAC_PERMISSIONS.METRICS_VIEW, RBAC_PERMISSIONS.METRICS_VIEW_ADVANCED],
    });
  });

  afterEach(() => cleanup());

  it("opens on Overview without a guide parameter", () => {
    renderAt("/monitoring/metrics");
    expect(selectedTab()).toBe("Overview");
  });

  it("opens the sub-tab the guide parameter names, and still lets the user switch", async () => {
    const user = userEvent.setup();
    renderAt("/monitoring/metrics?guide=parts");

    expect(selectedTab()).toBe("Parts pressure");
    expect(screen.getByRole("heading", { name: "Parts pressure" })).toBeTruthy();

    // The parameter is still in the URL (a running tour keeps it there).
    await user.click(screen.getByRole("tab", { name: "Merges" }));
    expect(selectedTab()).toBe("Merges");
    expect(screen.queryByRole("heading", { name: "Parts pressure" })).toBeNull();

    await user.click(screen.getByRole("tab", { name: "Overview" }));
    expect(selectedTab()).toBe("Overview");
  });

  it("ignores a guide parameter the viewer may not open", () => {
    useRbacStore.setState({ permissions: [RBAC_PERMISSIONS.METRICS_VIEW] });
    renderAt("/monitoring/metrics?guide=parts");
    expect(selectedTab()).toBe("Overview");
  });
});

describe("Metrics node label", () => {
  beforeEach(() => {
    useAuthStore.setState({ activeConnectionId: "conn-1", sessionId: "session-1" });
    useRbacStore.setState({ isAuthenticated: true, permissions: [RBAC_PERMISSIONS.METRICS_VIEW] });
  });

  afterEach(() => cleanup());

  it("names the node the page reads on a cluster", async () => {
    serveNode({ host: "ch-1a", nodes: 6, cluster: "prod" });
    renderAt("/monitoring/metrics");

    const host = await screen.findByText("ch-1a");
    expect(host.parentElement?.textContent).toBe("Reads ch-1a · 1 of 6 nodes");
  });

  it("shows no label for a single node", async () => {
    const served = serveNode({ host: "solo", nodes: 1, cluster: null });
    renderAt("/monitoring/metrics");

    await waitFor(() => expect(served.calls()).toBe(1));
    expect(screen.queryByText(/of \d+ nodes/)).toBeNull();
  });
});
