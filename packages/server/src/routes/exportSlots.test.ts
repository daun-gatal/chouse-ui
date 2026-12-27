import { describe, expect, it } from "bun:test";

import { EXPORTS_PER_ACCOUNT, EXPORTS_PER_POD, exportRefusalMessage, ExportSlots } from "./exportSlots";

function take(slots: ExportSlots, accountId: string): () => void {
  const slot = slots.acquire(accountId);
  if (typeof slot !== "function") throw new Error(`refused: ${slot}`);
  return slot;
}

describe("ExportSlots", () => {
  it("allows two downloads an account and refuses the third", () => {
    const slots = new ExportSlots();
    expect(EXPORTS_PER_ACCOUNT).toBe(2);
    take(slots, "u1");
    take(slots, "u1");
    expect(slots.acquire("u1")).toBe("account");
    expect(slots.running("u1")).toBe(2);
    // Another account is not held back by the first.
    take(slots, "u2");
    expect(slots.running()).toBe(3);
  });

  it("frees the slot on release, once, however often release is called", () => {
    const slots = new ExportSlots();
    const first = take(slots, "u1");
    take(slots, "u1");
    first();
    first();
    first();
    expect(slots.running("u1")).toBe(1);
    expect(slots.running()).toBe(1);
    take(slots, "u1");
    expect(slots.acquire("u1")).toBe("account");
  });

  it("forgets an account with nothing running", () => {
    const slots = new ExportSlots();
    take(slots, "u1")();
    expect(slots.running("u1")).toBe(0);
    expect(slots.running()).toBe(0);
  });

  it("bounds all accounts together on the pod", () => {
    const slots = new ExportSlots();
    const held: Array<() => void> = [];
    for (let i = 0; i < EXPORTS_PER_POD; i++) held.push(take(slots, `u${i}`));
    expect(slots.acquire("late")).toBe("pod");
    expect(slots.running("late")).toBe(0);
    held[0]();
    take(slots, "late");
    expect(slots.running()).toBe(EXPORTS_PER_POD);
  });

  it("says the account's bound first when both are reached", () => {
    const slots = new ExportSlots(1, 1);
    take(slots, "u1");
    expect(slots.acquire("u1")).toBe("account");
    expect(slots.acquire("u2")).toBe("pod");
  });
});

describe("exportRefusalMessage", () => {
  it("tells the person what to do", () => {
    expect(exportRefusalMessage("account")).toContain("2 whole-result downloads running");
    expect(exportRefusalMessage("pod")).toContain("Try again in a moment");
  });
});
