import type { ReactElement } from "react";
import { Server } from "lucide-react";

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useNodeRead } from "@/hooks/useNodeRead";
import { cn } from "@/lib/utils";

interface NodeReadLabelProps {
  className?: string;
}

/**
 * "Reads ch-1a · 1 of 6 nodes": which ClickHouse node answered this view and
 * how many its cluster lists. Views built on system tables read the connected
 * node only, which is easy to forget on a cluster. Renders nothing for a
 * single node, and nothing while or when the answer is unavailable.
 */
export function NodeReadLabel({ className }: NodeReadLabelProps): ReactElement | null {
  const { data } = useNodeRead();
  if (!data || !data.host || data.nodes <= 1) return null;

  // Its own provider, so the label works wherever it is dropped.
  return (
    <TooltipProvider delayDuration={250}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            tabIndex={0}
            className={cn(
              "inline-flex h-8 items-center gap-1.5 rounded-xs border border-ink-500 bg-ink-100 px-2.5 font-mono text-[11px] text-paper-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-brand",
              className,
            )}
          >
            <Server className="h-3.5 w-3.5 shrink-0 text-paper-dim" aria-hidden />
            <span className="whitespace-nowrap">
              Reads <span className="text-paper">{data.host}</span> · 1 of {data.nodes} nodes
            </span>
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="end" className="max-w-xs text-[12px] leading-relaxed">
          This view reads only the node this connection reached ({data.host})
          {data.cluster ? `, one of ${data.nodes} in cluster ${data.cluster}` : ""}. Parts, merges and logs on the other
          nodes are not included.
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
