# workspace/components

## Overview

Query workspace UI: a drag-sortable tab bar rendering Home, SQL, Info and Schema-Inventory tabs, the SQL tab with results/chart/statistics/EXPLAIN, and EXPLAIN visualizers.

## Interface

- `[WorkspaceTabs.tsx:default WorkspaceTabs]` - sortable tabs and context menus
- `[SqlTab.tsx:default SqlTab]` - editor plus results/chart/statistics/explain
- `[HomeTab.tsx:default HomeTab]` - landing tab
- `[ResultChart.tsx:ResultChart]` - chart with spec editor and pin to dashboard
- `[ExplainTab.tsx:default ExplainTab]`, `[VisualExplain.tsx:default VisualExplain]`, `[ASTView.tsx:default ASTView]`, `[PipelineView.tsx:default PipelineView]`, `[SyntaxView.tsx:default SyntaxView]`, `[ExplainInfoHeader.tsx:default ExplainInfoHeader]`
- `[StatisticsDisplay.tsx:default StatisticsDisplay]`, `[EmptyQueryResult.tsx:default EmptyQueryResult]`
- `[ExplainDatasetLink.tsx:ExplainDatasetLink]`, `[ExplainDatasetLink.tsx:readTableOf]` - the link from a plan's table read to that table's Datasets page

### Subdirectories

- infoTab: [infoTab](./infoTab/README.md) - Information tab for a database or table: overview metadata with CREATE query, plus Schema and Data Sample tabs for tables.

## Invariants

- AI Debug/Optimize need `aiOptimizer` feature and AI_OPTIMIZE; Stop needs LIVE_QUERIES_KILL; Save needs SAVED_QUERIES_CREATE/UPDATE `[SqlTab.tsx:SqlTab]`
- Result cells are plain text from `formatResultCell`, never HTML: a value such as `<b>x</b>` or `a<b` shows exactly as returned `[SqlTab.tsx:SqlTab]` `[../../../lib/resultCells.ts:formatResultCell]`
- Result columns read each row by the exact column name through `resultColumnAccessors`, never a TanStack `accessorKey` (which splits on `.`), so dotted names show their values (#444) `[SqlTab.tsx:SqlTab]` `[../../../lib/resultColumns.ts:resultColumnAccessors]`
- Truncation banner when rows >= `maxResultRows` `[SqlTab.tsx:renderResultsTab]`
- Pin to dashboard gated by `PermissionGuard(DASHBOARDS_EDIT)` `[ResultChart.tsx:ResultChart]`
- Home tab cannot be dragged or closed `[WorkspaceTabs.tsx:WorkspaceTabs]`
- The Datasets link under a plan node's index filtering shows only with OBSERVE_VIEW and only on a `ReadFromMergeTree` node whose description is exactly `database.table`; a name that cannot be split with certainty gets no link `[ExplainDatasetLink.tsx:ExplainDatasetLink]` `[ExplainDatasetLink.tsx:readTableOf]`
- The results download passes the SQL behind the shown result to `DownloadDialog`, so "Whole result" re-runs that statement and not the editor's current text `[SqlTab.tsx:SqlTab]`

## Side Effects

- `runQuery`; DDL/DML refreshes databases `[SqlTab.tsx:handleRunQuery]`
- `queryApi.checkQueryOptimization` and `explainQuery` `[SqlTab.tsx:checkOptimization]` `[SqlTab.tsx:handleExplain]`
- localStorage `explain_popout_data` and `window.open('/explain-popout')` `[SqlTab.tsx:handlePopout]`
- Workspace store tab mutations; reads explorer target from URL `[WorkspaceTabs.tsx:WorkspaceTabs]`

## Verification

- `bunx vitest run src/features/workspace` (`ExplainDatasetLink.test.tsx` covers the link's visibility rule; the rest is covered by `bun run typecheck`)
