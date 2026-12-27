import { Fragment, useCallback, useId, useState, type ElementType, type ReactElement } from "react";
import { FileStack, Database, TrendingUp, AlertTriangle, Gauge, Timer, Activity, ChevronRight } from "lucide-react";

import type { PartsPressureRow } from "@/api/metrics";
import { cn, formatCompactNumber } from "@/lib/utils";

import { PartsPressureDetail } from "./PartsPressureDetail";
import {
  ETA_DANGER_MIN,
  PARTS_WARN_RATIO,
  partsThresholds,
  rowRisk,
  stateChip,
  stateNow,
  thresholdCaption,
} from "./partsPressureView";

interface SummaryProps {
  data: PartsPressureRow[];
  /** Rate lookback in minutes — chosen via the header range control (short by design). */
  windowMinutes: number;
  isLoading?: boolean;
}

interface TableProps {
  data: PartsPressureRow[];
  isLoading?: boolean;
  error?: Error | null;
}

/** "≈3h", "12m", "<1m", or "—" when not approaching the threshold. */
function formatEta(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes < 0) return "—";
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${Math.round(minutes)}m`;
  if (minutes < 1440) return `${(minutes / 60).toFixed(1)}h`;
  return `${(minutes / 1440).toFixed(1)}d`;
}

function formatRate(perMin: number): string {
  if (!Number.isFinite(perMin) || perMin === 0) return "0";
  if (Math.abs(perMin) < 1) return perMin.toFixed(2);
  return formatCompactNumber(Math.round(perMin * 100) / 100);
}

/**
 * Parts pressure summary — section header + KPI cards. Rendered as its own
 * standalone card in the Parts pressure tab (the per-table detail lives in a
 * separate card below, matching the other Metrics sub-tabs' layout).
 */
export function PartsPressureSummary({ data, windowMinutes, isLoading }: SummaryProps): ReactElement {
  const diverging = data.filter((r) => r.net_parts_per_min > 0).length;
  const atRisk = data.filter((r) => rowRisk(r) === "danger").length;

  // A table the limit does not apply to has no fill worth ranking.
  const worst = data.reduce<{ ratio: number; table: string; now: string | null } | null>((acc, r) => {
    const { state, reject, worst: parts } = partsThresholds(r);
    if (state === "not_applicable") return acc;
    const ratio = reject > 0 ? parts / reject : 0;
    return !acc || ratio > acc.ratio ? { ratio, table: `${r.database}.${r.table}`, now: stateNow(state) } : acc;
  }, null);
  const soonest = data
    .filter((r) => r.net_parts_per_min > 0 && r.eta_minutes >= 0)
    .reduce<{ eta: number; table: string } | null>(
      (acc, r) => (!acc || r.eta_minutes < acc.eta ? { eta: r.eta_minutes, table: `${r.database}.${r.table}` } : acc),
      null,
    );
  const netTotal = data.reduce((s, r) => s + r.net_parts_per_min, 0);

  return (
    <div className="flex flex-col gap-5 p-6">
      <div className="flex items-center gap-3">
        <span className="grid h-9 w-9 place-items-center rounded-xs border border-ink-500 bg-ink-200 text-paper-muted">
          <FileStack className="h-4 w-4" aria-hidden />
        </span>
        <div className="flex flex-col gap-0.5">
          <h3 className="text-[14px] font-semibold tracking-tight text-paper">Parts pressure</h3>
          <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-paper-faint">
            Insert vs merge race · rate over last {windowMinutes}m
          </p>
        </div>
      </div>

      {isLoading && data.length === 0 ? (
        <div className="grid grid-cols-2 gap-px md:grid-cols-3 lg:grid-cols-6">
          {[...Array(6)].map((_, i) => (
            <div key={i} className="h-20 animate-pulse rounded-xs bg-ink-300" />
          ))}
        </div>
      ) : data.length === 0 ? (
        <p className="text-[12px] text-paper-muted">No MergeTree parts to summarize.</p>
      ) : (
        <div className="grid grid-cols-2 border-l border-t border-ink-500 md:grid-cols-3 lg:grid-cols-6">
          <StatCard label="Tables" icon={Database} value={String(data.length)} sub="tracked" tone="ok" />
          <StatCard
            label="Diverging"
            icon={TrendingUp}
            value={String(diverging)}
            sub="net parts rising"
            tone={diverging > 0 ? "warn" : "ok"}
          />
          <StatCard
            label="At risk"
            icon={AlertTriangle}
            value={String(atRisk)}
            sub="ETA under 3h"
            tone={atRisk > 0 ? "danger" : "ok"}
          />
          <StatCard
            label="Worst fill"
            icon={Gauge}
            value={worst ? `${Math.round(worst.ratio * 100)}%` : "—"}
            sub={worst ? (worst.now ? `${worst.table} · ${worst.now}` : worst.table) : "no tables"}
            tone={worst && worst.ratio >= 1 ? "danger" : worst && worst.ratio >= PARTS_WARN_RATIO ? "warn" : "ok"}
          />
          <StatCard
            label="Soonest ETA"
            icon={Timer}
            value={soonest ? formatEta(soonest.eta) : "—"}
            sub={soonest ? soonest.table : "all converging"}
            tone={soonest && soonest.eta < ETA_DANGER_MIN ? "danger" : soonest ? "warn" : "ok"}
          />
          <StatCard
            label="Net parts/min"
            icon={Activity}
            value={`${netTotal > 0 ? "+" : ""}${formatRate(netTotal)}`}
            sub={netTotal > 0 ? "accumulating" : netTotal < 0 ? "merges winning" : "steady"}
            tone={netTotal > 0 ? "warn" : "ok"}
          />
        </div>
      )}
    </div>
  );
}

/**
 * Per-table parts pressure detail — its own standalone card. Worst partitions
 * sort to the top; rows turn amber approaching parts_to_throw_insert and red
 * when a positive net part rate projects an imminent breach. A row opens to
 * explain itself (insert sizes, writers, what the limit means); several can be
 * open at once and stay open across a refresh.
 */
export function PartsPressureTable({ data, isLoading, error }: TableProps): ReactElement {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback((key: string): void => {
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  return (
    <div className="flex flex-col gap-3 p-4">
      <div className="flex items-end justify-between gap-3 px-1">
        <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-paper-faint">
          Per-table detail
        </span>
        <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-paper-faint">
          {data.length} tables
        </span>
      </div>

      {isLoading && data.length === 0 ? (
        <div className="space-y-1">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="h-9 w-full animate-pulse rounded-xs bg-ink-300" />
          ))}
        </div>
      ) : error ? (
        <p className="text-[12px] text-paper-muted">Couldn't load parts pressure — {error.message}</p>
      ) : data.length === 0 ? (
        <p className="text-[12px] text-paper-muted">
          No MergeTree parts found, or part activity is unavailable on this server.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-[12px]">
            <thead>
              <tr className="border-b border-ink-500">
                <th className="pb-2 pr-3 text-left font-mono text-[10px] uppercase tracking-[0.14em] text-paper-faint">
                  Table
                </th>
                <th className="pb-2 pr-3 text-left font-mono text-[10px] uppercase tracking-[0.14em] text-brand">
                  Worst partition
                </th>
                <th className="pb-2 pr-3 text-right font-mono text-[10px] uppercase tracking-[0.14em] text-paper-faint">
                  Active parts
                </th>
                <th
                  className="pb-2 pr-3 text-right font-mono text-[10px] uppercase tracking-[0.14em] text-paper-faint"
                  title="New parts written by inserts per minute"
                >
                  Insert/min
                </th>
                <th
                  className="pb-2 pr-3 text-right font-mono text-[10px] uppercase tracking-[0.14em] text-paper-faint"
                  title="Parts merged away per minute"
                >
                  Merged/min
                </th>
                <th className="pb-2 pr-3 text-right font-mono text-[10px] uppercase tracking-[0.14em] text-paper-faint">
                  Net/min
                </th>
                <th className="pb-2 text-right font-mono text-[10px] uppercase tracking-[0.14em] text-paper-faint">
                  ETA to limit
                </th>
              </tr>
            </thead>
            <tbody>
              {data.map((row) => {
                const key = `${row.database}.${row.table}`;
                return <PartsRow key={key} row={row} rowKey={key} isOpen={open.has(key)} onToggle={toggle} />;
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/**
 * KPI tile mirroring the Metrics-tab StatCard (label + icon row, big value,
 * subtitle) with a tone color for at-risk/diverging signals. The border-b/r
 * pairs with the grid's border-l/t to draw clean editorial gridlines.
 */
function StatCard({
  label,
  icon: Icon,
  value,
  sub,
  tone,
}: {
  label: string;
  icon: ElementType;
  value: string;
  sub: string;
  tone: "danger" | "warn" | "ok";
}) {
  const valueColor = tone === "danger" ? "text-red-400" : tone === "warn" ? "text-amber-500" : "text-paper";
  return (
    <div className="flex flex-col gap-2 border-b border-r border-ink-500 px-5 py-4">
      <div className="flex items-center justify-between">
        <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-paper-faint">{label}</span>
        <Icon className="h-3.5 w-3.5 text-paper-dim" aria-hidden />
      </div>
      <span className={cn("font-mono text-[20px] font-semibold leading-none tabular-nums", valueColor)}>
        {value}
      </span>
      <span className="truncate font-mono text-[10px] uppercase tracking-[0.14em] text-paper-faint" title={sub}>
        {sub}
      </span>
    </div>
  );
}

interface PartsRowProps {
  row: PartsPressureRow;
  rowKey: string;
  isOpen: boolean;
  onToggle: (key: string) => void;
}

const CHIP_TONES = {
  warn: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  danger: "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300",
} as const;

function PartsRow({ row, rowKey, isOpen, onToggle }: PartsRowProps): ReactElement {
  const detailId = useId();
  const risk = rowRisk(row);
  const thresholds = partsThresholds(row);
  const chip = stateChip(thresholds.state);
  const notApplicable = thresholds.state === "not_applicable";
  const barColor = notApplicable
    ? "bg-paper-faint"
    : risk === "danger"
      ? "bg-red-500"
      : risk === "warn"
        ? "bg-amber-500"
        : "bg-brand";
  const netColor =
    row.net_parts_per_min > 0
      ? "text-red-400"
      : row.net_parts_per_min < 0
        ? "text-emerald-400"
        : "text-paper-muted";

  return (
    <Fragment>
      <tr
        className={cn(
          "cursor-pointer border-b border-ink-500/60 transition-colors hover:bg-ink-200/60",
          isOpen && "bg-ink-200/40",
        )}
        onClick={() => onToggle(rowKey)}
      >
        <td className="py-1.5 pr-3 font-mono text-[11px] text-paper whitespace-nowrap">
          {/* The button carries the keyboard and screen-reader behaviour; the row click is a larger target for the same action. */}
          <button
            type="button"
            aria-expanded={isOpen}
            aria-controls={detailId}
            aria-label={`${isOpen ? "Hide" : "Show"} why for ${rowKey}`}
            onClick={(event) => {
              event.stopPropagation();
              onToggle(rowKey);
            }}
            className="inline-flex items-center gap-1.5 rounded-xs text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-brand"
          >
            <ChevronRight
              className={cn("h-3 w-3 shrink-0 text-paper-dim transition-transform", isOpen && "rotate-90")}
              aria-hidden
            />
            <span>
              <span className="text-paper-muted">{row.database}.</span>
              {row.table}
            </span>
          </button>
        </td>
        <td className="py-1.5 pr-3 min-w-[220px]">
          <div className="flex items-center gap-2">
            <div className="relative h-1.5 flex-1 rounded-full bg-ink-300">
              <div className={cn("h-full rounded-full", barColor)} style={{ width: `${thresholds.fill * 100}%` }} />
              {thresholds.delayMark !== null && !notApplicable && (
                <span
                  data-testid="delay-marker"
                  className="absolute -top-1 h-3.5 w-px bg-paper-muted"
                  style={{ left: `${thresholds.delayMark * 100}%` }}
                  aria-hidden
                />
              )}
            </div>
            <span className="font-mono text-[11px] text-paper-muted whitespace-nowrap">
              {formatCompactNumber(row.max_parts_in_partition)}/{formatCompactNumber(row.parts_threshold)}
            </span>
            {chip && (
              <span
                className={cn(
                  "inline-flex items-center rounded-xs border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.14em]",
                  CHIP_TONES[chip.tone],
                )}
              >
                {chip.label}
              </span>
            )}
          </div>
          <div className="mt-1 font-mono text-[10px] text-paper-faint whitespace-nowrap">{thresholdCaption(thresholds)}</div>
        </td>
        <td className="py-1.5 pr-3 text-right font-mono text-[11px] text-paper-muted">
          {formatCompactNumber(row.active_parts)}
        </td>
        <td className="py-1.5 pr-3 text-right font-mono text-[11px] text-paper-muted">
          {formatRate(row.insert_parts_per_min)}
        </td>
        <td className="py-1.5 pr-3 text-right font-mono text-[11px] text-paper-muted">
          {formatRate(row.merge_parts_per_min)}
        </td>
        <td className={cn("py-1.5 pr-3 text-right font-mono text-[11px]", netColor)}>
          {row.net_parts_per_min > 0 ? "+" : ""}
          {formatRate(row.net_parts_per_min)}
        </td>
        <td
          className={cn(
            "py-1.5 text-right font-mono text-[11px]",
            risk === "danger" ? "text-red-400 font-semibold" : "text-paper-muted",
          )}
        >
          {formatEta(row.eta_minutes)}
        </td>
      </tr>
      {isOpen && (
        <tr id={detailId} className="border-b border-ink-500/60">
          <td colSpan={7} className="p-0">
            <PartsPressureDetail row={row} />
          </td>
        </tr>
      )}
    </Fragment>
  );
}
