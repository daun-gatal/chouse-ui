import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useGuidedView } from "./useGuidedView";

type View = "log" | "projections" | "skipindex";

describe("useGuidedView", () => {
  it("opens the initial view without a guide", () => {
    const { result } = renderHook(() => useGuidedView<View>(undefined, "log"));
    expect(result.current[0]).toBe("log");
  });

  it("lands on the guided view and still lets the viewer switch while the guide stays", () => {
    const { result, rerender } = renderHook(({ guided }: { guided: View | undefined }) => useGuidedView<View>(guided, "log"), {
      initialProps: { guided: "projections" },
    });
    expect(result.current[0]).toBe("projections");

    act(() => result.current[1]("skipindex"));
    expect(result.current[0]).toBe("skipindex");

    // A re-render with the same guide (the parameter is still in the URL) must not pull the view back.
    rerender({ guided: "projections" });
    expect(result.current[0]).toBe("skipindex");
  });

  it("lands again when the guide changes, and keeps the view when the guide goes away", () => {
    const { result, rerender } = renderHook(({ guided }: { guided: View | undefined }) => useGuidedView<View>(guided, "log"), {
      initialProps: { guided: "projections" as View | undefined },
    });
    act(() => result.current[1]("log"));

    rerender({ guided: "skipindex" });
    expect(result.current[0]).toBe("skipindex");

    rerender({ guided: undefined });
    expect(result.current[0]).toBe("skipindex");
  });
});
