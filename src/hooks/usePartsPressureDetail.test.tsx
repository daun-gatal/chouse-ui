import type { ReactElement, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it } from "vitest";

import type { Pipeline } from "@/api/observe";
import { useAuthStore, useRbacStore } from "@/stores";
import { server } from "@/test/mocks/server";

import { partsDetailKeys, useInsertSizes, useTableWriters, writersOfTable } from "./usePartsPressureDetail";

function pipeline(over: Partial<Pipeline> = {}): Pipeline {
  return {
    id: "writer:clickhouse-go|etl->default.events",
    kind: "writer",
    engine: "clickhouse-go",
    name: "clickhouse-go (etl) → default.events",
    sourceLabel: "clickhouse-go",
    sourceNode: "client:etl|clickhouse-go",
    targetNode: "table:default.events",
    status: "inefficient",
    statusReason: "120 inserts/min averaging 40 rows; batch or enable async_insert",
    statusSince: 0,
    unsupported: null,
    attrs: { insertsPerMinute: 120, medianRows: 40 },
    units24h: 0,
    errors24h: 0,
    sparkline: [],
    lagSeconds: null,
    backlog: null,
    lastSuccessAt: null,
    ...over,
  };
}

function wrapper(): ({ children }: { children: ReactNode }) => ReactElement {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return function Wrapper({ children }: { children: ReactNode }): ReactElement {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

function signIn(permissions: string[]): void {
  useAuthStore.setState({ activeConnectionId: "conn-1", sessionId: "session-1" });
  useRbacStore.setState({ isAuthenticated: true, permissions, hasPermission: (permission: string) => permissions.includes(permission) });
}

describe("writersOfTable", () => {
  it("keeps the writers of the table, busiest first", () => {
    const writers = writersOfTable(
      [
        pipeline({ id: "slow", attrs: { insertsPerMinute: 2, medianRows: 50000 }, status: "healthy", statusReason: null, engine: "", sourceNode: "client:batch|unknown client" }),
        pipeline(),
        pipeline({ id: "elsewhere", targetNode: "table:default.other" }),
        pipeline({ id: "view", kind: "materialized_view" }),
      ],
      "default",
      "events",
    );

    expect(writers).toEqual([
      { id: "writer:clickhouse-go|etl->default.events", client: "clickhouse-go", user: "etl", insertsPerMinute: 120, medianRows: 40, inefficient: true, reason: "120 inserts/min averaging 40 rows; batch or enable async_insert" },
      { id: "slow", client: "client", user: "batch", insertsPerMinute: 2, medianRows: 50000, inefficient: false, reason: null },
    ]);
  });

  it("reads missing figures as unknown, not zero", () => {
    const [writer] = writersOfTable([pipeline({ attrs: {}, sourceNode: null })], "default", "events");
    expect(writer.insertsPerMinute).toBeNull();
    expect(writer.medianRows).toBeNull();
    expect(writer.user).toBe("");
  });
});

describe("partsDetailKeys", () => {
  it("keys by account and connection", () => {
    expect(partsDetailKeys.insertSizes("u1", "c1", "db", "t")).toEqual(["parts-insert-sizes", "u1", "c1", "db", "t"]);
    expect(partsDetailKeys.writers("u1", "c1")).toEqual(["parts-writers", "u1", "c1"]);
  });
});

describe("useInsertSizes", () => {
  beforeEach(() => signIn(["metrics:view:advanced"]));

  it("asks for the table by name", async () => {
    let asked = "";
    server.use(
      http.get("/api/metrics/parts-pressure/insert-sizes", ({ request }) => {
        asked = new URL(request.url).search;
        return HttpResponse.json({ success: true, data: { available: true, reason: null, hours: 24, inserts: 1, small: 1, medium: 0, large: 0, median_rows: 5, truncated: false } });
      }),
    );
    const { result } = renderHook(() => useInsertSizes("my db", "t"), { wrapper: wrapper() });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.inserts).toBe(1);
    expect(new URLSearchParams(asked).get("database")).toBe("my db");
    expect(new URLSearchParams(asked).get("table")).toBe("t");
  });

  it("sends nothing while disabled or without a connection", () => {
    const disabled = renderHook(() => useInsertSizes("db", "t", false), { wrapper: wrapper() });
    expect(disabled.result.current.fetchStatus).toBe("idle");

    useAuthStore.setState({ activeConnectionId: null, sessionId: null });
    const noConnection = renderHook(() => useInsertSizes("db", "t"), { wrapper: wrapper() });
    expect(noConnection.result.current.fetchStatus).toBe("idle");
  });
});

describe("useTableWriters", () => {
  it("returns the table's writers for a person with observe:view", async () => {
    signIn(["observe:view"]);
    let kind: string | null = null;
    server.use(
      http.get("/api/observe/pipelines", ({ request }) => {
        kind = new URL(request.url).searchParams.get("kind");
        return HttpResponse.json({ success: true, data: { pipelines: [pipeline(), pipeline({ id: "x", targetNode: "table:default.other" })] } });
      }),
    );
    const { result } = renderHook(() => useTableWriters("default", "events"), { wrapper: wrapper() });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(kind).toBe("writer");
    expect(result.current.allowed).toBe(true);
    expect(result.current.writers.map((w) => w.id)).toEqual(["writer:clickhouse-go|etl->default.events"]);
  });

  it("asks nothing without observe:view", () => {
    signIn(["metrics:view:advanced"]);
    let calls = 0;
    server.use(http.get("/api/observe/pipelines", () => { calls += 1; return HttpResponse.json({ success: true, data: { pipelines: [] } }); }));
    const { result } = renderHook(() => useTableWriters("default", "events"), { wrapper: wrapper() });

    expect(result.current).toEqual({ allowed: false, writers: [], isLoading: false, isError: false });
    expect(calls).toBe(0);
  });

  it("reports a failed request so the caller can hide the block", async () => {
    signIn(["observe:view"]);
    server.use(http.get("/api/observe/pipelines", () => HttpResponse.json({ success: false, error: { message: "no" } }, { status: 500 })));
    const { result } = renderHook(() => useTableWriters("default", "events"), { wrapper: wrapper() });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.writers).toEqual([]);
  });
});
