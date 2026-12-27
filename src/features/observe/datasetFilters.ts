/**
 * Wording for Data › Datasets › a table › Most-filtered columns: how much of
 * the filtering a column takes, and where it sits in the sorting key. Position
 * is the point: a filter on the second key column prunes far less than one on
 * the first, so "in the key" alone would mislead.
 */

import type { DatasetFilterColumn } from "@/api/observe";
import { formatPercent, type Tone } from "./lib";

export interface KeyPill {
  tone: Tone;
  text: string;
}

const MAX_EXPRESSION = 40;

function shorten(expression: string): string {
  return expression.length > MAX_EXPRESSION ? `${expression.slice(0, MAX_EXPRESSION - 1)}…` : expression;
}

/** 2 → "2nd", 3 → "3rd", 11 → "11th", 21 → "21st". */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  const suffix = ["th", "st", "nd", "rd"][n % 10] ?? "th";
  return `${n}${suffix}`;
}

/** The pill next to a filtered column: its place in the sorting key. */
export function keyPill(filter: DatasetFilterColumn): KeyPill {
  const position = filter.keyPosition ?? null;
  if (position === null) {
    // A server that does not send positions yet still says whether the column is in the key.
    return filter.inSortingKey && filter.keyPosition === undefined ? { tone: "ok", text: "In key" } : { tone: "warn", text: "Not in key" };
  }
  // Whether a filter on the column can use an expression of it depends on the expression, so no verdict.
  if (filter.keyWrapped) return { tone: "muted", text: `In key as ${shorten(filter.keyExpression ?? "an expression")}` };
  if (position === 1) return { tone: "ok", text: "Leads the key" };
  const first = filter.firstKeyExpression ? ` · behind ${shorten(filter.firstKeyExpression)}` : "";
  return { tone: "warn", text: `${ordinal(position)} in key${first}` };
}

/** "ts · 60% of filters": the share is of filter hits across the table's columns, not of reads. */
export function filterShareLabel(filter: DatasetFilterColumn): string {
  return `${filter.column} · ${formatPercent(filter.share)} of filters`;
}
