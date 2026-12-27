import { afterEach, describe, expect, it, vi } from "vitest";
import { canStreamToDisk, openFileSink } from "./downloadSink";

afterEach(() => {
  Reflect.deleteProperty(window, "showSaveFilePicker");
  vi.restoreAllMocks();
});

describe("openFileSink", () => {
  it("writes each piece to the picked file when the browser can", async () => {
    const writable = { write: vi.fn<(piece: string) => Promise<void>>(async () => undefined), close: vi.fn(async () => undefined), abort: vi.fn(async () => undefined) };
    const picker = vi.fn(async () => ({ createWritable: async () => writable }));
    Reflect.set(window, "showSaveFilePicker", picker);

    expect(canStreamToDisk()).toBe(true);
    const sink = await openFileSink("result.csv", "text/csv", "csv");
    await sink?.write("a\n");
    await sink?.write("b\n");
    await sink?.close();

    expect(sink?.streamsToDisk).toBe(true);
    expect(picker).toHaveBeenCalledWith({ suggestedName: "result.csv", types: [{ description: "CSV file", accept: { "text/csv": [".csv"] } }] });
    expect(writable.write.mock.calls.map((call) => call[0])).toEqual(["a\n", "b\n"]);
    expect(writable.close).toHaveBeenCalledTimes(1);
  });

  it("returns null when the person dismisses the picker", async () => {
    Reflect.set(window, "showSaveFilePicker", async () => {
      throw new DOMException("dismissed", "AbortError");
    });
    expect(await openFileSink("result.csv", "text/csv", "csv")).toBeNull();
  });

  it("discards a cancelled download on disk", async () => {
    const writable = { write: vi.fn(async () => undefined), close: vi.fn(async () => undefined), abort: vi.fn(async () => undefined) };
    Reflect.set(window, "showSaveFilePicker", async () => ({ createWritable: async () => writable }));
    const sink = await openFileSink("result.csv", "text/csv", "csv");
    await sink?.write("a\n");
    await sink?.abort();
    expect(writable.abort).toHaveBeenCalledTimes(1);
    expect(writable.close).not.toHaveBeenCalled();
  });

  it("falls back to one in-memory file saved at the end", async () => {
    const blobs: Blob[] = [];
    URL.createObjectURL = vi.fn((blob: Blob) => {
      blobs.push(blob);
      return "blob:x";
    });
    URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    expect(canStreamToDisk()).toBe(false);
    const sink = await openFileSink("result.jsonl", "application/x-ndjson", "jsonl");
    await sink?.write("a\n");
    await sink?.write("b\n");
    expect(click).not.toHaveBeenCalled();
    await sink?.close();

    expect(sink?.streamsToDisk).toBe(false);
    expect(click).toHaveBeenCalledTimes(1);
    expect(blobs[0].size).toBe(4);
    expect(blobs[0].type).toBe("application/x-ndjson");
  });

  it("saves nothing when an in-memory download is cancelled", async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const sink = await openFileSink("result.csv", "text/csv", "csv");
    await sink?.write("a\n");
    await sink?.abort();
    expect(click).not.toHaveBeenCalled();
  });
});
