import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DefaultRedirect } from "./DefaultRedirect";

const rbac = vi.hoisted(() => ({ permissions: [] as string[], isAuthenticated: true, isInitialized: true, isLoading: false }));

vi.mock("@/stores", () => ({
  RBAC_PERMISSIONS: {
    FLEET_VIEW: "fleet:view",
    CONNECTIONS_VIEW: "connections:view",
    DB_VIEW: "database:view",
    TABLE_VIEW: "table:view",
    METRICS_VIEW: "metrics:view",
    METRICS_VIEW_ADVANCED: "metrics:view:advanced",
    QUERY_HISTORY_VIEW: "query_history:view",
    QUERY_HISTORY_VIEW_ALL: "query_history:view:all",
    SETTINGS_VIEW: "settings:view",
  },
  useRbacStore: () => ({
    isAuthenticated: rbac.isAuthenticated,
    isInitialized: rbac.isInitialized,
    isLoading: rbac.isLoading,
    isAdmin: () => false,
    hasPermission: (permission: string) => rbac.permissions.includes(permission),
    hasAnyPermission: (permissions: string[]) => permissions.some((p) => rbac.permissions.includes(p)),
  }),
}));

function Where(): React.JSX.Element {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

function landing(): string | null {
  render(
    <MemoryRouter initialEntries={["/"]}>
      <Routes>
        <Route path="/" element={<DefaultRedirect />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
  return screen.queryByTestId("where")?.textContent ?? null;
}

beforeEach(() => {
  rbac.permissions = [];
  rbac.isAuthenticated = true;
  rbac.isInitialized = true;
  rbac.isLoading = false;
});

describe("DefaultRedirect", () => {
  it("lands on Fleet with the permission the /fleet route asks for", () => {
    rbac.permissions = ["fleet:view"];
    expect(landing()).toBe("/fleet");
  });

  it("lands on Home, not Fleet, with connections:view only", () => {
    rbac.permissions = ["connections:view"];
    expect(landing()).toBe("/overview");
  });

  it("lands on Home with no page permission at all", () => {
    expect(landing()).toBe("/overview");
  });

  it("sends a signed-out visitor to the login page", () => {
    rbac.isAuthenticated = false;
    expect(landing()).toBe("/login");
  });

  it("waits while permissions are still loading", () => {
    rbac.isInitialized = false;
    rbac.permissions = ["fleet:view"];
    expect(landing()).toBeNull();
  });
});
