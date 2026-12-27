import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ApiError } from "@/api/client";
import type { ExportOutcome } from "@/api/query";

const exportQueryResult = vi.hoisted(() => vi.fn());

vi.mock("@/api/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/query")>()),
  exportQueryResult,
}));

const sink = vi.hoisted(() => ({
  streamsToDisk: true,
  write: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
  abort: vi.fn(async () => undefined),
}));

vi.mock("./downloadSink", () => ({
  canStreamToDisk: () => true,
  openFileSink: vi.fn(async () => sink),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import DownloadDialog, { exportOutcomeNotice, prepareCsvValue, prepareRowForCsv, wholeResultLimits } from "./DownloadDialog";

const ROWS = [{ id: 1 }, { id: 2 }];

async function openDialog(sql?: string): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  render(<DownloadDialog data={ROWS} sql={sql} trigger={<button type="button">open</button>} />);
  await user.click(screen.getByRole("button", { name: "open" }));
  return user;
}

beforeEach(() => {
  exportQueryResult.mockReset();
  sink.write.mockClear();
  sink.close.mockClear();
  sink.abort.mockClear();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("exportOutcomeNotice", () => {
  it("says nothing about a complete download", () => {
    expect(exportOutcomeNotice({ status: "complete", rows: 10, bytes: 100 })).toBeNull();
  });

  it("names the row cap that cut the file short", () => {
    const notice = exportOutcomeNotice({ status: "truncated", rows: 1_000_000, bytes: 5, reason: "rows", maxRows: 1_000_000, maxBytes: 524_288_000 });
    expect(notice?.variant).toBe("warning");
    expect(notice?.message).toBe("The file is incomplete. It holds the first 1,000,000 rows and stops at the 1,000,000-row limit of a whole-result download. Narrow the query to get the rest.");
  });

  it("names the size cap that cut the file short", () => {
    const notice = exportOutcomeNotice({ status: "truncated", rows: 42, bytes: 5, reason: "bytes", maxRows: 1_000_000, maxBytes: 524_288_000 });
    expect(notice?.message).toContain("the first 42 rows");
    expect(notice?.message).toContain("the 500 MB size limit");
  });

  it("says the file is incomplete when the query failed part-way", () => {
    const notice = exportOutcomeNotice({ status: "failed", rows: 1, bytes: 5, message: "Code: 241. Memory limit exceeded" });
    expect(notice).toEqual({ variant: "destructive", message: "The file is incomplete. The query failed after 1 row: Code: 241. Memory limit exceeded" });
  });
});

describe("loaded rows as CSV", () => {
  it("puts a single quote in front of text a spreadsheet would run as a formula", () => {
    for (const value of ['=HYPERLINK("http://evil","x")', "+cmd|' /C calc'!A0", "-2+3+cmd|' /C calc'!A0", "@SUM(1)", "\t=1+1", "\r=1+1"]) {
      expect(prepareCsvValue(value)).toBe(`'${value}`);
    }
  });

  it("keeps a number as a number, and quotes a string that only looks like one", () => {
    expect(prepareCsvValue(-5)).toBe(-5);
    expect(prepareCsvValue(-1.5)).toBe(-1.5);
    expect(prepareCsvValue("-5")).toBe("'-5");
    expect(prepareCsvValue("+5")).toBe("'+5");
  });

  it("leaves other values as they were", () => {
    expect(prepareCsvValue("a=b")).toBe("a=b");
    expect(prepareCsvValue("")).toBe("");
    expect(prepareCsvValue(null)).toBeNull();
    expect(prepareCsvValue(true)).toBe(true);
    expect(prepareCsvValue(["-1", "=2"])).toBe('["-1","=2"]');
  });

  it("neutralises a column name too", () => {
    expect(prepareRowForCsv({ "=cmd": "x", id: "=1+1", n: -3 })).toEqual({ "'=cmd": "x", id: "'=1+1", n: -3 });
  });
});

describe("DownloadDialog", () => {
  it("states the caps of a whole-result download", () => {
    expect(wholeResultLimits()).toBe("Runs the query again and saves every row to a file, up to 1,000,000 rows or 500 MB, whichever comes first. It stops after 10 minutes.");
  });

  it("offers only the loaded rows when it has no SQL", async () => {
    await openDialog();
    expect(screen.queryByRole("radio", { name: "Whole result" })).toBeNull();
    expect(screen.getByRole("radio", { name: "Copy to Clipboard" })).toBeTruthy();
  });

  it("starts on the loaded rows and switches to the whole result with its formats and caps", async () => {
    const user = await openDialog("SELECT id FROM t");

    expect(screen.getByRole("radio", { name: "Loaded rows (2)" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByTestId("whole-result-limits")).toBeNull();
    expect(screen.getByRole("button", { name: "Export" })).toBeTruthy();

    await user.click(screen.getByRole("radio", { name: "Whole result" }));

    expect(screen.getByTestId("whole-result-limits").textContent).toContain("up to 1,000,000 rows or 500 MB");
    expect(screen.getByRole("radio", { name: "JSON Lines" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "TSV" })).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "Copy to Clipboard" })).toBeNull();
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();

    await user.click(screen.getByRole("radio", { name: "Loaded rows (2)" }));
    expect(screen.getByRole("radio", { name: "Copy to Clipboard" })).toBeTruthy();
    expect(screen.queryByTestId("whole-result-limits")).toBeNull();
  });

  it("does not offer the whole result for a statement that is not a SELECT", async () => {
    await openDialog("SHOW TABLES");
    expect(screen.getByRole("radio", { name: "Whole result" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Only a SELECT can be downloaded as a whole result.")).toBeTruthy();
  });

  it("sends the same SQL in the chosen format and saves the file", async () => {
    exportQueryResult.mockResolvedValue({ status: "complete", rows: 5, bytes: 50 } satisfies ExportOutcome);
    const user = await openDialog("SELECT id FROM t");
    await user.click(screen.getByRole("radio", { name: "Whole result" }));
    await user.click(screen.getByRole("radio", { name: "JSON Lines" }));
    await user.click(screen.getByRole("button", { name: "Download" }));

    await waitFor(() => expect(sink.close).toHaveBeenCalledTimes(1));
    expect(exportQueryResult.mock.calls[0][0]).toBe("SELECT id FROM t");
    expect(exportQueryResult.mock.calls[0][1]).toBe("jsonl");
    expect(sink.abort).not.toHaveBeenCalled();
  });

  it("keeps the cut-short file and names the cap", async () => {
    exportQueryResult.mockResolvedValue({ status: "truncated", rows: 1_000_000, bytes: 9, reason: "rows", maxRows: 1_000_000, maxBytes: 524_288_000 } satisfies ExportOutcome);
    const user = await openDialog("SELECT id FROM t");
    await user.click(screen.getByRole("radio", { name: "Whole result" }));
    await user.click(screen.getByRole("button", { name: "Download" }));

    expect(await screen.findByText(/The file is incomplete\. It holds the first 1,000,000 rows and stops at the 1,000,000-row limit/)).toBeTruthy();
    expect(sink.close).toHaveBeenCalledTimes(1);
  });

  it("saves nothing and shows the server's refusal when access is denied", async () => {
    exportQueryResult.mockRejectedValue(new Error("Access denied to secret.t (requires read permission)"));
    const user = await openDialog("SELECT * FROM secret.t");
    await user.click(screen.getByRole("radio", { name: "Whole result" }));
    await user.click(screen.getByRole("button", { name: "Download" }));

    expect(await screen.findByText("Nothing was saved. Access denied to secret.t (requires read permission)")).toBeTruthy();
    expect(sink.abort).toHaveBeenCalledTimes(1);
    expect(sink.close).not.toHaveBeenCalled();
  });

  it("shows the server's message when too many downloads are already running", async () => {
    const refusal = "You already have 2 whole-result downloads running. Wait for one to finish, or cancel it, then try again.";
    exportQueryResult.mockRejectedValue(new ApiError(refusal, 429, "TOO_MANY_EXPORTS", "validation"));
    const user = await openDialog("SELECT id FROM t");
    await user.click(screen.getByRole("radio", { name: "Whole result" }));
    await user.click(screen.getByRole("button", { name: "Download" }));

    expect(await screen.findByText(`Nothing was saved. ${refusal}`)).toBeTruthy();
    expect(sink.abort).toHaveBeenCalledTimes(1);
    expect(sink.close).not.toHaveBeenCalled();
    // The dialog stays open and the button works again, so the person can retry.
    expect(screen.getByRole("button", { name: "Download" }).hasAttribute("disabled")).toBe(false);
  });

  it("stops the download and discards the file on Cancel", async () => {
    exportQueryResult.mockImplementation((_sql: string, _format: string, _write: unknown, signal: AbortSignal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }));
    const user = await openDialog("SELECT id FROM t");
    await user.click(screen.getByRole("radio", { name: "Whole result" }));
    await user.click(screen.getByRole("button", { name: "Download" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));

    expect(await screen.findByText("Download cancelled. Nothing was saved.")).toBeTruthy();
    expect(sink.abort).toHaveBeenCalledTimes(1);
    expect(sink.close).not.toHaveBeenCalled();
  });
});
