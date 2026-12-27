import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/api/client";
import type { Briefing, BriefingItem } from "@/api/chobi";
import FleetAttentionStrip, { attentionRows, itemSource } from "./FleetAttentionStrip";

const mocks = vi.hoisted(() => ({
  fetchFleetBriefing: vi.fn(),
  activeConnectionId: "dev" as string | null,
  setActiveConnection: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("@/api/fleet", () => ({ fetchFleetBriefing: mocks.fetchFleetBriefing }));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: vi.fn() } }));
vi.mock("@/stores", () => ({
  useAuthStore: Object.assign(
    (selector: (state: { activeConnectionId: string | null }) => unknown) => selector({ activeConnectionId: mocks.activeConnectionId }),
    { getState: () => ({ setActiveConnection: mocks.setActiveConnection }) },
  ),
}));

function item(key: string, extra: Partial<BriefingItem> = {}): BriefingItem {
  return { key, kind: "incident", severity: "warn", title: `Title ${key}`, detail: null, at: 1, connectionId: "prod", ref: { type: "incident", source: "data_health", id: key }, ...extra };
}

function briefing(items: Record<string, BriefingItem[]>, unavailable: string[] = []): Briefing {
  const names: Record<string, string> = { prod: "Production", dev: "Dev" };
  return {
    generatedAt: Date.now(),
    general: [item("approvals:a1", { kind: "approval", connectionId: null, ref: { type: "action", id: "a1" } })],
    connections: Object.entries(items).map(([id, list]) => ({ id, name: names[id] ?? id, production: id === "prod", status: list.length > 0 ? "attention" : "ok", items: list })),
    ai: { changedToday: 0, undoable: 0 },
    unavailable,
  };
}

const PARTS = item("fleet:prod:parts:shop.orders", { kind: "fleet", severity: "bad", title: "shop.orders is past its parts limit", detail: "3100 of 3000 parts in its largest partition", at: 5, ref: { type: "monitoring", view: "parts_pressure" } });
const LAG = item("fleet:dev:replication", { kind: "fleet", severity: "warn", title: "Replica lag 45 s", detail: "Worst replica is 45 s behind.", at: 9, connectionId: "dev", ref: { type: "monitoring", view: "cluster" } });
const DOWN = item("connection:dev:error", { kind: "connection", severity: "bad", title: "Cannot reach the cluster", detail: "Connection refused", at: 7, connectionId: "dev", ref: null });
const WATCH = item("watch:w1", { kind: "watch", severity: "info", title: "Watching shop.orders", ref: { type: "promise", id: "w1" } });

function Where(): React.JSX.Element {
  const location = useLocation();
  return <span data-testid="where">{location.pathname + location.search}</span>;
}

function renderStrip(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/fleet"]}>
        <FleetAttentionStrip />
        <Routes><Route path="*" element={<Where />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.fetchFleetBriefing.mockReset();
  mocks.setActiveConnection.mockReset();
  mocks.toastSuccess.mockReset();
  mocks.activeConnectionId = "dev";
});

describe("attentionRows", () => {
  it("lists problems before warnings, newest first, and leaves notes and approvals out", () => {
    const rows = attentionRows(briefing({ prod: [WATCH, PARTS, item("i1", { at: 3 })], dev: [LAG, DOWN] }));
    expect(rows.map((r) => [r.connectionName, r.item.key])).toEqual([
      ["Dev", "connection:dev:error"],
      ["Production", "fleet:prod:parts:shop.orders"],
      ["Dev", "fleet:dev:replication"],
      ["Production", "i1"],
    ]);
  });

  it("names where each item comes from", () => {
    expect([PARTS, LAG, DOWN, item("i"), item("j", { kind: "schedule", ref: { type: "job", id: "j" } })].map(itemSource)).toEqual(["Parts pressure", "Replication", "Fleet", "Incident", "Scheduled query"]);
  });
});

