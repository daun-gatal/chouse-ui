/**
 * The "Needs attention" strip as the Fleet page mounts it: the real strip, its
 * real request to `/api/fleet/briefing`, and the cards below it stubbed out.
 * `Fleet.test.tsx` covers where the strip sits; `FleetAttentionStrip.test.tsx`
 * covers the strip on its own.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Briefing, BriefingItem } from "@/api/chobi";
import { useAuthStore } from "@/stores";
import { server } from "@/test/mocks/server";

import FleetPage from "./Fleet";

vi.mock("@/features/observe/hooks", () => ({
  useFleetUpgrades: () => ({ data: undefined }),
}));

vi.mock("@/hooks/useFleetMetrics", () => ({
  FLEET_STATUS_RANK: { loading: 0, down: 1, degraded: 2, healthy: 3 },
  computeFleetStatus: () => "loading",
  fetchFleetSummary: async () => null,
  fleetSummaryQueryKey: (connectionId: string) => ["fleet-test", connectionId],
  isSnapshotFresh: () => false,
  nodeSeries: () => [],
  nodeStatusFromSnapshot: () => "loading",
  summaryFromSnapshot: () => undefined,
  useFleetConnections: () => ({
    data: [{ id: "prod", name: "Production", host: "ch-1a.local", port: 8123, isActive: true }],
    error: null,
    isError: false,
    isLoading: false,
  }),
  useFleetHistory: () => ({ byNode: new Map() }),
  useFleetSnapshots: () => ({ data: undefined }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/common/InfoDialog", () => ({ default: () => null }));
vi.mock("@/features/fleet/components/FleetCard", () => ({ default: () => <div data-testid="fleet-card" /> }));
vi.mock("@/features/fleet/components/FleetRow", () => ({ default: () => null, FleetListHeader: () => null }));
vi.mock("@/features/fleet/components/FleetTrendPanel", () => ({ default: () => null }));
vi.mock("@/features/fleet/components/FleetExceptionsFeed", () => ({ default: () => null }));
vi.mock("@/features/fleet/components/FleetInventoryStrip", () => ({ default: () => null }));

const PARTS: BriefingItem = {
  key: "fleet:prod:parts:shop.orders",
  kind: "fleet",
  severity: "bad",
  title: "shop.orders is past its parts limit",
  detail: "3100 of 3000 parts in its largest partition",
  at: 5,
  connectionId: "prod",
  ref: { type: "monitoring", view: "parts_pressure" },
};

function briefing(items: BriefingItem[]): Briefing {
  return {
    generatedAt: 0,
    general: [],
    connections: [{ id: "prod", name: "Production", production: true, status: items.length > 0 ? "attention" : "ok", items }],
    ai: { changedToday: 0, undoable: 0 },
    unavailable: [],
  };
}

function Where(): React.JSX.Element {
  const location = useLocation();
  return <span data-testid="where">{location.pathname + location.search}</span>;
}

function renderFleet(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/fleet"]}>
        <Routes>
          <Route path="/fleet" element={<FleetPage />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Fleet page with its needs-attention strip", () => {
  beforeEach(() => {
    useAuthStore.setState({ activeConnectionId: "prod", activeConnectionName: "Production" });
  });

  afterEach(() => cleanup());

  it("lists what the briefing reports above the cards and opens Parts pressure from it", async () => {
    server.use(http.get("/api/fleet/briefing", () => HttpResponse.json({ success: true, data: briefing([PARTS]) })));
    renderFleet();

    const strip = await screen.findByRole("region", { name: "Needs attention" });
    expect(strip.textContent).toContain("Production — shop.orders is past its parts limit");
    expect(strip.textContent).toContain("Parts pressure · 3100 of 3000 parts in its largest partition");
    const card = screen.getByTestId("fleet-card");
    expect(strip.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open shop.orders is past its parts limit on Production" }));
    expect((await screen.findByTestId("where")).textContent).toBe("/monitoring/metrics?guide=parts");
  });

  it("says all clear when the briefing has nothing", async () => {
    renderFleet();

    expect((await screen.findByTestId("fleet-attention-clear")).textContent).toContain("nothing needs attention");
    expect(screen.getByTestId("fleet-card")).toBeTruthy();
  });

  it("leaves the page without a strip for a viewer who may not read the briefing", async () => {
    let calls = 0;
    server.use(
      http.get("/api/fleet/briefing", () => {
        calls += 1;
        return HttpResponse.json({ success: false, error: { message: "Permission 'fleet:view' required" } }, { status: 403 });
      }),
    );
    renderFleet();

    await waitFor(() => expect(calls).toBe(1));
    await waitFor(() => expect(screen.queryByRole("status", { name: "Loading what needs attention" })).toBeNull());
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("fleet-card")).toBeTruthy();
  });
});
