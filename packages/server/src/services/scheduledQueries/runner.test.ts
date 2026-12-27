import { describe, expect, it } from "bun:test";

import { chainActionFor, runFailureMessage } from "./runner";

const materializing = { kind: "sql_query", outputMode: "replace" } as const;
const readOnly = { kind: "sql_query", outputMode: "none" } as const;
const healthJob = { kind: "data_health_check", outputMode: "none" } as const;

describe("chainActionFor", () => {
  it("chains live after a successful unsuppressed materialize run (ADR 0006)", () => {
    expect(chainActionFor(materializing, "success", {})).toBe("live");
  });

  it("propagates upstream failure only on unsuppressed runs", () => {
    expect(chainActionFor(materializing, "error", {})).toBe("upstream-failure");
    expect(chainActionFor(materializing, "error", { suppressNotifications: true })).toBe("none");
    expect(chainActionFor(materializing, "error", { suppressNotifications: true, chainReplay: true })).toBe("none");
  });

  it("keeps recovery silent unless the replay chain is explicitly requested (ADR 0007)", () => {
    expect(chainActionFor(materializing, "success", { suppressNotifications: true })).toBe("none");
    expect(chainActionFor(materializing, "success", { suppressNotifications: true, chainReplay: true })).toBe("replay");
  });

  it("never chains read-only or health jobs", () => {
    expect(chainActionFor(readOnly, "success", {})).toBe("none");
    expect(chainActionFor(readOnly, "success", { suppressNotifications: true, chainReplay: true })).toBe("none");
    expect(chainActionFor(healthJob, "success", {})).toBe("none");
    expect(chainActionFor(healthJob, "success", { suppressNotifications: true, chainReplay: true })).toBe("none");
  });
});

describe("runFailureMessage", () => {
  // What the ClickHouse client throws when a materializing job's login may not write to the destination.
  const insertRefused = Object.assign(
    new Error("svc: Not enough privileges. To execute this query, it's necessary to have the grant INSERT(day, total) ON marts.daily_totals. "),
    { code: "497", type: "ACCESS_DENIED" },
  );

  it("turns a missing write grant into a message that names the grant and who needs it", () => {
    const message = runFailureMessage(insertRefused, { mode: "shared", login: "svc" });
    expect(message).toContain("This connection's ClickHouse user isn't allowed to do this");
    expect(message).toContain("INSERT(day, total) ON marts.daily_totals");
    expect(message).toContain("Admin › Connections");
    // Not ClickHouse's raw text alone, which is what was stored before.
    expect(message).not.toBe(insertRefused.message);
  });

  it("words it for the role on a connection that limits people to a ClickHouse role", () => {
    expect(runFailureMessage(insertRefused, { mode: "shared_ceiling", login: "svc" })).toContain("Your ClickHouse role on this connection isn't allowed to do this");
  });

  it("uses the shared-login wording when the connection's kind is not known", () => {
    expect(runFailureMessage(insertRefused)).toContain("This connection's ClickHouse user isn't allowed to do this");
  });

  it("keeps any other failure's own text", () => {
    expect(runFailureMessage(new Error("source schema changed since configuration: -total"))).toBe("source schema changed since configuration: -total");
    expect(runFailureMessage(Object.assign(new Error("Table marts.missing does not exist. "), { code: "60", type: "UNKNOWN_TABLE" }))).toBe("Table marts.missing does not exist. ");
    expect(runFailureMessage("aborted")).toBe("aborted");
  });
});
