# Chobi

## Overview
Chobi assistant surfaces (ADR 0025 §6, ADR 0026 §6): the data-built Now briefing (also served to the Fleet page's "Needs attention" strip), Need You alerts for requests waiting on a person, and organization settings.

## Interface
- `[briefing.ts:buildBriefing]`, type `[briefing.ts:VisibleTables]`.
- `[briefingCache.ts:loadBriefing]`, `[briefingCache.ts:resetBriefingCache]` - the cached briefing behind `GET /api/chobi/briefing` and `GET /api/fleet/briefing`.
- `[fleetConditions.ts:replicationCondition]`, `[fleetConditions.ts:partsConditions]`, `[fleetConditions.ts:REPLICA_LAG_DEGRADED_SECONDS]`, `[fleetConditions.ts:REPLICA_LAG_DOWN_SECONDS]`, `[fleetConditions.ts:PARTS_ETA_AT_RISK_MINUTES]`.
- `[needYou.ts:NeedYouSweeper]`, `[needYou.ts:sendDue]`, `[needYou.ts:refreshActionMessages]`, `[needYou.ts:settleOpen]`, `[needYou.ts:needYouMessage]`, `[needYou.ts:needYouKind]`.
- `[settings.ts:getChobiSettings]`, `[settings.ts:saveChobiSettings]`, `[settings.ts:resetChobiSettingsCache]`, `[settings.ts:DEFAULT_CHOBI_SETTINGS]`, `[settings.ts:DEFAULT_CHOBI_ALERTS]`, `[settings.ts:chobiAlertsSchema]`, `[settings.ts:chobiSettingsUpdateSchema]`.

## Invariants
- The briefing makes no model call and reads only through in-process API routes as the viewer, so it shows only what the viewer could open (`[briefing.ts:buildBriefing]`).
- Fleet conditions (items of kind `fleet`) come from fleet snapshots, which the poller reads with the connection's own account, so they are filtered here: a replication item needs `cluster:view`, a parts item needs `metrics:view:advanced` (the permission of the page each links to), and a table is named only if the `VisibleTables` rule returns it. With no rule, or a rule that throws, no table is named. The name of the lagging replica is never included (`[briefing.ts:buildBriefing]`).
- Only a fresh snapshot without an error is read for conditions, and only while the fleet poller is on (`[briefing.ts:buildBriefing]`).
- Conditions add no threshold of their own: delaying/rejecting is the `state` of `services/partsPressure.ts`; the replica lag bounds and the at-risk ETA restate the client's (`src/hooks/useFleetMetrics.ts` `computeFleetStatus`, `src/components/monitoring/partsPressureView.ts` `ETA_DANGER_MIN`) and must change with them. Open mutations are not a condition: the snapshot has only a count, which Fleet status does not treat as a problem (`[fleetConditions.ts:partsConditions]`, `[fleetConditions.ts:replicationCondition]`).
- A briefing is cached for 30 s per user, admin flag and permission set, at most 500 entries; both routes share the cache, and the table rule is `filterTables`, the one `GET /metrics/parts-pressure` uses (`[briefingCache.ts:loadBriefing]`).
- Settings are one JSON document in `obs_settings` shared by all replicas, cached for 5 s (`[settings.ts:CACHE_TTL_MS]`, `[settings.ts:getChobiSettings]`).

## Side Effects
- `[needYou.ts:NeedYouSweeper]` ticks every 15 s on a `setInterval` under a 60 s `obs_leases` lease, sends/edits channel messages via the notify layer, and every 6 h prunes `channel_messages` and `chat_link_codes` (`pruneMessages`, `pruneLinkCodes`).
- `[needYou.ts:sendDue]` writes an `AUDIT_ACTIONS.CHOBI_ALERT_SENT` audit entry per alert that reached a channel.
- At module load `needYou.ts` registers the chat actions `ai_action.approve` / `ai_action.reject`, which POST in-process to `/api/ai-actions/:id/approve|reject` (`registerChatAction`).
- `[settings.ts:saveChobiSettings]` writes `obs_settings`.

## Verification
- Run (from repo root): `./scripts/test-isolated-server.sh` (Bun Test; co-located `*.test.ts` files cover this package).
- Targeted: `cd packages/server && bun test src/services/chobi src/routes/fleet.briefing.test.ts src/routes/chobi.test.ts`.
