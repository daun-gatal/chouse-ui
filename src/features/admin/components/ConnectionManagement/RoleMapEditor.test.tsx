import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/api/client";
import type { ConnectionClickHouseRoles, RoleMapEntry, RoleMapInput } from "@/api/connectionIdentity";
import type { RbacRole } from "@/api/rbac";
import { RoleMapEditor } from "./RoleMapEditor";

const listRoles = vi.fn<() => Promise<RbacRole[]>>();
const getRoleMap = vi.fn<(connectionId: string) => Promise<RoleMapEntry[]>>();
const setRoleMap = vi.fn<(connectionId: string, entries: RoleMapInput[]) => Promise<RoleMapEntry[]>>();
const getClickHouseRoles = vi.fn<(connectionId: string) => Promise<ConnectionClickHouseRoles>>();
const toastSuccess = vi.fn();
const toastError = vi.fn();

vi.mock("sonner", () => ({
  toast: { success: (...args: unknown[]) => toastSuccess(...args), error: (...args: unknown[]) => toastError(...args) },
}));
vi.mock("@/lib/log", () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock("@/api/rbac", () => ({ rbacRolesApi: { list: () => listRoles() } }));
vi.mock("@/api/connectionIdentity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/connectionIdentity")>()),
  getConnectionRoleMap: (connectionId: string) => getRoleMap(connectionId),
  setConnectionRoleMap: (connectionId: string, entries: RoleMapInput[]) => setRoleMap(connectionId, entries),
  getConnectionClickHouseRoles: (connectionId: string) => getClickHouseRoles(connectionId),
}));

function role(id: string, name: string, displayName: string): RbacRole {
  return { id, name, displayName, description: null, isSystem: false, isDefault: false, priority: 0, permissions: [], dataAccessPolicyIds: [] };
}

const ROLES = [role("r-admin", "super_admin", "Super Admin"), role("r-analyst", "analyst", "Analyst"), role("r-viewer", "viewer", "Viewer")];
const MAP: RoleMapEntry[] = [{ roleId: "r-analyst", roleName: "analyst", clickhouseRole: "ch_analyst" }];
const CH_ROLES: ConnectionClickHouseRoles = {
  roles: [
    { name: "ch_analyst", grantedToLogin: true, usable: true, isSystemRole: false },
    { name: "ch_viewer", grantedToLogin: true, usable: true, isSystemRole: false },
    { name: "ch_ungranted", grantedToLogin: false, usable: true, isSystemRole: false },
    { name: "bad-role", grantedToLogin: false, usable: false, isSystemRole: false },
    { name: "chouse_system", grantedToLogin: true, usable: true, isSystemRole: true },
  ],
  truncated: false,
};

function trigger(roleLabel: string): HTMLButtonElement {
  const element = screen.getByRole("button", { name: `ClickHouse role for ${roleLabel}` });
  if (!(element instanceof HTMLButtonElement)) throw new Error("not a button");
  return element;
}

async function pickRole(user: ReturnType<typeof userEvent.setup>, roleLabel: string, clickhouseRole: string): Promise<void> {
  await user.click(trigger(roleLabel));
  const listbox = screen.getByRole("listbox", { name: `ClickHouse roles for ${roleLabel}` });
  await user.click(within(listbox).getByText(clickhouseRole));
}

