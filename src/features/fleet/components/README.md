# fleet/components

## Overview

Components for the /fleet page and ChouseD doctor reports: node cards and rows, inventory strip, trends, exceptions, alert bell/toast/dock, doctor report/history views and the doctor schedule dialog. No barrel; mostly default exports.

## Interface

- `[FleetCard.tsx:default FleetCard]` - per-connection card
- `[FleetRow.tsx:default FleetRow]` / `FleetListHeader` - compact snapshot rows
- `[FleetAlertsBell.tsx:default FleetAlertsBell]`, `[FleetAlertsDockItem.tsx:default FleetAlertsDockItem]`, `[fleetAlertToast.tsx:fireAlertToast]` - fleet alerting UI
- `[fleetCardTiles.ts:replicaLagSub]`, `partsEtaSub` - second lines of the replica-lag and parts tiles; `[fleetCardTiles.ts:statementText]`, `[fleetCardTiles.ts:exceptionText]`, `[fleetCardTiles.ts:QUERY_TEXT_PERMISSION_NOTE]` - the text of a running statement and of an exception, or what stands in for one the server left out
- `[FleetAttentionStrip.tsx:default FleetAttentionStrip]`, `attentionRows`, `itemSource`, `fleetBriefingQueryKey` - "Needs attention" strip above the cards
- `[FleetInventoryStrip.tsx:default FleetInventoryStrip]`, `[FleetTrendPanel.tsx:default FleetTrendPanel]`, `[FleetExceptionsFeed.tsx:default FleetExceptionsFeed]`
- `[DoctorReportView.tsx:default DoctorReportView]`, `HeavyQueryCard`, `OptimizationAnalysis`
- `[DoctorHistoryList.tsx:default DoctorHistoryList]`, `[DoctorScheduleDialog.tsx:default DoctorScheduleDialog]`
- `[doctorShared.ts:DOCTOR_STATUS]`, `STATUS_RANK`, `timeAgo`, `formatBytes`; `[FleetVersion.tsx:FleetVersion]` / `upgradesPath`; `[Sparkline.tsx:default Sparkline]`

## Invariants

- Cards use the snapshot only when `isSnapshotFresh`, otherwise live hooks `[FleetCard.tsx:FleetCard]`
- Consecutive summary errors drive the down status `[FleetCard.tsx:FleetCard]`
- The "Parts limit ETA" tile shows the soonest ETA among growing tables and, when any table is past its delay or reject threshold, a second line naming the fullest one (`<table> · delaying now` / `rejecting now`), whether or not that table is still growing `[FleetCard.tsx:FleetCard]` `[FleetCard.tsx:fillOf]`
- A tile never contradicts what the server hid: the replica-lag tile reads "table not shown to you" when the replica's name was withheld, and the parts tile counts the hidden tables instead of "converging" when every row was withheld `[fleetCardTiles.ts:replicaLagSub]` `[fleetCardTiles.ts:partsEtaSub]`
- A statement or an error text the server left out (`queryPreviewHidden`, `exceptionPreviewHidden`: the viewer lacks `query:history:view:all`) is never shown as an empty line: the card's longest-running tile reads "statement not shown to you", and the exception tooltip and the exceptions feed read "error text not shown to you", with ClickHouse's error name in front when the server sent one `[fleetCardTiles.ts:statementText]`, `[fleetCardTiles.ts:exceptionText]`.
- Alert thresholds rounded and clamped per rule `[FleetAlertsBell.tsx:RuleRow]`
- Only active connections feed alerts and schedule scope; day-of-month 1-28 `[FleetAlertsDockItem.tsx:FleetAlertsDockItem]` `[DoctorScheduleDialog.tsx:DoctorScheduleDialog]`
- Doctor nodes sorted worst-first by `STATUS_RANK` `[DoctorReportView.tsx:DoctorReportView]`
- The attention strip lists problems and warnings only (no notes, no approvals), worst first, five until "View all"; it renders nothing when the briefing route answers 403, and an inline retry line on any other failure, so the rest of the page is unaffected `[FleetAttentionStrip.tsx:FleetAttentionStrip]` `[FleetAttentionStrip.tsx:attentionRows]`
- What a viewer may see in the strip is decided by the server; link targets come from `itemPath` in `@/features/buddy/NowTab` `[FleetAttentionStrip.tsx:FleetAttentionStrip]`
- No permission gating in this folder

## Side Effects

- `activateConnection` then `window.location.assign` to monitoring pages `[FleetCard.tsx:handleOpen]` `[FleetRow.tsx:handleOpen]`
- `fetchFleetBriefing` every 60 s; opening an item on another connection calls `useAuthStore.setActiveConnection`, shows a toast and navigates `[FleetAttentionStrip.tsx:FleetAttentionStrip]`
- Polling via `@/hooks/useFleetMetrics` (snapshots 10s, history and exceptions 30s) `[FleetAlertsDockItem.tsx:FleetAlertsDockItem]` `[FleetTrendPanel.tsx:FleetTrendPanel]`
- `fetchDoctorSchedule`, `fetchDoctorModels`, `updateDoctorSchedule` with invalidation `[DoctorScheduleDialog.tsx:DoctorScheduleDialog]`
- 60s custom alert toasts deduped by id `[fleetAlertToast.tsx:fireAlertToast]`; timers and clipboard `[DoctorReportView.tsx:CopyButton]`

## Verification

- Run: `bunx vitest run src/features/fleet/components` (from repo root; full suite: `bunx vitest run`)
