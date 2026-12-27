import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Capacity } from "@/api/observe";
import { RBAC_PERMISSIONS, useAuthStore, useRbacStore } from "@/stores";

import { CapacityView, consumerUsage, costFormula } from "./CapacityView";

const state = vi.hoisted(() => ({ capacity: undefined as unknown, isError: false }));

vi.mock("./hooks", () => ({
  observeKeys: { capacity: (connectionId: string | null) => ["observe", "capacity", connectionId] },
  useCapacity: () => ({ data: state.isError ? undefined : state.capacity, isLoading: false, isError: state.isError, error: state.isError ? new Error("boom") : null }),
  useSetCostRates: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useStartCodecTrial: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useChartColors", () => ({ useChartColors: () => ({ grid: "#000", tick: "#000", tooltipBg: "#000", tooltipBorder: "#000", tooltipLabel: "#000" }) }));
vi.mock("@/features/dashboards/components/OpenAsDashboardButton", () => ({ OpenAsDashboardButton: () => null }));

const GIB = 1024 ** 3;

function capacity(cost: Capacity["cost"]): Capacity {
  return { forecasts: [], history: [], growth: [], cold: [], trials: [], cost };
}

function renderView(): void {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CapacityView />
    </QueryClientProvider>,
  );
}

describe("costFormula", () => {
  it("names both parts of the cost with their rates", () => {
    expect(costFormula({ currency: "USD", perTibRead: 5, perCpuHour: 0.04 })).toBe("TiB read × 5 + CPU-hours × 0.04 · USD");
  });
});

describe("consumerUsage", () => {
  it("adds CPU hours when the server reports them", () => {
    expect(consumerUsage({ readBytes: 2 * GIB, cpuHours: 12.34 })).toBe("2.0 GiB read · 12.3 CPU-h");
    expect(consumerUsage({ readBytes: 2 * GIB, cpuHours: 0 })).toBe("2.0 GiB read · 0.0 CPU-h");
    expect(consumerUsage({ readBytes: 2 * GIB, cpuHours: 0.01 })).toBe("2.0 GiB read · <0.1 CPU-h");
  });

  it("shows the read part alone when CPU hours are absent", () => {
    expect(consumerUsage({ readBytes: 2 * GIB })).toBe("2.0 GiB read");
    expect(consumerUsage({ readBytes: 2 * GIB, cpuHours: Number.NaN })).toBe("2.0 GiB read");
  });
});

describe("CapacityView cost panel", () => {
  beforeEach(() => {
    state.isError = false;
    useAuthStore.setState({ activeConnectionId: "conn-1" });
    useRbacStore.setState({ permissions: [RBAC_PERMISSIONS.COST_VIEW, RBAC_PERMISSIONS.SETTINGS_UPDATE] });
  });

  afterEach(() => cleanup());

  it("explains the cost and shows each consumer's reads, CPU hours and cost", () => {
    state.capacity = capacity({
      currency: "USD", perTibRead: 5, perCpuHour: 0.04,
      byConsumer: [{ kind: "user", id: "u1", label: "etl", readBytes: 2 * GIB, cpuHours: 100, cost: 4.01 }],
    });
    renderView();

    expect(screen.getByText("TiB read × 5 + CPU-hours × 0.04 · USD")).toBeTruthy();
    expect(screen.getByText("2.0 GiB read · 100.0 CPU-h · 4.01 USD")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cost rates" }));
    expect(screen.getByText("Costs are estimates: TiB read × your rate plus CPU-hours × your rate.")).toBeTruthy();
    expect(screen.getByLabelText("Per CPU-hour")).toHaveProperty("value", "0.04");
  });

  it("still lists a consumer when the server sends no CPU hours", () => {
    state.capacity = capacity({
      currency: "USD", perTibRead: 5, perCpuHour: 0,
      byConsumer: [{ kind: "user", id: "u1", readBytes: 2 * GIB, cost: 0.01 }],
    });
    renderView();

    expect(screen.getByText("2.0 GiB read · 0.01 USD")).toBeTruthy();
  });

  it("has an empty state, and no panel or rates button without the permissions", () => {
    state.capacity = capacity({ currency: "USD", perTibRead: 5, perCpuHour: 0.04, byConsumer: [] });
    useRbacStore.setState({ permissions: [RBAC_PERMISSIONS.COST_VIEW] });
    renderView();
    expect(screen.getByText("No usage attributed yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cost rates" })).toBeNull();

    cleanup();
    // The server leaves cost out for a viewer without cost:view.
    state.capacity = capacity(null);
    renderView();
    expect(screen.queryByText(/Cost by consumer/)).toBeNull();
  });

  it("shows the error state when capacity cannot be loaded", () => {
    state.isError = true;
    renderView();
    expect(screen.getByText("Capacity could not be loaded.")).toBeTruthy();
  });
});
