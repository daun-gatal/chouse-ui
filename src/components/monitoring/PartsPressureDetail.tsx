import type { ReactElement, ReactNode } from "react";
import { Link } from "react-router";

import type { PartsPressureRow } from "@/api/metrics";
import { dataPaths } from "@/features/observe/paths";
import { useInsertSizes, useTableWriters } from "@/hooks/usePartsPressureDetail";
import { cn, formatCompactNumber } from "@/lib/utils";

import { insertSizeBuckets, insertSizesUnavailable, limitSentence, partsThresholds } from "./partsPressureView";

interface DetailProps {
  row: PartsPressureRow;
}

function Block({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }): ReactElement {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <div className="flex items-baseline justify-between gap-3">
        <h4 className="font-mono text-[10px] uppercase tracking-[0.18em] text-paper-faint">{title}</h4>
        {action}
      </div>
      {children}
    </section>
  );
}

function Lines({ count }: { count: number }): ReactElement {
  return (
    <div className="space-y-1" role="status" aria-label="Loading">
      {[...Array(count)].map((_, i) => (
        <div key={i} className="h-5 w-full animate-pulse rounded-xs bg-ink-300" />
      ))}
    </div>
  );
}

/** Inserts into the table over the last 24 h, by rows written (system.part_log). */
function InsertSizesBlock({ database, table }: { database: string; table: string }): ReactElement {
  const { data, isLoading, error } = useInsertSizes(database, table);

  let body: ReactElement;
  if (isLoading) {
    body = <Lines count={3} />;
  } else if (error) {
    body = <p className="text-[12px] text-paper-muted">Couldn't load insert sizes — {error.message}</p>;
  } else if (!data) {
    body = <p className="text-[12px] text-paper-muted">No data.</p>;
  } else if (!data.available) {
    body = <p className="text-[12px] text-paper-muted">{insertSizesUnavailable(data.reason)}</p>;
  } else if (data.inserts === 0) {
    body = <p className="text-[12px] text-paper-muted">No inserts into this table in the last {data.hours} h.</p>;
  } else {
    body = (
      <div className="flex flex-col gap-1.5">
        {insertSizeBuckets(data).map((bucket) => (
          <div key={bucket.key} className="flex items-center gap-2">
            <span className="w-[112px] shrink-0 font-mono text-[11px] text-paper-muted">{bucket.label}</span>
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-ink-300">
              <div
                className={cn("h-full rounded-full", bucket.key === "small" ? "bg-amber-500" : "bg-brand")}
                style={{ width: `${bucket.share * 100}%` }}
              />
            </div>
            <span className="w-[92px] shrink-0 text-right font-mono text-[11px] tabular-nums text-paper">
              {formatCompactNumber(bucket.count)}
              <span className="text-paper-faint"> · {Math.round(bucket.share * 100)}%</span>
            </span>
          </div>
        ))}
        <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-paper-faint">
          {formatCompactNumber(data.inserts)} inserts · median {formatCompactNumber(data.median_rows)} rows
          {data.truncated ? " · first inserts read only" : ""}
        </p>
      </div>
    );
  }

  return <Block title={`Insert sizes · last ${data?.hours ?? 24} h`}>{body}</Block>;
}

/**
 * The Data › Pipelines writer rows for this table. Renders nothing without
 * `observe:view`, when the list cannot be read, or when no writer is recorded:
 * the rest of the detail stands on its own.
 */
function WritersBlock({ database, table }: { database: string; table: string }): ReactElement | null {
  const { allowed, writers, isLoading, isError } = useTableWriters(database, table);
  if (!allowed || isError) return null;
  if (!isLoading && writers.length === 0) return null;

  return (
    <Block
      title="Who writes it"
      action={
        <Link to={dataPaths.pipelines()} className="text-[11px] text-brand hover:underline">
          Data › Pipelines
        </Link>
      }
    >
      {isLoading ? (
        <Lines count={2} />
      ) : (
        <table className="w-full text-[12px]">
          <thead>
            <tr className="border-b border-ink-500">
              {["Client", "User"].map((head) => (
                <th key={head} className="pb-1.5 pr-3 text-left font-mono text-[10px] uppercase tracking-[0.14em] text-paper-faint">
                  {head}
                </th>
              ))}
              {["Inserts/min", "Median rows"].map((head) => (
                <th key={head} className="pb-1.5 pr-3 text-right font-mono text-[10px] uppercase tracking-[0.14em] text-paper-faint">
                  {head}
                </th>
              ))}
              <th className="pb-1.5">
                <span className="sr-only">Flag</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {writers.map((writer) => (
              <tr key={writer.id} className="border-b border-ink-500/60">
                <td className="py-1.5 pr-3 font-mono text-[11px] text-paper">{writer.client}</td>
                <td className="py-1.5 pr-3 font-mono text-[11px] text-paper-muted">{writer.user || "—"}</td>
                <td className="py-1.5 pr-3 text-right font-mono text-[11px] tabular-nums text-paper-muted">
                  {writer.insertsPerMinute === null ? "—" : formatCompactNumber(writer.insertsPerMinute)}
                </td>
                <td className="py-1.5 pr-3 text-right font-mono text-[11px] tabular-nums text-paper-muted">
                  {writer.medianRows === null ? "—" : formatCompactNumber(Math.round(writer.medianRows))}
                </td>
                <td className="py-1.5 text-right">
                  {writer.inefficient && (
                    <span
                      className="inline-flex items-center rounded-xs border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.14em] text-amber-700 dark:text-amber-300"
                      title={writer.reason ?? undefined}
                    >
                      Inefficient
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Block>
  );
}

/**
 * The "why" behind one parts-pressure row: how large the table's inserts are,
 * who sends them, and what its limit means in its own numbers. Mounted only
 * while the row is open, so a closed row costs no request.
 */
export function PartsPressureDetail({ row }: DetailProps): ReactElement {
  return (
    <div className="grid gap-6 bg-ink-200/40 px-4 py-4 lg:grid-cols-3">
      <InsertSizesBlock database={row.database} table={row.table} />
      <WritersBlock database={row.database} table={row.table} />
      <Block title="What the limit means here">
        <p className="text-[12px] leading-relaxed text-paper-muted">{limitSentence(partsThresholds(row))}</p>
      </Block>
    </div>
  );
}
