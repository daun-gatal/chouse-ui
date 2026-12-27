/**
 * Monitoring › Cluster › Mutations table. A mutation is marked failing only
 * while its failure is current, the mutations of a table stuck behind one part
 * are tied together, and the one to act on opens to its evidence and, for a
 * person who may propose fixes, a kill proposal through the remediation flow.
 */

import { Fragment, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";

import { isTerminal, type RemediationAction } from "@/api/remediation";
import { Button } from "@/components/ui/button";
import { useRemediationActions } from "@/features/observe/hooks";
import { ActionList, ProposeActionDialog, type ProposeDraft } from "@/features/observe/RemediationPanel";
import { useMutationFailedAttempts, type MutationRow } from "@/hooks/useMonitoringTimeline";
import { cn } from "@/lib/utils";
import { RBAC_PERMISSIONS, useRbacStore } from "@/stores";
import { isFailingState, isPlainIdentifier, mutationKey, mutationState, shortMutationId, type MutationGroupInfo, type MutationState } from "./clusterMutations";

const HEADERS = ["Status", "Database", "Table", "Command", "Progress", "Parts left", "Created", "Last failure"];

const STATE_CHIP: Record<MutationState, { label: string; tone: string }> = {
  active: { label: "Active", tone: "border-amber-500/40 text-amber-300" },
  done: { label: "Done", tone: "border-emerald-500/40 text-emerald-300" },
  failing: { label: "Failing", tone: "border-red-500/40 text-red-300" },
  failing_hidden: { label: "Failing · reason hidden", tone: "border-red-500/40 text-red-300" },
  killed: { label: "Killed", tone: "border-paper-faint/40 text-paper-faint" },
};

const GROUP_TONE = "border-paper-faint/40 text-paper-muted";

/** A kill is proposed on its own, not from an incident or a notebook. */
const NO_INCIDENT = {};

const REMEDIATION_PERMISSIONS = [RBAC_PERMISSIONS.REMEDIATION_PROPOSE, RBAC_PERMISSIONS.REMEDIATION_APPROVE, RBAC_PERMISSIONS.REMEDIATION_APPROVE_HIGH];

function Chip({ tone, children }: { tone: string; children: ReactNode }): ReactElement {
  return <span className={cn("rounded-xs border px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.14em]", tone)}>{children}</span>;
}

function Evidence({ source, children }: { source: string; children: ReactNode }): ReactElement {
  return (
    <li className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-1.5">
      <span className="text-[12px] text-paper">{children}</span>
      <span className="font-mono text-[10px] tracking-[0.14em] text-paper-faint">{source}</span>
    </li>
  );
}

function isKillOf(action: RemediationAction, mutation: MutationRow): boolean {
  return (
    action.type === "kill_mutation"
    && !isTerminal(action.status)
    && action.params.database === mutation.database
    && action.params.table === mutation.table
    && action.params.mutationId === mutation.mutation_id
  );
}

/** The kill proposal for one mutation: the open one if there is one, otherwise the way to propose it. */
function KillProposal({ mutation, rationale }: { mutation: MutationRow; rationale: string }): ReactElement | null {
  const { hasPermission, hasAnyPermission } = useRbacStore();
  const canPropose = hasPermission(RBAC_PERMISSIONS.REMEDIATION_PROPOSE);
  const canSee = hasAnyPermission(REMEDIATION_PERMISSIONS);
  const actions = useRemediationActions({}, canSee);
  const [open, setOpen] = useState(false);
  const draft = useMemo<ProposeDraft>(
    () => ({ type: "kill_mutation", params: { database: mutation.database, table: mutation.table, mutationId: mutation.mutation_id }, rationale }),
    [mutation.database, mutation.table, mutation.mutation_id, rationale]
  );

  if (!canSee) return null;
  const proposed = (actions.data ?? []).filter((a) => isKillOf(a, mutation));
  if (proposed.length > 0) return <ActionList actions={proposed} />;
  if (!canPropose) return null;
  if (!isPlainIdentifier(mutation.database) || !isPlainIdentifier(mutation.table)) {
    return <p className="text-[11px] text-paper-faint">The fix catalog only takes plain database and table names; kill this one with KILL MUTATION yourself.</p>;
  }
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button variant="outline" className="h-8 rounded-xs text-[11px]" onClick={() => setOpen(true)}>Propose kill</Button>
      <p className="text-[11px] text-paper-faint">Runs only after approval. Parts already rewritten stay rewritten.</p>
      <ProposeActionDialog open={open} onOpenChange={setOpen} draft={draft} context={NO_INCIDENT} />
    </div>
  );
}

