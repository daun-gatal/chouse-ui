import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConnectionPrivilegeReport, PrivilegeFeatureReport } from "@/api/rbac";
import { PrivilegeReport, optionalSummary, otherDatabasesSummary, privilegeSummary } from "./PrivilegeReport";

const toastError = vi.fn();
vi.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastError(...args) } }));

function feature(overrides: Partial<PrivilegeFeatureReport>): PrivilegeFeatureReport {
  return { id: "core", name: "Core", description: "Connect, explorer, SQL editor", required: true, status: "granted", missing: [], unavailable: [], errors: [], grants: [], ...overrides };
}

const FAILING: ConnectionPrivilegeReport = {
  ok: false,
  complete: false,
  username: "reader",
  database: "analytics",
  missingCount: 3,
  optionalMissingCount: 0,
  features: [
    feature({}),
    feature({
      id: "monitoring", name: "Monitoring and fleet", status: "missing", unavailable: ["system.crash_log"],
      missing: ["SELECT ON system.query_log", "SELECT ON system.metric_log"],
      grants: ["GRANT SELECT ON system.query_log TO reader;", "GRANT SELECT ON system.metric_log TO reader;"],
    }),
    feature({ id: "query_control", name: "Query control", description: "Kill running queries", status: "missing", missing: ["KILL QUERY ON *.*"], grants: ["GRANT KILL QUERY ON *.* TO reader;"] }),
  ],
  grantScript: "GRANT SELECT ON system.query_log TO reader;\nGRANT SELECT ON system.metric_log TO reader;\nGRANT KILL QUERY ON *.* TO reader;",
  optionalGrantScript: "",
};

const ACCESS_ADMIN = feature({
  id: "access_admin", name: "ClickHouse access admin", description: "ClickHouse users and roles pages", required: false, status: "missing",
  missing: ["SELECT ON system.users", "ROLE ADMIN ON *.*"],
  grants: ["GRANT SELECT ON system.users TO reader;", "GRANT ROLE ADMIN ON *.* TO reader;"],
});

/** Every required feature passes; only the optional access admin is missing. */
const OPTIONAL_ONLY: ConnectionPrivilegeReport = {
  ...FAILING,
  ok: true,
  missingCount: 0,
  optionalMissingCount: 2,
  features: [feature({}), ACCESS_ADMIN],
  grantScript: "",
  optionalGrantScript: "GRANT SELECT ON system.users TO reader;\nGRANT ROLE ADMIN ON *.* TO reader;",
};

function mockClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
}

afterEach(() => {
  toastError.mockClear();
  vi.useRealTimers();
});

describe("privilegeSummary", () => {
  it("counts privileges and features", () => {
    expect(privilegeSummary(FAILING)).toBe("reader is missing 3 privileges across 2 features.");
    expect(privilegeSummary({ ...FAILING, missingCount: 1, features: [FAILING.features[2]] })).toBe("reader is missing 1 privilege across 1 feature.");
  });

  it("counts only required features", () => {
    expect(privilegeSummary({ ...FAILING, features: [...FAILING.features, ACCESS_ADMIN] })).toBe("reader is missing 3 privileges across 2 features.");
    expect(privilegeSummary(OPTIONAL_ONLY)).toBe("reader has every privilege CHouse UI needs.");
  });

  it("covers a passing report and checks that errored", () => {
    expect(privilegeSummary({ ...FAILING, ok: true, missingCount: 0, features: [feature({})], grantScript: "" })).toBe("reader has every privilege CHouse UI needs.");
    const errored = { ...FAILING, missingCount: 0, features: [feature({ status: "missing", errors: ["system.replicas: timeout"] })], grantScript: "" };
    expect(privilegeSummary(errored)).toBe("Some privileges for reader couldn't be checked. Check again.");
  });
});

describe("optionalSummary", () => {
  it("names the optional features that won't work", () => {
    expect(optionalSummary(OPTIONAL_ONLY)).toBe("ClickHouse access admin won't work: reader is missing 2 optional privileges.");
    expect(optionalSummary({ ...OPTIONAL_ONLY, optionalMissingCount: 1 })).toBe("ClickHouse access admin won't work: reader is missing 1 optional privilege.");
  });

  it("says when an optional feature couldn't be checked, and is null when nothing optional fails", () => {
    const errored = { ...OPTIONAL_ONLY, optionalMissingCount: 0, features: [{ ...ACCESS_ADMIN, missing: [], grants: [], errors: ["system.role_grants: timeout"] }] };
    expect(optionalSummary(errored)).toBe("ClickHouse access admin couldn't be checked for reader; it may not work.");
    expect(optionalSummary(FAILING)).toBeNull();
    expect(optionalSummary({ ...OPTIONAL_ONLY, features: [{ ...ACCESS_ADMIN, status: "granted" }] })).toBeNull();
  });
});

