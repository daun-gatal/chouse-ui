import { describe, expect, it } from "vitest";

import { exceptionText, partsEtaSub, replicaLagSub, statementText } from "./fleetCardTiles";

describe("replicaLagSub", () => {
  it("names the replica behind the largest lag", () => {
    expect(replicaLagSub({ maxLagReplica: "shop.orders.r1", maxLagReplicaHidden: false })).toBe("shop.orders.r1");
  });

  it("says the table is hidden instead of claiming there are no replicas", () => {
    expect(replicaLagSub({ maxLagReplica: "", maxLagReplicaHidden: true })).toBe("table not shown to you");
  });

  it("says no replicas when there is none, or no summary yet", () => {
    expect(replicaLagSub({ maxLagReplica: "", maxLagReplicaHidden: false })).toBe("no replicas");
    expect(replicaLagSub(undefined)).toBe("no replicas");
  });
});

describe("partsEtaSub", () => {
  it("names the table with the soonest ETA", () => {
    expect(partsEtaSub({ database: "shop", table: "events" }, 3, 2)).toBe("shop.events");
  });

  it("counts the hidden tables when every row was hidden", () => {
    expect(partsEtaSub(undefined, 0, 4)).toBe("4 tables not shown to you");
    expect(partsEtaSub(undefined, 0, 1)).toBe("1 table not shown to you");
  });

  it("says converging when the tables the viewer sees are not gaining parts", () => {
    expect(partsEtaSub(undefined, 2, 0)).toBe("converging");
    expect(partsEtaSub(undefined, 2, 5)).toBe("converging");
    expect(partsEtaSub(undefined, 0, 0)).toBe("converging");
  });
});

describe("statementText", () => {
  it("is the statement when the server sent it", () => {
    expect(statementText({ queryPreview: "SELECT 1", queryPreviewHidden: false })).toBe("SELECT 1");
    expect(statementText({ queryPreview: "SELECT 1" })).toBe("SELECT 1");
  });

  it("says the statement is not shown instead of leaving the line empty", () => {
    expect(statementText({ queryPreview: "", queryPreviewHidden: true })).toBe("statement not shown to you");
  });
});

describe("exceptionText", () => {
  it("is the error text when the server sent it", () => {
    expect(exceptionText({ exceptionPreview: "Code: 60. Unknown table" })).toBe("Code: 60. Unknown table");
    expect(exceptionText({ exceptionPreview: "" })).toBe("(no message)");
  });

  it("says the text is not shown, with ClickHouse's name for the error when there is one", () => {
    expect(exceptionText({ exceptionPreview: "", exceptionPreviewHidden: true, exceptionName: "UNKNOWN_TABLE" })).toBe("UNKNOWN_TABLE · error text not shown to you");
    expect(exceptionText({ exceptionPreview: "", exceptionPreviewHidden: true, exceptionName: null })).toBe("error text not shown to you");
    expect(exceptionText({ exceptionPreview: "", exceptionPreviewHidden: true })).toBe("error text not shown to you");
  });
});
