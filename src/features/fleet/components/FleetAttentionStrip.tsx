/**
 * FleetAttentionStrip — "Needs attention" at the top of /fleet.
 *
 * The cards below answer "how is each node"; this answers "what should I look
 * at first" across all of them: open incidents, failed scheduled jobs,
 * unreachable nodes, replication and parts trouble. It is the briefing Chobi's
 * Now tab shows, read from the fleet route so it works without AI. The server
 * decides what the viewer may see; this only orders and links it.
 */

import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, ArrowUpRight, CircleAlert, RefreshCw, ShieldCheck } from "lucide-react";

import { ApiError } from "@/api/client";
import type { Briefing, BriefingItem } from "@/api/chobi";
import { fetchFleetBriefing } from "@/api/fleet";
import { itemPath } from "@/features/buddy/NowTab";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores";

/** Rows shown before "View all". */
const COLLAPSED_ROWS = 5;
const REFRESH_MS = 60_000;

export const fleetBriefingQueryKey = ["fleet", "briefing"] as const;

export interface AttentionRow {
  item: BriefingItem;
  connectionId: string;
  connectionName: string;
}

const SEVERITY = {
  bad: {
    label: "Problem",
    icon: CircleAlert,
    chip: "border-red-300 bg-red-50 text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300",
  },
  warn: {
    label: "Warning",
    icon: AlertTriangle,
    chip: "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300",
  },
} as const;

/**
 * What needs attention, worst first. Notes (a running watch, a stale snapshot
 * the page already has a banner for) are not attention, and approvals belong
 * to no connection, so neither is listed here.
 */
export function attentionRows(briefing: Briefing): AttentionRow[] {
  const rows: AttentionRow[] = [];
  for (const connection of briefing.connections) {
    for (const item of connection.items) {
      if (item.severity !== "info") rows.push({ item, connectionId: connection.id, connectionName: connection.name });
    }
  }
  const rank = (row: AttentionRow): number => (row.item.severity === "bad" ? 0 : 1);
  return rows.sort((a, b) => rank(a) - rank(b) || (b.item.at ?? 0) - (a.item.at ?? 0) || a.connectionName.localeCompare(b.connectionName));
}

/** Where the item comes from, for the mono line under its title. */
export function itemSource(item: BriefingItem): string {
  if (item.ref?.type === "monitoring") return item.ref.view === "cluster" ? "Replication" : "Parts pressure";
  if (item.kind === "incident") return "Incident";
  if (item.kind === "schedule") return "Scheduled query";
  return "Fleet";
}

/** The page that owns an item; null when that page is this one. */
function ownerPath(item: BriefingItem): string | null {
  const path = itemPath(item);
  return path === "/fleet" ? null : path;
}

