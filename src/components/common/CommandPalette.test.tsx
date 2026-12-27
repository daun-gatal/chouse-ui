import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import CommandPalette from "./CommandPalette";

const rbac = vi.hoisted(() => ({ permissions: [] as string[] }));

vi.mock("@/stores", async () => {
  const { RBAC_PERMISSIONS } = await vi.importActual<typeof import("@/stores/rbac")>("@/stores/rbac");
  const selecting = <S,>(state: S) => (selector?: (s: S) => unknown): unknown => (selector ? selector(state) : state);
  return {
    RBAC_PERMISSIONS,
    genTabId: () => "tab-1",
    useAuthStore: selecting({ activeConnectionId: null }),
    useExplorerStore: selecting({ databases: [] }),
    useWorkspaceStore: selecting({ tabs: [], addTab: vi.fn() }),
    useRbacStore: () => ({
      hasPermission: (permission: string) => rbac.permissions.includes(permission),
      hasAnyPermission: (permissions: string[]) => permissions.some((p) => rbac.permissions.includes(p)),
    }),
  };
});
vi.mock("@/hooks", () => ({ useRecentQueries: () => ({ data: [] }) }));
vi.mock("@/api/rbac", () => ({ rbacAuthApi: { logout: vi.fn() }, rbacConnectionsApi: { disconnect: vi.fn() } }));
vi.mock("@/api/client", () => ({ getSessionId: () => null }));

function pages(): string[] {
  render(<MemoryRouter><CommandPalette open onOpenChange={vi.fn()} /></MemoryRouter>);
  return screen.getAllByRole("option").map((option) => option.textContent ?? "");
}

beforeAll(() => {
  // cmdk measures and scrolls its list; jsdom has neither.
  vi.stubGlobal("ResizeObserver", class { observe(): void {} unobserve(): void {} disconnect(): void {} });
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  rbac.permissions = [];
});

describe("CommandPalette destinations", () => {
  it("offers Dashboards and Doctor to those the dock shows them to", () => {
    rbac.permissions = ["dashboards:view", "doctor:view"];
    const found = pages();
    expect(found).toContain("Dashboards");
    expect(found).toContain("Doctor");
  });

  it("hides Dashboards and Doctor without their permissions", () => {
    rbac.permissions = ["fleet:view", "connections:view", "doctor:run", "metrics:view"];
    const found = pages();
    expect(found).not.toContain("Dashboards");
    expect(found).not.toContain("Doctor");
  });

  it("gates each of the two on its own permission", () => {
    rbac.permissions = ["doctor:view"];
    const found = pages();
    expect(found).toContain("Doctor");
    expect(found).not.toContain("Dashboards");
  });

  it("offers Fleet on fleet:view, the permission its route asks for", () => {
    rbac.permissions = ["connections:view"];
    expect(pages().some((label) => label.startsWith("Fleet"))).toBe(false);
  });

  it("offers Fleet with fleet:view", () => {
    rbac.permissions = ["fleet:view"];
    expect(pages().some((label) => label.startsWith("Fleet"))).toBe(true);
  });
});