function attemptsText(count: number): string {
  return `${count.toLocaleString()} failed ${count === 1 ? "attempt" : "attempts"} on that part in the last hour`;
}

/** Why a mutation is the one to act on, each line with where it comes from. Mounted on expand, so its part_log read is lazy. */
export function MutationDetail({ mutation, group }: { mutation: MutationRow; group?: MutationGroupInfo }): ReactElement {
  const part = mutation.latest_failed_part;
  const attempts = useMutationFailedAttempts({ database: mutation.database, table: mutation.table, part }, { enabled: part !== "" });
  const id = shortMutationId(mutation.mutation_id);
  const target = `${mutation.database}.${mutation.table}`;
  const reason = mutation.latest_fail_reason;
  const rationale = [
    group ? `Oldest of ${group.size} unfinished mutations of ${target} that fail on part ${part}.` : `Unfinished mutation of ${target} that keeps failing${part ? ` on part ${part}` : ""}.`,
    reason.slice(0, 300),
  ].filter(Boolean).join(" ");

  return (
    <div className="max-w-3xl space-y-3 pl-[26px]">
      <ul className="divide-y divide-ink-500/60 rounded-xs border border-ink-500 bg-ink-100 px-3">
        {group ? (
          <>
            <Evidence source="system.mutations">All {group.size} name part <span className="font-mono">{part}</span>{group.sameReason && reason ? " and the same error" : ""}</Evidence>
            <Evidence source="create_time">Oldest unfinished is <span className="font-mono">{id}</span></Evidence>
          </>
        ) : part ? (
          <Evidence source="system.mutations">Fails on part <span className="font-mono">{part}</span>; no other mutation of this table names it</Evidence>
        ) : (
          <Evidence source="system.mutations">Failed at {mutation.latest_fail_time}; the part is not reported</Evidence>
        )}
        <Evidence source="system.part_log">
          {part === "" || attempts.isError ? "Attempt count unavailable" : attempts.data === undefined ? "Counting failed attempts…" : attemptsText(attempts.data)}
        </Evidence>
      </ul>
      {reason ? (
        <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded-xs bg-ink-300 p-2 font-mono text-[10px] text-paper">{reason}</pre>
      ) : (
        <p className="text-[11px] text-paper-muted">ClickHouse hides the failure reason from a role without SELECT on this table.</p>
      )}
      <p className="text-[12px] leading-[1.6] text-paper-muted">
        {group
          ? "ClickHouse writes the first mutation's failure onto the ones queued behind it, so each row's error is not its own. Start with the oldest."
          : "ClickHouse keeps retrying a failed mutation until its cause is fixed or the mutation is killed."}
      </p>
      <KillProposal mutation={mutation} rationale={rationale} />
    </div>
  );
}

interface MutationsTableProps {
  rows: MutationRow[];
  /** Groups over every loaded mutation, not just this page (`groupFailingMutations`). */
  groups: Map<string, MutationGroupInfo>;
}