beforeEach(() => {
  listRoles.mockResolvedValue(ROLES);
  getRoleMap.mockResolvedValue(MAP);
  getClickHouseRoles.mockResolvedValue(CH_ROLES);
  setRoleMap.mockImplementation(async (_id, entries) => entries.map((entry) => ({ ...entry, roleName: entry.roleId })));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("RoleMapEditor", () => {
  it("shows one row per CHouse role with its mapped ClickHouse role, Not mapped when empty", async () => {
    render(<RoleMapEditor connectionId="conn-1" />);

    expect(await screen.findByText("Analyst")).toBeTruthy();
    expect(getRoleMap).toHaveBeenCalledWith("conn-1");
    expect(getClickHouseRoles).toHaveBeenCalledWith("conn-1");
    expect(trigger("Analyst").textContent).toContain("ch_analyst");
    expect(trigger("Super Admin").textContent).toContain("Not mapped");
    expect(trigger("Viewer").textContent).toContain("Not mapped");
    expect(screen.getByText("2 roles are not mapped; their accounts are refused on this connection.")).toBeTruthy();
  });

  it("says what an unmapped role means and who can assign a mapped one", async () => {
    render(<RoleMapEditor connectionId="conn-1" />);
    await screen.findByText("Analyst");

    expect(screen.getByText(/An account whose role is not mapped is refused on this connection\./)).toBeTruthy();
    expect(screen.getByText(/Once a role is mapped, only a super admin can assign it to an account\./)).toBeTruthy();
  });

  it("shows a breakdown list of existing ClickHouse roles, disables system/unsupported ones, and filters by search", async () => {
    const user = userEvent.setup();
    render(<RoleMapEditor connectionId="conn-1" />);
    await screen.findByText("Analyst");

    await user.click(trigger("Viewer"));
    const listbox = screen.getByRole("listbox", { name: "ClickHouse roles for Viewer" });
    expect(within(listbox).getByRole("group", { name: "Granted to login" })).toBeTruthy();
    expect(within(listbox).getByRole("group", { name: "On server · not granted to login" })).toBeTruthy();
    const unavailable = within(listbox).getByRole("group", { name: "Unavailable" });
    expect(within(unavailable).getByRole("option", { name: /chouse_system/ })).toHaveProperty("disabled", true);
    expect(within(unavailable).getByRole("option", { name: /bad-role/ })).toHaveProperty("disabled", true);

    await user.type(within(listbox).getByLabelText("Search ClickHouse roles for Viewer"), "ungran");
    expect(within(listbox).getByRole("option", { name: /ch_ungranted/ })).toBeTruthy();
    expect(within(listbox).queryByRole("option", { name: /ch_viewer/ })).toBeNull();
  });

  it("closes the dropdown on Escape without propagating to parent dialogs", async () => {
    const user = userEvent.setup();
    const parentKeyDown = vi.fn();
    render(
      <div onKeyDown={parentKeyDown}>
        <RoleMapEditor connectionId="conn-1" />
      </div>,
    );
    await screen.findByText("Analyst");

    await user.click(trigger("Viewer"));
    expect(screen.getByRole("listbox", { name: "ClickHouse roles for Viewer" })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox", { name: "ClickHouse roles for Viewer" })).toBeNull();
    expect(parentKeyDown).not.toHaveBeenCalled();
  });

  it("keeps Save off until something changes", async () => {
    const user = userEvent.setup();
    render(<RoleMapEditor connectionId="conn-1" />);
    await screen.findByText("Analyst");

    const save = screen.getByRole("button", { name: "Save mappings" });
    expect(save).toHaveProperty("disabled", true);
    await pickRole(user, "Viewer", "ch_viewer");
    expect(save).toHaveProperty("disabled", false);
    await pickRole(user, "Viewer", "Not mapped");
    expect(save).toHaveProperty("disabled", true);
  });

  it("saves the whole map from chosen roles and unmaps when Not mapped is picked", async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    render(<RoleMapEditor connectionId="conn-1" onSaved={onSaved} />);
    await screen.findByText("Analyst");

    await pickRole(user, "Viewer", "ch_viewer");
    await user.click(screen.getByRole("button", { name: "Save mappings" }));

    await waitFor(() => expect(setRoleMap).toHaveBeenCalledTimes(1));
    expect(setRoleMap).toHaveBeenCalledWith("conn-1", [
      { roleId: "r-analyst", clickhouseRole: "ch_analyst" },
      { roleId: "r-viewer", clickhouseRole: "ch_viewer" },
    ]);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(toastSuccess).toHaveBeenCalledWith("Role map saved");
    expect(trigger("Viewer").textContent).toContain("ch_viewer");
    expect(screen.getByRole("button", { name: "Save mappings" })).toHaveProperty("disabled", true);

    await pickRole(user, "Analyst", "Not mapped");
    await pickRole(user, "Viewer", "Not mapped");
    await user.click(screen.getByRole("button", { name: "Save mappings" }));
    await waitFor(() => expect(setRoleMap).toHaveBeenLastCalledWith("conn-1", []));
  });

  it("notes when a saved ClickHouse role is missing on the server or not yet granted to the login", async () => {
    getRoleMap.mockResolvedValue([
      { roleId: "r-analyst", roleName: "analyst", clickhouseRole: "gone_role" },
      { roleId: "r-viewer", roleName: "viewer", clickhouseRole: "ch_ungranted" },
    ]);
    render(<RoleMapEditor connectionId="conn-1" />);

    expect(await screen.findByText("Not found on ClickHouse")).toBeTruthy();
    expect(screen.getByText("Not yet granted to login")).toBeTruthy();
  });

  it("shows copyable GRANT and Try again when ClickHouse denies listing roles, while keeping existing mappings", async () => {
    const user = userEvent.setup();
    getClickHouseRoles.mockRejectedValueOnce(
      new ApiError("Cannot list ClickHouse roles: chouse_system needs SHOW ROLES ON *.*.", 403, "CLICKHOUSE_ACCESS_DENIED", "permission", {
        grant: "GRANT SHOW ROLES ON *.* TO chouse_system;",
      }),
    );
    render(<RoleMapEditor connectionId="conn-1" />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Cannot list ClickHouse roles");
    expect(alert.textContent).toContain("GRANT SHOW ROLES ON *.* TO chouse_system;");
    expect(trigger("Analyst").textContent).toContain("ch_analyst");

    await user.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(getClickHouseRoles).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/Cannot list ClickHouse roles/)).toBeNull();
  });

  it("refreshes the ClickHouse role list on Refresh roles", async () => {
    const user = userEvent.setup();
    render(<RoleMapEditor connectionId="conn-1" />);
    await screen.findByText("Analyst");

    await user.click(screen.getByRole("button", { name: "Refresh roles" }));
    await waitFor(() => expect(getClickHouseRoles).toHaveBeenCalledTimes(2));
  });

  it("shows the server's message when the save is refused and keeps what was picked", async () => {
    const user = userEvent.setup();
    setRoleMap.mockRejectedValue(new Error("ch_viewer is not a role on this server."));
    const onSaved = vi.fn();
    render(<RoleMapEditor connectionId="conn-1" onSaved={onSaved} />);
    await screen.findByText("Analyst");

    await pickRole(user, "Viewer", "ch_viewer");
    await user.click(screen.getByRole("button", { name: "Save mappings" }));

    expect((await screen.findByRole("alert")).textContent).toBe("ch_viewer is not a role on this server.");
    expect(toastError).toHaveBeenCalledWith("Couldn't save the role map", { description: "ch_viewer is not a role on this server." });
    expect(onSaved).not.toHaveBeenCalled();
    expect(trigger("Viewer").textContent).toContain("ch_viewer");
    expect(screen.getByRole("button", { name: "Save mappings" })).toHaveProperty("disabled", false);
  });

  it("offers to try again when loading fails", async () => {
    const user = userEvent.setup();
    getRoleMap.mockRejectedValueOnce(new Error("Only a super admin can change how a connection reaches ClickHouse."));
    render(<RoleMapEditor connectionId="conn-1" />);

    expect((await screen.findByRole("alert")).textContent).toContain("Only a super admin can change how a connection reaches ClickHouse.");
    expect(screen.queryByRole("button", { name: "Save mappings" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Analyst")).toBeTruthy();
    expect(trigger("Analyst").textContent).toContain("ch_analyst");
  });

  it("says so when there are no roles", async () => {
    listRoles.mockResolvedValue([]);
    getRoleMap.mockResolvedValue([]);
    render(<RoleMapEditor connectionId="conn-1" />);

    expect(await screen.findByText("There are no CHouse roles to map.")).toBeTruthy();
  });

  it("counts the people of each role, marks the viewer's own and warns how many are refused", async () => {
    listRoles.mockResolvedValue([
      { ...ROLES[0], userCount: 2 },
      { ...ROLES[1], userCount: 14 },
      { ...ROLES[2], userCount: 31 },
    ]);
    render(<RoleMapEditor connectionId="conn-1" viewerRoles={["super_admin"]} />);
    await screen.findByText("Analyst");

    expect(screen.getByText("People")).toBeTruthy();
    expect(screen.getByText("31")).toBeTruthy();
    expect(screen.getByText("You")).toBeTruthy();
    expect(screen.getByText("33 people can't query yet")).toBeTruthy();
    expect(screen.getByText(/Unmapped roles are refused, including your own\./)).toBeTruthy();
  });

  it("leaves the viewer out of the warning when their role is mapped", async () => {
    listRoles.mockResolvedValue([{ ...ROLES[1], userCount: 1 }, { ...ROLES[2], userCount: 1 }]);
    render(<RoleMapEditor connectionId="conn-1" viewerRoles={["analyst"]} />);
    await screen.findByText("Analyst");

    expect(screen.getByText("1 person can't query yet")).toBeTruthy();
    expect(screen.getByText(/Unmapped roles are refused\.$/)).toBeTruthy();
  });

  it("reports unsaved names and saves through the panel's handle", async () => {
    const user = userEvent.setup();
    const onDirtyChange = vi.fn();
    const saveRef: { current: (() => Promise<boolean>) | null } = { current: null };
    render(<RoleMapEditor connectionId="conn-1" onDirtyChange={onDirtyChange} saveRef={saveRef} />);
    await screen.findByText("Analyst");

    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    await pickRole(user, "Viewer", "ch_viewer");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    let saved = false;
    await act(async () => {
      saved = (await saveRef.current?.()) ?? false;
    });
    expect(saved).toBe(true);
    expect(setRoleMap).toHaveBeenCalledWith("conn-1", [
      { roleId: "r-analyst", clickhouseRole: "ch_analyst" },
      { roleId: "r-viewer", clickhouseRole: "ch_viewer" },
    ]);
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
  });

  it("refuses to save a legacy invalid name through the panel's handle", async () => {
    getRoleMap.mockResolvedValue([{ roleId: "r-viewer", roleName: "viewer", clickhouseRole: "1bad" }]);
    const saveRef: { current: (() => Promise<boolean>) | null } = { current: null };
    render(<RoleMapEditor connectionId="conn-1" saveRef={saveRef} />);
    await screen.findByText("Viewer");

    let saved = true;
    await act(async () => {
      saved = (await saveRef.current?.()) ?? true;
    });
    expect(saved).toBe(false);
    expect(setRoleMap).not.toHaveBeenCalled();
  });
});
