import type { ReactElement, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it } from "vitest";

import { useAuthStore, useRbacStore } from "@/stores";
import { server } from "@/test/mocks/server";

import { NodeReadLabel } from "./NodeReadLabel";

function wrap(ui: ReactElement): ReactElement {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Providers = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return <Providers>{ui}</Providers>;
}

function serveNode(data: Record<string, unknown> | null): { calls: () => number } {
  let calls = 0;
  server.use(
    http.get("/api/metrics/node", () => {
      calls += 1;
      return data
        ? HttpResponse.json({ success: true, data })
        : HttpResponse.json({ success: false, error: { message: "Permission 'metrics:view' required" } }, { status: 403 });
    }),
  );
  return { calls: () => calls };
}

describe("NodeReadLabel", () => {
  beforeEach(() => {
    useAuthStore.setState({ activeConnectionId: "conn-1", sessionId: "session-1" });
    useRbacStore.setState({ isAuthenticated: true });
  });

  it("names the node that answered and the size of its cluster, with no props", async () => {
    serveNode({ host: "ch-1a", nodes: 6, cluster: "prod" });
    render(wrap(<NodeReadLabel />));

    const host = await screen.findByText("ch-1a");
    expect(host.parentElement?.textContent).toBe("Reads ch-1a · 1 of 6 nodes");
  });

  it("renders nothing for a single node", async () => {
    const served = serveNode({ host: "solo", nodes: 1, cluster: null });
    const { container } = render(wrap(<NodeReadLabel />));

    await waitFor(() => expect(served.calls()).toBe(1));
    expect(container.textContent).toBe("");
  });

  it("renders nothing when the answer is unavailable", async () => {
    const served = serveNode(null);
    const { container } = render(wrap(<NodeReadLabel />));

    await waitFor(() => expect(served.calls()).toBe(1));
    expect(container.textContent).toBe("");
  });

  it("asks nothing without an active connection", () => {
    useAuthStore.setState({ activeConnectionId: null, sessionId: null });
    const served = serveNode({ host: "ch-1a", nodes: 6, cluster: "prod" });
    const { container } = render(wrap(<NodeReadLabel />));

    expect(container.textContent).toBe("");
    expect(served.calls()).toBe(0);
  });
});
