# components/monitoring

## Overview
Panels and charts used by the Monitoring pages: query and resource timelines, duration/memory histograms, part-log timeline, parts pressure, connection breakdown, server memory breakdown, top resource-consuming queries, schema inventory, MergeTree projections and skip indexes, a read-only DDL impact simulator, an AI error-diagnosis button, and shared range-picker and pagination controls. Data comes from the hooks in `src/hooks/useMonitoringTimeline.ts` and from `src/api/metrics.ts`.

## Interface
- Charts: `QueryTimelineChart` [QueryTimelineChart.tsx:QueryTimelineChart], `QueryHistogramChart` [QueryHistogramChart.tsx:QueryHistogramChart], `PartLogTimelineChart` [PartLogTimelineChart.tsx:PartLogTimelineChart]
- Panels: `PartsPressureSummary`, `PartsPressureTable` [PartsPressurePanel.tsx:PartsPressureTable] with its row detail `PartsPressureDetail` [PartsPressureDetail.tsx:PartsPressureDetail] and the pure reading of a row (`partsThresholds`, `rowRisk`, `stateChip`, `stateNow`, `thresholdCaption`, `limitSentence`, `insertSizeBuckets`) [partsPressureView.ts:partsThresholds], `ConnectionBreakdownPanel` (default) [ConnectionBreakdownPanel.tsx:ConnectionBreakdownPanel], `ServerMemoryBreakdown` [ServerMemoryBreakdown.tsx:ServerMemoryBreakdown], `TopResourceQueriesPanel` [TopResourceQueriesPanel.tsx:TopResourceQueriesPanel], `SchemaInventory` (default) [SchemaInventory.tsx:SchemaInventory], `ProjectionsView`, `SkipIndexesView` [MergeTreeObjects.tsx:ProjectionsView]
- Tools: `DdlSimulator` [DdlSimulator.tsx:DdlSimulator], `AiDiagnoseButton` / `DiagnosisView` (prop `runDiagnosis(modelId?, signal?)`) [AiDiagnoseButton.tsx:AiDiagnoseButton]
- Controls: `RangePickerDrilldown` [RangePickerDrilldown.tsx:RangePickerDrilldown], `PaginationBar` [PaginationBar.tsx:PaginationBar]
- `NodeReadLabel` (named export, no required props; optional `className`): "Reads ch-1a · 1 of 6 nodes" with a tooltip, for any view that reads only the connected node [NodeReadLabel.tsx:NodeReadLabel]

## Invariants
- `DdlSimulator` is read-only: the server only parses and estimates the statement (rows, parts/bytes rewritten, duration, disk headroom) and never runs the mutation [DdlSimulator.tsx:DdlSimulator].
- Without the `AI_OPTIMIZE` permission `AiDiagnoseButton` renders nothing; closing its dialog aborts an in-flight diagnosis through its `AbortController` and resets the result [AiDiagnoseButton.tsx:AiDiagnoseButton].
- `QueryTimelineChart`, `QueryHistogramChart` and `TopResourceQueriesPanel` render `StatementLogsNotice` instead of their body without `useCanReadStatementLogs`; `ServerMemoryBreakdown` drops the active-queries slice and says why [QueryTimelineChart.tsx:QueryTimelineChart], [TopResourceQueriesPanel.tsx:TopResourceQueriesPanel], [ServerMemoryBreakdown.tsx:ServerMemoryBreakdown].
- `NodeReadLabel` renders nothing for a single node, while loading, without an active connection, and when the answer is unavailable (no `metrics:view`, request failed). It brings its own `TooltipProvider`, so it can be dropped anywhere [NodeReadLabel.tsx:NodeReadLabel].
- A parts-pressure row's state comes from the server (`state`); a row without one is judged by the same rule from its numbers, and a threshold it does not carry is never reported as passed. A table the limit does not apply to has no chip, no delay marker, no risk colour and is left out of "Worst fill" [partsPressureView.ts:rowRisk], [PartsPressurePanel.tsx:PartsPressureSummary].
- A parts-pressure row opens from its button (`aria-expanded`, `aria-controls`) or a click anywhere on it; `PartsPressureDetail` is mounted only while the row is open, so a closed row sends nothing. Its "Who writes it" block renders nothing without `observe:view`, when the writer list fails, or when no writer is recorded; insert sizes that are unavailable say why in place [PartsPressurePanel.tsx:PartsPressureTable], [PartsPressureDetail.tsx:PartsPressureDetail].
- Charts take colours from `useChartColors` so they follow the theme [QueryTimelineChart.tsx:QueryTimelineChart].

## Side Effects
- ClickHouse reads through the `useMonitoringTimeline` hooks (e.g. `useQueryTimeline`, `useQueryHistogram`, `usePartLogTimeline`) [QueryTimelineChart.tsx:QueryTimelineChart], [QueryHistogramChart.tsx:QueryHistogramChart].
- An open parts-pressure row calls `GET /metrics/parts-pressure/insert-sizes` and, with `observe:view`, `GET /observe/pipelines?kind=writer` (one request shared by every open row) [PartsPressureDetail.tsx:PartsPressureDetail]; `NodeReadLabel` calls `GET /metrics/node` [NodeReadLabel.tsx:NodeReadLabel].
- `DdlSimulator` calls `simulateDdl` [DdlSimulator.tsx:DdlSimulator]; `AiDiagnoseButton` calls the caller's `runDiagnosis` (an AI request) [AiDiagnoseButton.tsx:AiDiagnoseButton].
- `ConnectionBreakdownPanel` polls every 15 s when `autoRefresh` is on (`refetchInterval`) and refetches when `refreshKey` changes [ConnectionBreakdownPanel.tsx:ConnectionBreakdownPanel].
- `TopResourceQueriesPanel` copies a row's query id to the clipboard and shows a success toast [TopResourceQueriesPanel.tsx:ResourceRow].

## Verification
- `bunx vitest run src/components/monitoring` (`partsPressureView.test.ts`, `PartsPressurePanel.test.tsx`, `NodeReadLabel.test.tsx`); the other panels have no co-located tests and are covered by `bun run typecheck`