export function MutationsTable({ rows, groups }: MutationsTableProps): ReactElement {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

  const toggle = (key: string): void => {
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

  return (
    <table className="w-full text-[12px]">
      <thead className="sticky top-0 z-10 bg-ink-200/90 backdrop-blur">
        <tr className="border-b border-ink-500">
          {HEADERS.map((h, i) => (
            <th
              key={h}
              className={cn(
                "px-3 py-2 font-mono text-[10px] uppercase tracking-[0.14em] text-paper-faint",
                i === 5 ? "text-right" : "text-left"
              )}
            >
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((m, i) => {
          const key = mutationKey(m);
          const state = mutationState(m);
          const failing = isFailingState(state);
          const group = groups.get(key);
          // The ones queued behind carry the oldest one's error; only the cause opens.
          const expandable = failing && group?.role !== "behind";
          const open = expandable && expanded.has(key);
          const detailId = `mutation-detail-${i}`;
          // Best-effort progress: 1 − remaining/total. Only meaningful while
          // running (done rows render full; no denominator → no bar).
          const pct =
            m.is_done
              ? 1
              : m.total_parts > 0
                ? Math.min(1, Math.max(0, 1 - m.parts_to_do / m.total_parts))
                : null;
          return (
            <Fragment key={`${key}-${i}`}>
              <tr className="border-b border-ink-500/60 transition-colors hover:bg-ink-200/60">
                <td className="px-3 py-1.5">
                  <div className="flex items-center gap-1.5 whitespace-nowrap">
                    {/* Every row keeps the toggle's width, so chips line up whether or not a row opens. */}
                    {expandable ? (
                      <button
                        type="button"
                        aria-expanded={open}
                        aria-controls={open ? detailId : undefined}
                        aria-label={`Why ${shortMutationId(m.mutation_id)} is failing`}
                        onClick={() => toggle(key)}
                        className="grid h-5 w-5 shrink-0 place-items-center rounded-xs text-paper-faint transition-colors hover:bg-ink-300 hover:text-paper focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand"
                      >
                        <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-90")} aria-hidden />
                      </button>
                    ) : (
                      <span className="h-5 w-5 shrink-0" aria-hidden />
                    )}
                    <Chip tone={STATE_CHIP[state].tone}>{STATE_CHIP[state].label}</Chip>
                    {failing && group && (
                      <Chip tone={GROUP_TONE}>
                        {group.role === "oldest" ? `Oldest of ${group.size}` : `Behind ${shortMutationId(group.oldestId)}`}
                      </Chip>
                    )}
                  </div>
                </td>
                <td className="px-3 py-1.5 font-mono text-paper-muted">{m.database}</td>
                <td className="px-3 py-1.5 text-paper">{m.table}</td>
                <td
                  className="max-w-[420px] truncate px-3 py-1.5 font-mono text-paper"
                  title={m.command}
                >
                  {m.command}
                </td>
                <td className="px-3 py-1.5">
                  {pct === null ? (
                    <span className="font-mono text-paper-faint">—</span>
                  ) : (
                    <div className="flex items-center gap-2 min-w-[120px]">
                      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-ink-300">
                        <div
                          className={cn(
                            "h-full rounded-full",
                            failing ? "bg-red-500" : m.is_done ? "bg-emerald-500" : "bg-brand"
                          )}
                          style={{ width: `${pct * 100}%` }}
                        />
                      </div>
                      <span className="font-mono text-[11px] text-paper-muted tabular-nums">
                        {Math.round(pct * 100)}%
                      </span>
                    </div>
                  )}
                </td>
                <td className="px-3 py-1.5 text-right font-mono text-paper">
                  {m.parts_to_do.toLocaleString()}
                </td>
                <td className="px-3 py-1.5 font-mono text-paper-muted whitespace-nowrap">
                  {m.create_time}
                </td>
                <td
                  className={cn("max-w-[260px] truncate px-3 py-1.5 font-mono", failing ? "text-red-300" : "text-paper-faint")}
                  title={m.latest_fail_reason}
                >
                  {m.latest_fail_reason || (state === "failing_hidden" ? "Hidden without SELECT on the table" : "—")}
                </td>
              </tr>
              {open && (
                <tr id={detailId} className="border-b border-ink-500/60 bg-ink-200/30">
                  <td colSpan={HEADERS.length} className="px-3 py-3">
                    <MutationDetail mutation={m} group={group} />
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}
