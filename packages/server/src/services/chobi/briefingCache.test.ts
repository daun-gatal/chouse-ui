/**
 * The briefing cache: one briefing per viewer per short window. A briefing
 * holds what its viewer may see, so the key must never let one person's be
 * served to another, or to the same person on a credential that holds less.
 */

import { beforeEach, describe, expect, it, mock } from "bun:test";

interface Built {
  token: string;
  viewer: { id: string; permissions: readonly string[]; superAdmin: boolean };
  now: number;
  visible: (connectionId: string, database: string, tables: string[]) => Promise<string[]>;
}

const built: Built[] = [];
let failNext = false;
const filterTables = mock(async (_userId: string, _admin: boolean, _database: string, tables: string[]) => tables);

mock.module("./briefing", () => ({
  buildBriefing: async (api: { token: string }, viewer: Built["viewer"], now: number, visible: Built["visible"]) => {
    if (failNext) {
      failNext = false;
      throw new Error("upstream down");
    }
    built.push({ token: api.token, viewer, now, visible });
    return { serial: built.length, for: viewer.id };
  },
}));
mock.module("../ai/registry/inProcessApi", () => ({
  InProcessApiClient: class {
    constructor(readonly token: string) {}
  },
}));
mock.module("../../middleware/dataAccess", () => ({ filterTables }));

const { loadBriefing, resetBriefingCache } = await import("./briefingCache");

const NOW = 1_800_000_000_000;
const TTL_MS = 30_000;

const request = (over: Partial<Parameters<typeof loadBriefing>[0]> = {}): Parameters<typeof loadBriefing>[0] => ({
  userId: "u1",
  permissions: ["fleet:view", "ai:chat"],
  superAdmin: false,
  admin: false,
  token: "token-u1",
  fresh: false,
  ...over,
});

beforeEach(() => {
  built.length = 0;
  failNext = false;
  filterTables.mockClear();
  resetBriefingCache();
});

describe("loadBriefing", () => {
  it("builds once for a viewer and serves the same briefing until it is too old", async () => {
    const first = await loadBriefing(request(), NOW);
    expect(await loadBriefing(request(), NOW + TTL_MS - 1)).toBe(first);
    expect(built).toHaveLength(1);

    const later = await loadBriefing(request(), NOW + TTL_MS);
    expect(later).not.toBe(first);
    expect(built).toHaveLength(2);
    // The rebuilt one is kept for its own window.
    expect(await loadBriefing(request(), NOW + 2 * TTL_MS - 1)).toBe(later);
  });

  it("never serves one person's briefing to another", async () => {
    const mine = await loadBriefing(request(), NOW);
    const theirs = await loadBriefing(request({ userId: "u2", token: "token-u2" }), NOW);
    expect(theirs).not.toBe(mine);
    expect(built.map((b) => b.viewer.id)).toEqual(["u1", "u2"]);
    expect(built.map((b) => b.token)).toEqual(["token-u1", "token-u2"]);
    expect(await loadBriefing(request(), NOW + 1)).toBe(mine);
    expect(await loadBriefing(request({ userId: "u2", token: "token-u2" }), NOW + 1)).toBe(theirs);
  });

  it("keeps the same person's briefings apart when the credential holds different permissions", async () => {
    const full = await loadBriefing(request(), NOW);
    const narrowed = await loadBriefing(request({ permissions: ["fleet:view"] }), NOW);
    expect(narrowed).not.toBe(full);
    expect(built).toHaveLength(2);
    // The same set in another order is the same credential.
    expect(await loadBriefing(request({ permissions: ["ai:chat", "fleet:view"] }), NOW)).toBe(full);
    expect(built).toHaveLength(2);
  });

  it("keeps an administrator's briefing apart from the same account on a narrowed token", async () => {
    const asAdmin = await loadBriefing(request({ admin: true }), NOW);
    const scoped = await loadBriefing(request({ admin: false }), NOW);
    expect(scoped).not.toBe(asAdmin);
    expect(await loadBriefing(request({ admin: true }), NOW)).toBe(asAdmin);
    expect(built).toHaveLength(2);
  });

  it("keeps a super admin's briefing apart from an account that lists the same permissions", async () => {
    const superAdmin = await loadBriefing(request({ superAdmin: true, admin: true, permissions: [] }), NOW);
    const plain = await loadBriefing(request({ admin: true, permissions: [] }), NOW);
    expect(plain).not.toBe(superAdmin);
    // A super admin's permission list does not change what they see, so it does not split the cache.
    expect(await loadBriefing(request({ superAdmin: true, admin: true, permissions: ["x"] }), NOW)).toBe(superAdmin);
  });

  it("rebuilds on an explicit refresh and keeps the new one", async () => {
    const first = await loadBriefing(request(), NOW);
    const refreshed = await loadBriefing(request({ fresh: true }), NOW + 5);
    expect(refreshed).not.toBe(first);
    expect(await loadBriefing(request(), NOW + 6)).toBe(refreshed);
    expect(built).toHaveLength(2);
  });

  it("builds with the caller's own token, and filters tables as that person", async () => {
    await loadBriefing(request({ userId: "u7", token: "token-u7", admin: false }), NOW);
    expect(built[0].token).toBe("token-u7");
    expect(built[0].viewer).toEqual({ id: "u7", permissions: ["fleet:view", "ai:chat"], superAdmin: false });
    expect(built[0].now).toBe(NOW);
    await built[0].visible("conn-1", "shop", ["orders"]);
    expect(filterTables).toHaveBeenCalledWith("u7", false, "shop", ["orders"], "conn-1");
  });

  it("does not keep a briefing whose build failed", async () => {
    failNext = true;
    await expect(loadBriefing(request(), NOW)).rejects.toThrow("upstream down");
    const built1 = await loadBriefing(request(), NOW + 1);
    expect(built).toHaveLength(1);
    expect(await loadBriefing(request(), NOW + 2)).toBe(built1);
  });

  it("stays bounded: past 500 viewers the expired ones go first, then the oldest", async () => {
    for (let i = 0; i < 500; i++) await loadBriefing(request({ userId: `old-${i}` }), NOW);
    // All 500 have expired by now, so making room drops them and keeps the newcomer.
    await loadBriefing(request({ userId: "new" }), NOW + TTL_MS);
    built.length = 0;
    await loadBriefing(request({ userId: "new" }), NOW + TTL_MS + 1);
    expect(built).toHaveLength(0);
    await loadBriefing(request({ userId: "old-0" }), NOW + TTL_MS + 1);
    expect(built).toHaveLength(1);

    resetBriefingCache();
    built.length = 0;
    for (let i = 0; i < 500; i++) await loadBriefing(request({ userId: `v-${i}` }), NOW);
    // None expired: the oldest entry makes room, the rest are still served.
    await loadBriefing(request({ userId: "v-500" }), NOW + 1);
    built.length = 0;
    await loadBriefing(request({ userId: "v-499" }), NOW + 2);
    expect(built).toHaveLength(0);
    await loadBriefing(request({ userId: "v-0" }), NOW + 2);
    expect(built).toHaveLength(1);
  });
});
