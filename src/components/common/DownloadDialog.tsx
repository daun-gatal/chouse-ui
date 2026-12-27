import React, { useState, useEffect, useCallback, useRef } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Label } from "@/components/ui/label";
import { Download, AlertCircle } from "lucide-react";
import Papa from "papaparse";
import { toast } from "sonner";
import { Progress } from "@/components/ui/progress";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { log } from "@/lib/log";
import {
  detectQueryType,
  exportQueryResult,
  EXPORT_MAX_BYTES,
  EXPORT_MAX_ROWS,
  EXPORT_MAX_SECONDS,
  type ExportFileFormat,
  type ExportOutcome,
  type ExportProgress,
} from "@/api/query";
import { canStreamToDisk, openFileSink } from "./downloadSink";

interface DownloadDialogProps {
  data: Record<string, unknown>[];
  /**
   * The SQL behind `data`. With it the dialog offers "Whole result": the
   * server runs the statement again and streams every row to a file.
   */
  sql?: string;
  onExport?: (format: string) => Promise<Blob>;
  filename?: string;
  maxRows?: number;
  trigger?: React.ReactNode;
}

type ExportFormat = "csv" | "json" | "clipboard";
type ExportMode = "loaded" | "whole";

type NoticeVariant = "destructive" | "warning" | "info";

export interface ExportNotice {
  variant: NoticeVariant;
  message: string;
}

const CHUNK_SIZE = 10000; // Number of rows to process at once

const WHOLE_FORMATS: { value: ExportFileFormat; label: string; mime: string }[] = [
  { value: "csv", label: "CSV", mime: "text/csv" },
  { value: "tsv", label: "TSV", mime: "text/tab-separated-values" },
  { value: "jsonl", label: "JSON Lines", mime: "application/x-ndjson" },
];

const formatBytes = (bytes: number, decimals = 2): string => {
  if (!bytes || bytes === 0) return "0 B";
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
};

/** The limits of a whole-result download, stated before it runs. */
export function wholeResultLimits(): string {
  return `Runs the query again and saves every row to a file, up to ${EXPORT_MAX_ROWS.toLocaleString("en-US")} rows or ${formatBytes(EXPORT_MAX_BYTES, 0)}, whichever comes first. It stops after ${Math.round(EXPORT_MAX_SECONDS / 60)} minutes.`;
}

/** What the dialog says about a download that did not finish cleanly; null when it did. */
export function exportOutcomeNotice(outcome: ExportOutcome): ExportNotice | null {
  if (outcome.status === "complete") return null;
  const rows = `${outcome.rows.toLocaleString("en-US")} ${outcome.rows === 1 ? "row" : "rows"}`;
  if (outcome.status === "truncated") {
    const cap = outcome.reason === "rows"
      ? `the ${outcome.maxRows.toLocaleString("en-US")}-row limit`
      : `the ${formatBytes(outcome.maxBytes, 0)} size limit`;
    return {
      variant: "warning",
      message: `The file is incomplete. It holds the first ${rows} and stops at ${cap} of a whole-result download. Narrow the query to get the rest.`,
    };
  }
  return {
    variant: "destructive",
    message: `The file is incomplete. The query failed after ${rows}: ${outcome.message}`,
  };
}

/**
 * A spreadsheet runs a cell that starts with one of these as a formula, and a
 * formula can call out of the sheet. Rows are other people's data, so text
 * that starts with one gets a single quote in front, which a spreadsheet shows
 * as text. The server's whole-result writer does the same (`queryExport.ts`).
 */
const FORMULA_START = /^[=+\-@\t\r]/;

function neutraliseFormula(text: string): string {
  return FORMULA_START.test(text) ? `'${text}` : text;
}

/**
 * Prepares a value for CSV export by properly handling objects and complex types.
 * Objects are serialized to JSON strings which PapaParse will then properly escape.
 * A number is written as it is: `-5` is a number, not text someone chose. A
 * string is not, whatever it looks like, because the rows carry no column types here.
 */
