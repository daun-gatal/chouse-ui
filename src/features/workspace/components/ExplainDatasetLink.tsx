import type { ReactElement } from "react";
import { Link } from "react-router";

import { dataPaths } from "@/features/observe/paths";
import { RBAC_PERMISSIONS, useRbacStore } from "@/stores";
import type { ExplainPlanNode } from "@/types/explain";

export interface ReadTable {
  database: string;
  table: string;
}

/**
 * The table a plan node reads, when the node says so unambiguously.
 * `ReadFromMergeTree` carries it as `Description: "db.table"`. A description
 * with no dot, or with more than one (a name that itself holds a dot), cannot
 * be split with certainty, so it resolves to nothing rather than to a guess.
 */
export function readTableOf(type: string, details: ExplainPlanNode): ReadTable | null {
  if (type !== "ReadFromMergeTree") return null;
  const description = details["Description"];
  if (typeof description !== "string") return null;
  const parts = description.trim().split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1] || /\s/.test(description.trim())) return null;
  return { database: parts[0], table: parts[1] };
}

/**
 * Under a read node's index filtering: the way to that table's Datasets page,
 * which lists the columns queries filter on next to the sorting key. Shown
 * only to someone who may open that page, and only for a table the node names.
 */
export function ExplainDatasetLink({ type, details }: { type: string; details: ExplainPlanNode }): ReactElement | null {
  const canView = useRbacStore((s) => s.hasPermission(RBAC_PERMISSIONS.OBSERVE_VIEW));
  const target = readTableOf(type, details);
  if (!canView || !target) return null;
  return (
    <Link
      to={dataPaths.dataset(target.database, target.table)}
      target="_blank"
      rel="noreferrer"
      // React Flow drags and pans from anywhere inside a node unless told otherwise.
      className="nodrag nopan mt-2 block text-[10px] leading-tight text-paper-muted underline-offset-2 hover:text-brand hover:underline"
    >
      What do queries on this table filter on? <span className="font-mono">{target.database}.{target.table}</span> in Datasets ↗
    </Link>
  );
}