const OTHER_DATABASES = {
  total: 3,
  databases: [
    { name: "odd-db", query: "some" as const, edit: false },
    { name: "raw", query: "all" as const, edit: false },
    { name: "stage_eu", query: "all" as const, edit: true },
  ],
  grantScript: "GRANT SELECT, CREATE TABLE, INSERT, ALTER TABLE, DROP TABLE ON `odd-db`.* TO reader;\nGRANT CREATE TABLE, INSERT, ALTER TABLE, DROP TABLE ON raw.* TO reader;",
};

describe("otherDatabasesSummary", () => {
  it("counts what the user can do in the other databases", () => {
    expect(otherDatabasesSummary(OTHER_DATABASES)).toBe("3 other databases: change tables in 1, query only 1, some tables only 1.");
    expect(otherDatabasesSummary({ total: 60, databases: [{ name: "a", query: "all", edit: true }], grantScript: "" })).toBe("60 other databases (first 1 shown): change tables in 1.");
  });
});

describe("PrivilegeReport", () => {
  it("lists the other databases as information, with grants to copy", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => {});
    mockClipboard(writeText);
    render(<PrivilegeReport report={{ ...OPTIONAL_ONLY, otherDatabases: OTHER_DATABASES }} blocked={false} isEditing={false} />);

    const row = screen.getByRole("button", { name: /Other databases/ });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(row.textContent).toContain("3 other databases: change tables in 1, query only 1, some tables only 1.");
    await user.click(row);
    expect(screen.getByText(/Data editing is only checked on the default database \(analytics\)/)).toBeTruthy();
    expect(screen.getByText("Query and change")).toBeTruthy();
    expect(screen.getByText("Query only")).toBeTruthy();
    expect(screen.getByText("Some tables")).toBeTruthy();
    const copies = screen.getAllByRole("button", { name: "Copy" });
    await act(async () => {
      copies[copies.length - 1].click();
    });
    expect(writeText).toHaveBeenLastCalledWith(OTHER_DATABASES.grantScript);
  });

  it("hides the other-databases row when there are none or the list couldn't be read", () => {
    const { rerender } = render(<PrivilegeReport report={{ ...OPTIONAL_ONLY, otherDatabases: { total: 0, databases: [], grantScript: "" } }} blocked={false} isEditing={false} />);
    expect(screen.queryByRole("button", { name: /Other databases/ })).toBeNull();
    rerender(<PrivilegeReport report={{ ...OPTIONAL_ONLY, otherDatabases: { total: null, databases: [], grantScript: "" } }} blocked={false} isEditing={false} />);
    expect(screen.queryByRole("button", { name: /Other databases/ })).toBeNull();
  });

  it("after a test, shows the gap and keeps failing features closed", () => {
    render(<PrivilegeReport report={FAILING} blocked={false} isEditing={false} version="26.5.7" latencyMs={42} />);

    expect(screen.getByText(/Connected to ClickHouse 26\.5\.7 in 42ms, but reader is missing 3 privileges across 2 features\./)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("system.crash_log not available on this server")).toBeTruthy();
    expect(screen.getByText("Granted")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Monitoring and fleet/ }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(/GRANT SELECT ON system\.query_log/)).toBeNull();
  });

  it("when the save was refused, says so and opens every failing feature", () => {
    render(<PrivilegeReport report={FAILING} blocked isEditing={false} />);

    const alert = screen.getByRole("alert");
    expect(within(alert).getByText("Can't create this connection yet")).toBeTruthy();
    expect(alert.textContent).toContain("Run the grants below as a ClickHouse admin, then save again.");
    expect(screen.getByText(/GRANT SELECT ON system\.query_log TO reader;\s+GRANT SELECT ON system\.metric_log TO reader;/)).toBeTruthy();
    expect(screen.getByText("GRANT KILL QUERY ON *.* TO reader;")).toBeTruthy();
  });

  it("uses edit wording when editing", () => {
    render(<PrivilegeReport report={FAILING} blocked isEditing />);
    expect(screen.getByText("Can't save these changes yet")).toBeTruthy();
  });

  it("toggles a feature open and closed", async () => {
    const user = userEvent.setup();
    render(<PrivilegeReport report={FAILING} blocked={false} isEditing={false} />);

    const row = screen.getByRole("button", { name: /Query control/ });
    await user.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("GRANT KILL QUERY ON *.* TO reader;")).toBeTruthy();
    await user.click(row);
    expect(screen.queryByText("GRANT KILL QUERY ON *.* TO reader;")).toBeNull();
  });

  it("copies one feature's grants or the whole script", async () => {
    const writeText = vi.fn(async () => {});
    mockClipboard(writeText);
    render(<PrivilegeReport report={FAILING} blocked isEditing={false} />);

    await act(async () => {
      screen.getAllByRole("button", { name: "Copy" })[1].click();
    });
    expect(writeText).toHaveBeenLastCalledWith("GRANT KILL QUERY ON *.* TO reader;");

    const all = screen.getByRole("button", { name: "Copy all grants" });
    await act(async () => {
      all.click();
    });
    expect(writeText).toHaveBeenLastCalledWith(FAILING.grantScript);
    expect(all.textContent).toContain("Copied");
  });

  it("goes back to the copy label after a moment", async () => {
    vi.useFakeTimers();
    mockClipboard(async () => {});
    render(<PrivilegeReport report={FAILING} blocked isEditing={false} />);
    const all = screen.getByRole("button", { name: "Copy all grants" });

    await act(async () => {
      all.click();
    });
    expect(all.textContent).toContain("Copied");
    await act(async () => {
      vi.advanceTimersByTime(1600);
    });
    expect(all.textContent).toContain("Copy all grants");
  });

  it("explains when the clipboard is blocked", async () => {
    mockClipboard(async () => {
      throw new Error("denied");
    });
    render(<PrivilegeReport report={FAILING} blocked isEditing={false} />);

    await act(async () => {
      screen.getByRole("button", { name: "Copy all grants" }).click();
    });
    expect(toastError).toHaveBeenCalledWith("Couldn't copy to the clipboard", { description: "Select the statements and copy them instead." });
  });

  it("shows checks that errored without a grant to copy", () => {
    const errored: ConnectionPrivilegeReport = {
      ...FAILING,
      missingCount: 0,
      features: [feature({ id: "monitoring", name: "Monitoring and fleet", status: "missing", errors: ["system.replicas: Timeout exceeded"] })],
      grantScript: "",
    };
    render(<PrivilegeReport report={errored} blocked isEditing={false} />);

    expect(screen.getByText("Not checked")).toBeTruthy();
    expect(screen.getByText("Couldn't check system.replicas: Timeout exceeded")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy all grants" })).toBeNull();
    expect(screen.getByRole("alert").textContent).not.toContain("Run the grants below");
  });

  it("warns, without blocking, when only an optional feature is missing", async () => {
    // userEvent.setup() installs its own clipboard, so mock it afterwards.
    const user = userEvent.setup();
    const writeText = vi.fn(async () => {});
    mockClipboard(writeText);
    render(<PrivilegeReport report={OPTIONAL_ONLY} blocked={false} isEditing={false} version="26.5.7" />);

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/Connected to ClickHouse 26\.5\.7\. You can save it\. ClickHouse access admin won't work: reader is missing 2 optional privileges\./)).toBeTruthy();
    expect(screen.getByText("Optional")).toBeTruthy();
    expect(screen.queryByText(/Every feature is available/)).toBeNull();
    // Nothing required to run, so no script-wide copy; the feature keeps its own.
    expect(screen.queryByRole("button", { name: /Copy (all|required) grants/ })).toBeNull();
    const row = screen.getByRole("button", { name: /ClickHouse access admin/ });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    await user.click(row);
    await act(async () => {
      screen.getByRole("button", { name: "Copy" }).click();
    });
    expect(writeText).toHaveBeenLastCalledWith(OPTIONAL_ONLY.optionalGrantScript);
  });

  describe("for a login that can only read", () => {
    const READ_ONLY_SCRIPT = "-- A read-only role for CHouse UI.\nCREATE ROLE IF NOT EXISTS chouse_readonly;\nGRANT SELECT ON system.* TO chouse_readonly;\nGRANT chouse_readonly TO reader;";
    const READ_ONLY: ConnectionPrivilegeReport = {
      ...OPTIONAL_ONLY,
      optionalMissingCount: 5,
      features: [
        feature({}),
        feature({
          id: "data_editing", name: "Data editing", description: "Create, import, alter and drop tables", required: false, status: "missing",
          missing: ["INSERT ON analytics.*"], grants: ["GRANT INSERT ON analytics.* TO reader;"],
          withoutIt: ["Importing data from a file", "Scheduled queries that write their result to a table"],
        }),
        ACCESS_ADMIN,
      ],
      profileReadOnly: 1,
      profileNote: "This login is read-only at the profile level (readonly = 1): CHouse cannot attach its usual limits and tags; attribution uses query ids.",
      readOnlyRoleScript: READ_ONLY_SCRIPT,
    };

    it("can be saved, and names every optional feature that won't work", () => {
      render(<PrivilegeReport report={READ_ONLY} blocked={false} isEditing={false} />);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByText(/You can save it\. Data editing, ClickHouse access admin won't work: reader is missing 5 optional privileges\./)).toBeTruthy();
      expect(screen.getAllByText("Optional")).toHaveLength(2);
    });

    it("lists what stops working under an optional feature, above its grants", async () => {
      const user = userEvent.setup();
      render(<PrivilegeReport report={READ_ONLY} blocked={false} isEditing={false} />);
      expect(screen.queryByText("Importing data from a file")).toBeNull();
      await user.click(screen.getByRole("button", { name: /Data editing/ }));
      expect(screen.getByText(/You can save without it/)).toBeTruthy();
      expect(screen.getByText("Importing data from a file")).toBeTruthy();
      expect(screen.getByText("Scheduled queries that write their result to a table")).toBeTruthy();
      expect(screen.getByText("GRANT INSERT ON analytics.* TO reader;")).toBeTruthy();
      // A feature that came without the list just shows its grants.
      await user.click(screen.getByRole("button", { name: /ClickHouse access admin/ }));
      expect(screen.getAllByText(/You can save without it/)).toHaveLength(1);
    });

    it("says the profile is read-only", () => {
      render(<PrivilegeReport report={READ_ONLY} blocked={false} isEditing={false} />);
      expect(screen.getByText("Read-only profile")).toBeTruthy();
      expect(screen.getByText(/readonly = 1\): CHouse cannot attach its usual limits and tags; attribution uses query ids/)).toBeTruthy();
    });

    it("offers the read-only role script to copy", async () => {
      const user = userEvent.setup();
      const writeText = vi.fn(async () => {});
      mockClipboard(writeText);
      render(<PrivilegeReport report={READ_ONLY} blocked={false} isEditing={false} />);
      const row = screen.getByRole("button", { name: /Read-only role/ });
      expect(row.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByText(/CREATE ROLE IF NOT EXISTS chouse_readonly/)).toBeNull();
      await user.click(row);
      expect(screen.getByText(/CREATE ROLE IF NOT EXISTS chouse_readonly/)).toBeTruthy();
      await act(async () => {
        screen.getByRole("button", { name: "Copy" }).click();
      });
      expect(writeText).toHaveBeenLastCalledWith(READ_ONLY_SCRIPT);
    });

    it("shows neither row on a report that has neither field", () => {
      render(<PrivilegeReport report={OPTIONAL_ONLY} blocked={false} isEditing={false} />);
      expect(screen.queryByText("Read-only profile")).toBeNull();
      expect(screen.queryByRole("button", { name: /Read-only role/ })).toBeNull();
    });
  });

  it("when blocked, opens only the required failures and copies only the required grants", async () => {
    const writeText = vi.fn(async () => {});
    mockClipboard(writeText);
    const both: ConnectionPrivilegeReport = { ...FAILING, optionalMissingCount: 2, features: [...FAILING.features, ACCESS_ADMIN], optionalGrantScript: OPTIONAL_ONLY.optionalGrantScript };
    render(<PrivilegeReport report={both} blocked isEditing={false} />);

    expect(screen.getByRole("button", { name: /ClickHouse access admin/ }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("button", { name: /Query control/ }).getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      screen.getByRole("button", { name: "Copy required grants" }).click();
    });
    expect(writeText).toHaveBeenLastCalledWith(FAILING.grantScript);
  });

  it("says saving needs the required features after a plain test", () => {
    render(<PrivilegeReport report={FAILING} blocked={false} isEditing={false} />);
    expect(screen.getByText(/Saving needs every required feature granted\./)).toBeTruthy();
  });

  it("says every feature is available when nothing is missing", () => {
    const ok: ConnectionPrivilegeReport = { ...FAILING, ok: true, complete: true, missingCount: 0, features: [feature({})], grantScript: "" };
    render(<PrivilegeReport report={ok} blocked={false} isEditing={false} version="26.5.7" />);
    expect(screen.getByText(/Connected to ClickHouse 26\.5\.7\. Every feature is available\./)).toBeTruthy();
  });

  describe("on a kind other than a shared login", () => {
    const CEILING: ConnectionPrivilegeReport = {
      ...FAILING,
      kind: "shared_ceiling",
      username: "chouse_login",
      missingCount: 1,
      features: [
        feature({ source: "system_role" }),
        feature({ id: "query_control", name: "Query control", description: "Kill running queries", status: "missing", missing: ["KILL QUERY ON *.*"], grants: ["GRANT KILL QUERY ON *.* TO chouse_system;"], source: "system_role" }),
        feature({ id: "data_editing", name: "Data editing", description: "Create and change tables", required: false, source: "mapped_role" }),
        feature({ id: "access_admin", name: "ClickHouse access admin", description: "ClickHouse users and roles pages", required: false, source: "unavailable" }),
      ],
      grantScript: "GRANT KILL QUERY ON *.* TO chouse_system;",
    };

    it("says whose privileges were checked and where the grants go", () => {
      render(<PrivilegeReport report={CEILING} blocked={false} isEditing />);
      expect(screen.getByText("Checked on the system role.")).toBeTruthy();
      expect(screen.getByText("Grant these to the system role, not to chouse_login.")).toBeTruthy();
      expect(screen.queryByText(/gets its access through a role/)).toBeNull();
    });

    it("says a personal connection's data features come from each person's own ClickHouse user", () => {
      const personal: ConnectionPrivilegeReport = {
        ...CEILING,
        kind: "personal",
        features: CEILING.features.map((item) => (item.source === "mapped_role" ? { ...item, source: "person" } : item)),
      };
      render(<PrivilegeReport report={personal} blocked={false} isEditing />);
      expect(screen.getByText("From each person's own ClickHouse user")).toBeTruthy();
      expect(screen.queryByText("From each person's ClickHouse role")).toBeNull();
      // Nothing was checked for it, so it has neither a badge nor grants to expand.
      expect(screen.getAllByText("Granted")).toHaveLength(1);
      expect(screen.queryByRole("button", { name: /Data editing/ })).toBeNull();
    });

    it("replaces granted/missing on features the system role does not decide", () => {
      render(<PrivilegeReport report={CEILING} blocked={false} isEditing />);
      expect(screen.getByText("From each person's ClickHouse role")).toBeTruthy();
      expect(screen.getByText("Not available on this kind")).toBeTruthy();
      // The two system-role features keep their usual badges, and only they do.
      expect(screen.getAllByText("Granted")).toHaveLength(1);
      expect(screen.getByText("1 missing")).toBeTruthy();
      expect(screen.queryByText("Optional")).toBeNull();
      // Nothing to expand: no grants belong to those rows.
      expect(screen.queryByRole("button", { name: /Data editing/ })).toBeNull();
      expect(screen.queryByRole("button", { name: /ClickHouse access admin/ })).toBeNull();
      expect(screen.getByRole("button", { name: /Query control/ })).toBeTruthy();
    });

    it("names the system role, not the login, in the summaries", () => {
      expect(privilegeSummary(CEILING)).toBe("The system role is missing 1 privilege across 1 feature.");
      expect(privilegeSummary({ ...CEILING, ok: true, missingCount: 0, features: [feature({ source: "system_role" })] })).toBe("The system role has every privilege CHouse UI needs.");
      render(<PrivilegeReport report={CEILING} blocked isEditing />);
      expect(within(screen.getByRole("alert")).getByText(/The system role is missing 1 privilege across 1 feature\./)).toBeTruthy();
    });

    it("renders a report without a kind as before, whatever a feature's source says", () => {
      const plain: ConnectionPrivilegeReport = { ...CEILING, kind: undefined };
      render(<PrivilegeReport report={plain} blocked={false} isEditing />);
      expect(screen.queryByText("Checked on the system role.")).toBeNull();
      expect(screen.getByText("If chouse_login gets its access through a role, grant these to the role instead.")).toBeTruthy();
      expect(screen.queryByText("From each person's ClickHouse role")).toBeNull();
      expect(screen.queryByText("Not available on this kind")).toBeNull();
      expect(screen.getAllByText("Granted")).toHaveLength(3);
      expect(screen.getAllByText("Optional")).toHaveLength(2);
    });
  });
});
