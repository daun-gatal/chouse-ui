import { describe, expect, it } from "bun:test";

import { keyPosition, parseSortingKey } from "./sortingKey";

describe("parseSortingKey", () => {
  it("returns nothing for an empty key", () => {
    expect(parseSortingKey("")).toEqual([]);
    expect(parseSortingKey(null)).toEqual([]);
    expect(parseSortingKey("   ")).toEqual([]);
    expect(parseSortingKey("tuple()")).toEqual([]);
  });

  it("splits plain columns", () => {
    expect(parseSortingKey("id")).toEqual(["id"]);
    expect(parseSortingKey("tenant, ts,id")).toEqual(["tenant", "ts", "id"]);
  });

  it("keeps function calls, tuples and their commas together", () => {
    expect(parseSortingKey("toStartOfHour(ts), cityHash64(x), id")).toEqual(["toStartOfHour(ts)", "cityHash64(x)", "id"]);
    expect(parseSortingKey("id, (x, ts), toDate(ts), -y, intDiv(id, 10)")).toEqual(["id", "(x, ts)", "toDate(ts)", "-y", "intDiv(id, 10)"]);
  });

  it("does not split inside string literals or quoted names", () => {
    expect(parseSortingKey("id, concat(x, ', )('), `a, b`")).toEqual(["id", "concat(x, ', )(')", "`a, b`"]);
    expect(parseSortingKey("replaceAll(x, 'it\\'s, ok', ''), id")).toEqual(["replaceAll(x, 'it\\'s, ok', '')", "id"]);
  });

  it("drops a sort direction", () => {
    expect(parseSortingKey("id, ts DESC")).toEqual(["id", "ts"]);
  });

  it("survives unbalanced input without throwing", () => {
    expect(parseSortingKey("f(a, b")).toEqual(["f(a, b"]);
    expect(parseSortingKey("a), b")).toEqual(["a)", "b"]);
    expect(parseSortingKey("'open, b")).toEqual(["'open, b"]);
  });
});

describe("keyPosition", () => {
  const key = parseSortingKey("toStartOfHour(ts), cityHash64(x), id, `my col`, `a.b`, n.q");

  it("gives the 1-based position of a plain key column", () => {
    expect(keyPosition(key, "id")).toEqual({ position: 3, wrapped: false, expression: null });
    expect(keyPosition(parseSortingKey("tenant, ts"), "tenant")).toEqual({ position: 1, wrapped: false, expression: null });
  });

  it("reads backticked and dotted names", () => {
    expect(keyPosition(key, "my col")).toEqual({ position: 4, wrapped: false, expression: null });
    expect(keyPosition(key, "a.b")).toEqual({ position: 5, wrapped: false, expression: null });
    expect(keyPosition(key, "n.q")).toEqual({ position: 6, wrapped: false, expression: null });
  });

  it("marks a column inside a function as wrapped, with the expression", () => {
    expect(keyPosition(key, "ts")).toEqual({ position: 1, wrapped: true, expression: "toStartOfHour(ts)" });
    expect(keyPosition(key, "x")).toEqual({ position: 2, wrapped: true, expression: "cityHash64(x)" });
    expect(keyPosition(parseSortingKey("id, -y"), "y")).toEqual({ position: 2, wrapped: true, expression: "-y" });
    expect(keyPosition(parseSortingKey("f(`my col`, 1)"), "my col")).toEqual({ position: 1, wrapped: true, expression: "f(`my col`, 1)" });
  });

  it("marks a column inside a tuple as wrapped", () => {
    expect(keyPosition(parseSortingKey("id, (x, ts)"), "ts")).toEqual({ position: 2, wrapped: true, expression: "(x, ts)" });
  });

  it("prefers the column itself over an expression that wraps it", () => {
    expect(keyPosition(parseSortingKey("toDate(ts), id, ts"), "ts")).toEqual({ position: 3, wrapped: false, expression: null });
  });

  it("does not match a function name, a part of a longer name or a string literal", () => {
    expect(keyPosition(parseSortingKey("toDate(ts)"), "toDate")).toEqual({ position: null, wrapped: false, expression: null });
    expect(keyPosition(parseSortingKey("toDate(created_ts), user_id"), "ts")).toEqual({ position: null, wrapped: false, expression: null });
    expect(keyPosition(parseSortingKey("toDate(created_ts), user_id"), "id")).toEqual({ position: null, wrapped: false, expression: null });
    expect(keyPosition(parseSortingKey("concat(x, 'region')"), "region")).toEqual({ position: null, wrapped: false, expression: null });
  });

  it("says not in key for an empty key or an absent column", () => {
    expect(keyPosition([], "id")).toEqual({ position: null, wrapped: false, expression: null });
    expect(keyPosition(key, "other")).toEqual({ position: null, wrapped: false, expression: null });
  });
});
