import type { ReactElement, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it } from "vitest";

import { useAuthStore, useRbacStore } from "@/stores";
import { server } from "@/test/mocks/server";

import { nodeReadKey, useNodeRead } from "./useNodeRead";

function wrapper(): ({ children }: { children: ReactNode }) => ReactElement {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return function Wrapper({ children }: { children: ReactNode }): ReactElement {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

describe("useNodeRead", () => {
  beforeEach(() => {
    useAuthStore.setState({ activeConnectionId: "conn-1", sessionId: "session-1" });
    useRbacStore.setState({ isAuthenticated: true });
  });

  it("keys by account and connection", () => {
    expect(nodeReadKey("u1", "conn-1")).toEqual(["node-read", "u1", "conn-1"]);
  });

  it("returns the node and its cluster size", async () => {
    server.use(http.get("/api/metrics/node", () => HttpResponse.json({ success: true, data: { host: "ch-1a", nodes: 6, cluster: "prod" } })));
    const { result } = renderHook(() => useNodeRead(), { wrapper: wrapper() });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual({ host: "ch-1a", nodes: 6, cluster: "prod" });
  });

  it("sends nothing without an active connection", () => {
    useAuthStore.setState({ activeConnectionId: null, sessionId: null });
    const { result } = renderHook(() => useNodeRead(), { wrapper: wrapper() });

    expect(result.current.fetchStatus).toBe("idle");
  });
});
