import type { ReactElement, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { server } from "@/test/mocks/server";
import { useTableSchema } from "./useQuery";

function wrapperFor(client: QueryClient): ({ children }: { children: ReactNode }) => ReactElement {
  return function Wrapper({ children }: { children: ReactNode }): ReactElement {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

function captureQueries(): string[] {
  const sent: string[] = [];
  server.use(
    http.post("/api/query/execute", async ({ request }) => {
      const body = (await request.json()) as { query: string };
      sent.push(body.query);
      return HttpResponse.json({
        success: true,
        data: { meta: [], data: [{ name: "id", type: "UInt64", default_type: "", default_expression: "", comment: "" }], statistics: { elapsed: 0, rows_read: 0, bytes_read: 0 }, rows: 1 },
      });
    }),
  );
  return sent;
}

describe("useTableSchema", () => {
  it("describes a table in a database whose name needs quoting", async () => {
    const sent = captureQueries();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const { result } = renderHook(() => useTableSchema("my-db", "t1"), { wrapper: wrapperFor(client) });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(sent).toEqual(["DESCRIBE TABLE `my-db`.`t1`"]);
  });

  it("escapes a backquote in a name", async () => {
    const sent = captureQueries();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const { result } = renderHook(() => useTableSchema("db", "a`b"), { wrapper: wrapperFor(client) });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(sent).toEqual(["DESCRIBE TABLE `db`.`a\\`b`"]);
  });
});