export default function FleetAttentionStrip(): React.JSX.Element | null {
  const navigate = useNavigate();
  const activeConnectionId = useAuthStore((s) => s.activeConnectionId);
  const [expanded, setExpanded] = useState(false);
  const query = useQuery({
    queryKey: fleetBriefingQueryKey,
    queryFn: () => fetchFleetBriefing(),
    staleTime: 25_000,
    refetchInterval: REFRESH_MS,
    refetchIntervalInBackground: false,
    retry: false,
  });
  const rows = useMemo(() => (query.data ? attentionRows(query.data) : []), [query.data]);

  const open = (row: AttentionRow): void => {
    const path = ownerPath(row.item);
    if (!path) return;
    if (row.connectionId !== activeConnectionId) {
      useAuthStore.getState().setActiveConnection(row.connectionId, row.connectionName);
      toast.success(`Switched to connection: ${row.connectionName}`);
    }
    navigate(path);
  };

  if (!query.data) {
    // Not allowed to read it: the strip is not part of this viewer's page.
    if (query.error instanceof ApiError && query.error.statusCode === 403) return null;
    if (query.isError) {
      return (
        <div role="alert" className="mb-4 flex items-center gap-3 rounded-md border border-ink-500 bg-ink-100 px-4 py-2.5">
          <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-paper-faint">Needs attention</span>
          <span className="text-[12px] text-paper-muted">Could not load.</span>
          <button
            type="button"
            onClick={() => void query.refetch()}
            disabled={query.isFetching}
            className="ml-auto inline-flex h-7 items-center gap-1.5 rounded-xs border border-ink-500 bg-ink-100 px-2.5 font-mono text-[10px] uppercase tracking-[0.14em] text-paper transition-colors hover:border-ink-700 hover:bg-ink-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50"
          >
            <RefreshCw className={cn("h-3 w-3", query.isFetching && "motion-safe:animate-spin")} aria-hidden />
            Retry
          </button>
        </div>
      );
    }
    return (
      <div role="status" aria-label="Loading what needs attention" className="mb-4 flex items-center gap-3 rounded-md border border-ink-500 bg-ink-100 px-4 py-3 motion-safe:animate-pulse">
        <span className="h-4 w-16 shrink-0 rounded-xs bg-ink-300" />
        <span className="h-3 w-1/3 rounded-xs bg-ink-300" />
        <span className="ml-auto h-3 w-12 rounded-xs bg-ink-200" />
      </div>
    );
  }

  const note = query.data.unavailable.length > 0 ? `Not included: ${query.data.unavailable.join(", ")}.` : null;

  if (rows.length === 0) {
    return (
      <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-emerald-300 bg-emerald-50 px-4 py-2.5 text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300" data-testid="fleet-attention-clear">
        <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden />
        <span className="text-[12px]">All clear — nothing needs attention.</span>
        {note && <span className="text-[10px] opacity-80">{note}</span>}
      </div>
    );
  }

  const shown = expanded ? rows : rows.slice(0, COLLAPSED_ROWS);

  return (
    <section aria-label="Needs attention" className="mb-4 overflow-hidden rounded-md border border-ink-500 bg-ink-100">
      <div className="flex items-center justify-between gap-3 border-b border-ink-500 px-4 py-2.5">
        <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-paper-faint">
          Needs attention · <span className="tabular-nums text-paper">{rows.length}</span>
        </span>
        {rows.length > COLLAPSED_ROWS && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            className="font-mono text-[10px] uppercase tracking-[0.14em] text-paper-muted transition-colors hover:text-paper focus:outline-none focus-visible:ring-2 focus-visible:ring-brand"
          >
            {expanded ? "Show fewer" : "View all"}
          </button>
        )}
      </div>
      <ul className="divide-y divide-ink-500">
        {shown.map((row) => <Row key={`${row.connectionId}:${row.item.key}`} row={row} onOpen={open} />)}
      </ul>
      {note && <p className="border-t border-ink-500 px-4 py-2 text-[10px] text-paper-faint">{note}</p>}
    </section>
  );
}

function Row({ row, onOpen }: { row: AttentionRow; onOpen: (row: AttentionRow) => void }): React.JSX.Element {
  const { item } = row;
  const severity = SEVERITY[item.severity === "bad" ? "bad" : "warn"];
  const Icon = severity.icon;
  return (
    <li className="flex items-start gap-3 px-4 py-2.5">
      <span className={cn("mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-xs border px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.14em]", severity.chip)}>
        <Icon className="h-2.5 w-2.5" aria-hidden />
        {severity.label}
      </span>
      <div className="min-w-0 flex-1">
        <p className="break-words text-[12px] leading-snug text-paper">
          <span className="font-medium">{row.connectionName}</span> — {item.title}
        </p>
        <p className="mt-0.5 truncate font-mono text-[10px] text-paper-dim" title={item.detail ?? undefined}>
          {itemSource(item)}{item.detail ? ` · ${item.detail}` : ""}
        </p>
      </div>
      {ownerPath(item) && (
        <button
          type="button"
          onClick={() => onOpen(row)}
          aria-label={`Open ${item.title} on ${row.connectionName}`}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-xs border border-ink-500 bg-ink-100 px-2.5 font-mono text-[10px] uppercase tracking-[0.14em] text-paper transition-colors hover:border-ink-700 hover:bg-ink-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand"
        >
          Open
          <ArrowUpRight className="h-3 w-3" aria-hidden />
        </button>
      )}
    </li>
  );
}
