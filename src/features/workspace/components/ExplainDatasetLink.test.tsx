import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";

import type { ExplainPlanNode } from "@/types/explain";

const permissions = vi.hoisted(() => ({ held: new Set<string>() }));

vi.mock("@/stores", () => ({
  RBAC_PERMISSIONS: { OBSERVE_VIEW: "observe:view" },
  useRbacStore: (selector: (state: { hasPermission: (permission: string) => boolean }) => unknown) =>
    selector({ hasPermission: (permission: string) => permissions.held.has(permission) }),
}));

import { ExplainDatasetLink, readTableOf } from "./ExplainDatasetLink";

const node = (description?: string): ExplainPlanNode => ({ "Node Type": "ReadFromMergeTree", ...(description === undefined ? {} : { Description: description }) });

function show(type: string, details: ExplainPlanNode): void {
  render(<MemoryRouter><ExplainDatasetLink type={type} details={details} /></MemoryRouter>);
}

beforeEach(() => {
  permissions.held = new Set(["observe:view"]);
});

describe("readTableOf", () => {
  it("reads database and table from a ReadFromMergeTree description", () => {
    expect(readTableOf("ReadFromMergeTree", node("analytics.events"))).toEqual({ database: "analytics", table: "events" });
  });

  it("resolves nothing for other nodes, a missing description, or a name that cannot be split with certainty", () => {
    expect(readTableOf("Filter", node("analytics.events"))).toBeNull();
    expect(readTableOf("ReadFromMergeTree", node())).toBeNull();
    expect(readTableOf("ReadFromMergeTree", node("events"))).toBeNull();
    expect(readTableOf("ReadFromMergeTree", node("db.my.table"))).toBeNull();
    expect(readTableOf("ReadFromMergeTree", node(".events"))).toBeNull();
    expect(readTableOf("ReadFromMergeTree", node("db."))).toBeNull();
    expect(readTableOf("ReadFromMergeTree", node("Read from db.t"))).toBeNull();
  });
});

describe("ExplainDatasetLink", () => {
  it("links to the table's Datasets page for someone who may see it", () => {
    show("ReadFromMergeTree", node("analytics.events"));
    const link = screen.getByRole("link");
    expect(link.getAttribute("href")).toBe("/data/datasets/analytics/events");
    expect(link.textContent).toBe("What do queries on this table filter on? analytics.events in Datasets ↗");
  });

  it("encodes names in the path", () => {
    show("ReadFromMergeTree", node("my-db.ev/ents"));
    expect(screen.getByRole("link").getAttribute("href")).toBe("/data/datasets/my-db/ev%2Fents");
  });

  it("shows nothing without the Datasets view permission", () => {
    permissions.held = new Set(["query:execute"]);
    show("ReadFromMergeTree", node("analytics.events"));
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("shows nothing when the node names no table", () => {
    show("ReadFromMergeTree", node("events"));
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("shows nothing on a node that is not a table read", () => {
    show("Expression", node("analytics.events"));
    expect(screen.queryByRole("link")).toBeNull();
  });
});