export const prepareCsvValue = (value: unknown): string | number | boolean | null => {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "object") {
    // Convert objects/arrays to JSON strings
    return JSON.stringify(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  return neutraliseFormula(String(value));
};

/**
 * Prepares an entire row for CSV export by processing each value. The keys
 * become the header line, so they are neutralised like any other text.
 */
export const prepareRowForCsv = (row: Record<string, unknown>): Record<string, string | number | boolean | null> => {
  const prepared: Record<string, string | number | boolean | null> = {};
  for (const key of Object.keys(row)) {
    prepared[neutraliseFormula(key)] = prepareCsvValue(row[key]);
  }
  return prepared;
};


const DownloadDialog: React.FC<DownloadDialogProps> = ({
  data,
  sql,
  onExport,
  maxRows = 1000000,
  trigger,
}) => {
  const [downloadOption, setDownloadOption] = useState<ExportFormat>("csv");
  const [estimatedSize, setEstimatedSize] = useState<string>("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [open, setOpen] = useState(false);

  // Whole-result download: the server re-runs the SQL and streams the file.
  const [mode, setMode] = useState<ExportMode>("loaded");
  const [wholeFormat, setWholeFormat] = useState<ExportFileFormat>("csv");
  const [wholeProgress, setWholeProgress] = useState<ExportProgress | null>(null);
  const [notice, setNotice] = useState<ExportNotice | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const hasSql = Boolean(sql && sql.trim());
  // A hint only: the server decides from ClickHouse's own parse of the statement.
  const canDownloadWhole = hasSql && detectQueryType(sql ?? "") === "select";
  const isWhole = mode === "whole" && canDownloadWhole;

  // A download still running when the dialog goes away is stopped, which stops its query.
  useEffect(() => () => abortRef.current?.abort(), []);

  const estimateSize = useCallback(async () => {
    if (data.length === 0) {
      setEstimatedSize("0 B");
      return;
    }

    const sampleSize = Math.min(100, data.length);
    const sample = data.slice(0, sampleSize);
    let size: number;

    switch (downloadOption) {
      case "csv": {
        const preparedSample = sample.map(prepareRowForCsv);
        const csvOptions: Papa.UnparseConfig = {
          quotes: true,
          quoteChar: '"',
          escapeChar: '"',
        };
        size =
          new Blob([Papa.unparse(preparedSample, csvOptions)]).size *
          (data.length / sampleSize);
        break;
      }
      case "json":
        size =
          new Blob([JSON.stringify(sample)]).size * (data.length / sampleSize);
        break;
      case "clipboard":
        size =
          new Blob([JSON.stringify(sample)]).size * (data.length / sampleSize);
        break;
      default:
        size = 0;
    }

    setEstimatedSize(formatBytes(size));
  }, [data, downloadOption]);

  useEffect(() => {
    estimateSize();
  }, [estimateSize]);

  const processInChunks = async (
    data: Record<string, unknown>[],
    format: ExportFormat,
    chunkSize: number
  ): Promise<Blob> => {
    const chunks = Math.ceil(data.length / chunkSize);
    let result = "";

    for (let i = 0; i < chunks; i++) {
      const chunk = data.slice(i * chunkSize, (i + 1) * chunkSize);

      switch (format) {
        case "csv": {
          // Preprocess data to handle objects and complex types
          const preparedChunk = chunk.map(prepareRowForCsv);
          // Use PapaParse with proper escaping configuration
          const csvOptions: Papa.UnparseConfig = {
            header: i === 0,
            quotes: true, // Always quote fields to ensure proper escaping
            quoteChar: '"',
            escapeChar: '"', // Double-quote escaping as per RFC 4180
            newline: "\r\n", // Standard CSV line ending
          };
          result += Papa.unparse(preparedChunk, csvOptions);
          if (i < chunks - 1) {
            result += "\r\n"; // Add newline between chunks
          }
          break;
        }
        case "json":
        case "clipboard":
          result +=
            (i === 0 ? "[" : "") +
            chunk.map((item) => JSON.stringify(item)).join(",") +
            (i === chunks - 1 ? "]" : "");
          break;
        default:
          throw new Error(`Unsupported format: ${format}`);
      }

      setProgress(((i + 1) / chunks) * 100);
      // Allow UI to update
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    return new Blob([result], { type: getContentType(format) });
  };

  const getContentType = (format: ExportFormat): string => {
    switch (format) {
      case "csv":
        return "text/csv";
      case "json":
        return "application/json";
      default:
        return "text/plain";
    }
  };

  type AlertVariant =
    | "destructive"
    | "warning"
    | "info"
    | "default"
    | "success"
    | "neutral";

  type SizeWarning = {
    message: string;
    severity: AlertVariant;
  } | null;

  const getSizeWarning = useCallback((): SizeWarning => {
    if (!estimatedSize) return null;

    const [size, unit] = estimatedSize.split(" ");
    const sizeNum = parseFloat(size);

    // Convert everything to MB for comparison
    let sizeInMB = sizeNum;
    switch (unit) {
      case "GB":
        sizeInMB = sizeNum * 1024;
        break;
      case "KB":
        sizeInMB = sizeNum / 1024;
        break;
      case "B":
        sizeInMB = sizeNum / (1024 * 1024);
        break;
      case "MB":
        sizeInMB = sizeNum;
        break;
    }

    if (sizeInMB >= 100) {
      return {
        message:
          "Warning: The export size is over 100MB. This might take a while and could impact browser performance.",
        severity: "destructive",
      };
    } else if (sizeInMB >= 50) {
      return {
        message:
          "Warning: The export size is over 50MB. This might take a while.",
        severity: "warning",
      };
    } else if (sizeInMB >= 20) {
      return {
        message: "The export size is over 20MB.",
        severity: "default",
      };
    }
    return null;
  }, [estimatedSize]);

  const handleDownload = async () => {
    try {
      setIsProcessing(true);
      setProgress(0);

      if (data.length > maxRows) {
        toast.error(`Cannot export more than ${maxRows.toLocaleString()} rows`);
        return;
      }

      let blob: Blob;

      if (onExport) {
        blob = await onExport(downloadOption);
      } else {
        blob = await processInChunks(data, downloadOption, CHUNK_SIZE);
      }

      const now = new Date().toISOString().split(".")[0].replace(/[:]/g, "-");
      const exportFilename = `ch_ui_export_${now}`;

      if (downloadOption === "clipboard") {
        const text = await blob.text();
        await navigator.clipboard.writeText(text);
        toast.success("Copied to clipboard!", { duration: 2000 });
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${exportFilename}.${downloadOption}`;
        document.body.appendChild(a);
        a.click();
        URL.revokeObjectURL(url);
        document.body.removeChild(a);
        toast.success("Download started!", { duration: 2000 });
      }

      setOpen(false);
    } catch (error) {
      log.error("Export error:", error);
      toast.error("Failed to export data. Please try again.", {
        duration: 2000,
      });
    } finally {
      setIsProcessing(false);
      setProgress(0);
    }
  };

  const handleWholeDownload = async (): Promise<void> => {
    if (!sql) return;
    const chosen = WHOLE_FORMATS.find((f) => f.value === wholeFormat) ?? WHOLE_FORMATS[0];
    const now = new Date().toISOString().split(".")[0].replace(/[:]/g, "-");
    setNotice(null);

    // Asked first, inside the click: the save picker needs the user gesture.
    let sink: Awaited<ReturnType<typeof openFileSink>>;
    try {
      sink = await openFileSink(`ch_ui_export_${now}.${chosen.value}`, chosen.mime, chosen.value);
    } catch (error) {
      log.error("Export error:", error);
      setNotice({ variant: "destructive", message: "The file could not be opened for writing." });
      return;
    }
    if (!sink) return;

    const controller = new AbortController();
    abortRef.current = controller;
    setIsProcessing(true);
    setWholeProgress({ rows: 0, bytes: 0 });

    try {
      const outcome = await exportQueryResult(sql, chosen.value, sink.write, controller.signal, setWholeProgress);
      // A cut-short file is still saved: the rows in it are real, and the notice says what is missing.
      await sink.close();
      const problem = exportOutcomeNotice(outcome);
      if (problem) {
        setNotice(problem);
      } else {
        toast.success(`Saved ${outcome.rows.toLocaleString("en-US")} ${outcome.rows === 1 ? "row" : "rows"}`, { duration: 3000 });
        setOpen(false);
      }
    } catch (error) {
      await sink.abort().catch(() => undefined);
      if (controller.signal.aborted) {
        setNotice({ variant: "info", message: "Download cancelled. Nothing was saved." });
      } else {
        // Refused before the first row (access denied, not a SELECT): the server's own wording.
        const message = error instanceof Error && error.message ? error.message : "The download failed.";
        log.error("Export error:", { message });
        setNotice({ variant: "destructive", message: `Nothing was saved. ${message}` });
      }
    } finally {
      abortRef.current = null;
      setIsProcessing(false);
      setWholeProgress(null);
    }
  };

  const handleOpenChange = (next: boolean): void => {
    if (!next) {
      abortRef.current?.abort();
      setNotice(null);
    }
    setOpen(next);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        {trigger || (
          <Button variant="link" className="h-4 w-4 p-0 ml-2">
            <Download />
          </Button>
        )}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Export Data</DialogTitle>
        </DialogHeader>

        <div className="space-y-4">
          {hasSql && (
            <RadioGroup
              aria-label="Rows to export"
              value={isWhole ? "whole" : "loaded"}
              onValueChange={(value) => {
                setMode(value === "whole" ? "whole" : "loaded");
                setNotice(null);
              }}
              disabled={isProcessing}
            >
              <div className="flex items-center space-x-2">
                <RadioGroupItem value="loaded" id="rows-loaded" />
                <Label htmlFor="rows-loaded">Loaded rows ({data.length.toLocaleString("en-US")})</Label>
              </div>
              <div className="flex items-center space-x-2">
                <RadioGroupItem value="whole" id="rows-whole" disabled={!canDownloadWhole} />
                <Label htmlFor="rows-whole">Whole result</Label>
              </div>
            </RadioGroup>
          )}

          {hasSql && !canDownloadWhole && (
            <p className="text-sm text-paper-faint">Only a SELECT can be downloaded as a whole result.</p>
          )}

          {isWhole && (
            <p className="text-sm text-paper-faint" data-testid="whole-result-limits">
              {wholeResultLimits()}
              {!canStreamToDisk() && " This browser keeps the file in memory until the download finishes."}
            </p>
          )}

          {!isWhole && getSizeWarning() && (
            <Alert variant={getSizeWarning()?.severity || "neutral"}>
              <AlertDescription>{getSizeWarning()?.message}</AlertDescription>
            </Alert>
          )}

          {isWhole ? (
            <RadioGroup
              aria-label="File format"
              value={wholeFormat}
              onValueChange={(value) => setWholeFormat(WHOLE_FORMATS.find((f) => f.value === value)?.value ?? "csv")}
              disabled={isProcessing}
            >
              {WHOLE_FORMATS.map((option) => (
                <div key={option.value} className="flex items-center space-x-2">
                  <RadioGroupItem value={option.value} id={`whole-${option.value}`} />
                  <Label htmlFor={`whole-${option.value}`}>{option.label}</Label>
                </div>
              ))}
            </RadioGroup>
          ) : (
            <RadioGroup
              aria-label="File format"
              value={downloadOption}
              onValueChange={(value) => setDownloadOption(value as ExportFormat)}
            >
              <div className="flex items-center space-x-2">
                <RadioGroupItem value="csv" id="csv" />
                <Label htmlFor="csv">CSV</Label>
              </div>
              <div className="flex items-center space-x-2">
                <RadioGroupItem value="json" id="json" />
                <Label htmlFor="json">JSON</Label>
              </div>
              <div className="flex items-center space-x-2">
                <RadioGroupItem value="clipboard" id="clipboard" />
                <Label htmlFor="clipboard">Copy to Clipboard</Label>
              </div>
            </RadioGroup>
          )}

          {!isWhole && (
            <div className="text-sm text-paper-faint">
              Estimated size: {estimatedSize}
              {data.length > maxRows && (
                <div className="flex items-center mt-2 text-amber-500">
                  <AlertCircle className="h-4 w-4 mr-2" />
                  Warning: Large dataset ({data.length.toLocaleString()} rows)
                </div>
              )}
            </div>
          )}

          {notice && (
            <Alert variant={notice.variant}>
              <AlertDescription>{notice.message}</AlertDescription>
            </Alert>
          )}

          {isProcessing && !isWhole && (
            <div className="space-y-2">
              <Progress value={progress} />
              <p className="text-sm text-paper-faint text-center">
                Processing... {Math.round(progress)}%
              </p>
            </div>
          )}

          {isProcessing && isWhole && wholeProgress && (
            <p className="text-sm text-paper-faint text-center" role="status">
              Downloading… {wholeProgress.rows.toLocaleString("en-US")} rows · {formatBytes(wholeProgress.bytes)}
            </p>
          )}

          <div className="flex justify-end gap-2">
            {isProcessing && isWhole && (
              <Button variant="ghost" onClick={() => abortRef.current?.abort()}>
                Cancel
              </Button>
            )}
            <Button
              variant="outline"
              onClick={isWhole ? handleWholeDownload : handleDownload}
              disabled={isProcessing}
            >
              {isProcessing ? (isWhole ? "Downloading…" : "Processing...") : isWhole ? "Download" : "Export"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};

export default DownloadDialog;