describe("FleetAttentionStrip", () => {
  it("shows a skeleton row while loading", () => {
    mocks.fetchFleetBriefing.mockReturnValue(new Promise(() => undefined));
    renderStrip();
    expect(screen.getByRole("status", { name: "Loading what needs attention" })).not.toBeNull();
  });

  it("lists items worst first with the connection, source and detail", async () => {
    mocks.fetchFleetBriefing.mockResolvedValue(briefing({ prod: [PARTS], dev: [LAG, DOWN] }, ["scheduled queries (needs scheduled_queries:view)"]));
    renderStrip();

    const section = await screen.findByRole("region", { name: "Needs attention" });
    expect(section.textContent).toContain("Needs attention · 3");
    const rows = screen.getAllByRole("listitem").map((li) => li.textContent ?? "");
    expect(rows[0]).toContain("Problem");
    expect(rows[0]).toContain("Dev — Cannot reach the cluster");
    expect(rows[0]).toContain("Fleet · Connection refused");
    expect(rows[1]).toContain("Production — shop.orders is past its parts limit");
    expect(rows[1]).toContain("Parts pressure · 3100 of 3000 parts in its largest partition");
    expect(rows[2]).toContain("Warning");
    expect(rows[2]).toContain("Replication · Worst replica is 45 s behind.");
    expect(screen.getByText("Not included: scheduled queries (needs scheduled_queries:view).")).not.toBeNull();
    // An unreachable node is owned by this page: nothing to open.
    expect(screen.queryByRole("button", { name: /Open Cannot reach the cluster/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "View all" })).toBeNull();
  });

  it("switches connection, says so, and opens the page that owns the item", async () => {
    mocks.fetchFleetBriefing.mockResolvedValue(briefing({ prod: [PARTS], dev: [LAG] }));
    renderStrip();

    fireEvent.click(await screen.findByRole("button", { name: "Open shop.orders is past its parts limit on Production" }));
    expect(mocks.setActiveConnection).toHaveBeenCalledWith("prod", "Production");
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Switched to connection: Production");
    expect(screen.getByTestId("where").textContent).toBe("/monitoring/metrics?guide=parts");
  });

  it("does not switch when the item is on the active connection", async () => {
    mocks.fetchFleetBriefing.mockResolvedValue(briefing({ dev: [LAG] }));
    renderStrip();

    fireEvent.click(await screen.findByRole("button", { name: "Open Replica lag 45 s on Dev" }));
    expect(mocks.setActiveConnection).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(screen.getByTestId("where").textContent).toBe("/monitoring/cluster");
  });

  it("shows five items until View all expands the list in place", async () => {
    mocks.fetchFleetBriefing.mockResolvedValue(briefing({ prod: Array.from({ length: 7 }, (_, i) => item(`i${i}`, { at: 100 - i })) }));
    renderStrip();

    const toggle = await screen.findByRole("button", { name: "View all" });
    expect(screen.getByRole("region", { name: "Needs attention" }).textContent).toContain("Needs attention · 7");
    expect(screen.getAllByRole("listitem")).toHaveLength(5);
    fireEvent.click(toggle);
    expect(screen.getAllByRole("listitem")).toHaveLength(7);
    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(5);
  });

  it("shows one all-clear line when nothing needs attention, with what was left out", async () => {
    mocks.fetchFleetBriefing.mockResolvedValue(briefing({ prod: [WATCH], dev: [] }, ["replication (needs cluster:view)"]));
    renderStrip();

    const clear = await screen.findByTestId("fleet-attention-clear");
    expect(clear.textContent).toContain("All clear — nothing needs attention.");
    expect(clear.textContent).toContain("Not included: replication (needs cluster:view).");
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
  });

  it("shows an inline error with a retry that loads the strip", async () => {
    mocks.fetchFleetBriefing.mockRejectedValueOnce(new ApiError("boom", 500));
    mocks.fetchFleetBriefing.mockResolvedValue(briefing({ dev: [LAG] }));
    renderStrip();

    expect((await screen.findByRole("alert")).textContent).toContain("Could not load.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("region", { name: "Needs attention" })).not.toBeNull();
    expect(mocks.fetchFleetBriefing).toHaveBeenCalledTimes(2);
  });

  it("renders nothing at all when the viewer may not read the briefing", async () => {
    mocks.fetchFleetBriefing.mockRejectedValue(new ApiError("Permission 'fleet:view' required", 403, "FORBIDDEN"));
    renderStrip();

    await waitFor(() => expect(mocks.fetchFleetBriefing).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/Needs attention/)).toBeNull();
    expect(screen.queryByText(/All clear/)).toBeNull();
  });
});
