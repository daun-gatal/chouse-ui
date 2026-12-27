# pages

## Overview
Route-level page components (default exports) wired up in `src/App.tsx`. Each page composes feature modules from `src/features/` and shared components; most are wrapped by an `AdminRoute` or `PrivateRoute` guard in `App.tsx`. Several files are Monitoring sub-tabs rather than routes.

## Interface
- Top-level routes (from `src/App.tsx`): `Login` `/login` [Login.tsx:Login], `SsoCallback` `/auth/sso/callback` [SsoCallback.tsx:SsoCallback], `SsoComplete` `/login/sso-complete` [SsoComplete.tsx:SsoComplete], `OAuthConnect` `/preferences/connect` [OAuthConnect.tsx:OAuthConnect], `ExplainPopout` `/explain-popout` [ExplainPopout.tsx:ExplainPopout], `FleetPage` `/fleet` [Fleet.tsx:FleetPage], `Doctor` `/doctor/:reportId?` [Doctor.tsx:Doctor], `HomePage` `/overview` [Home.tsx:HomePage], `Monitoring` `/monitoring/:tab?` [Monitoring.tsx:Monitoring], `DashboardsPage` `/dashboards/:id?` and `/dashboards/:id/snapshots/:snapshotId` [Dashboards.tsx:DashboardsPage], `Data` `/data/:tab?/:a?/:b?` [Data.tsx:Data], `Agents` `/ai/:tab?/:id?` [Agents.tsx:Agents], `ExplorerPage` `/explorer` [Explorer.tsx:ExplorerPage], `Admin` `/admin/:tab?` [Admin.tsx:Admin], `Preferences` `/preferences` [Preferences.tsx:Preferences], `NotFound` `*` [NotFound.tsx:NotFound]
- Legacy redirects: `LegacyDataOpsRedirect` (`/dataops/*` to `/data`) [Data.tsx:LegacyDataOpsRedirect], `LegacyAgentsRedirect` (`/agents/*` to `/ai`) [Agents.tsx:LegacyAgentsRedirect]
- Monitoring sub-tabs, imported by `Monitoring.tsx`: `LogsPage` [Logs.tsx:LogsPage], `Metrics` [Metrics.tsx:Metrics], `LiveQueriesTable` [LiveQueries.tsx:LiveQueriesTable], `PartsPage` [Parts.tsx:PartsPage], `SchemaDoctorPage` [SchemaDoctor.tsx:SchemaDoctorPage], `ClusterActivityPage` [ClusterActivity.tsx:ClusterActivityPage], `ErrorsPage` [Errors.tsx:ErrorsPage]
- Mutations view of `ClusterActivityPage`: `[MutationsTable.tsx:MutationsTable]`, `[MutationsTable.tsx:MutationDetail]`, and the pure rules behind them `[clusterMutations.ts:mutationState]`, `[clusterMutations.ts:groupFailingMutations]`, `[clusterMutations.ts:mutationKey]`, `[clusterMutations.ts:shortMutationId]`, `[clusterMutations.ts:isPlainIdentifier]`

## Invariants
- The `guide` query parameter (an onboarding step, or a link from Fleet's "Needs attention" strip or Chobi such as `/monitoring/metrics?guide=parts`) only chooses the Metrics sub-tab to land on, when the viewer may open it. It does not pin the tab: the viewer can switch sub-tabs while the parameter is still in the URL, and a new `guide` value lands again [Metrics.tsx:Metrics]. `Metrics`, `LogsPage`, `PartsPage` and `ClusterActivityPage` all follow the rule through `useGuidedView` [../hooks/useGuidedView.ts:useGuidedView].
- `Metrics` shows `NodeReadLabel` at the right of its sub-tab bar (beside the time-window select when embedded), so every Metrics sub-tab says which node it reads on a cluster [Metrics.tsx:Metrics].
- A mutation is shown as Failing only while its failure is current: unfinished, and the part it failed on is still waiting, or (no part named, or the server did not say) the failure is recent; a current failure with an empty reason reads "Failing · reason hidden", never Active [clusterMutations.ts:mutationState].
- Two or more currently failing mutations of one table that name the same failed part form a group over every loaded row, not the visible page; only the oldest (creation time, then id compared numerically) and a mutation failing alone can be expanded [clusterMutations.ts:groupFailingMutations], [MutationsTable.tsx:MutationsTable].
- "Propose kill" is rendered only with `remediation:propose`, only for plain database and table names, and only when no open kill proposal exists for that mutation; it goes through the remediation dialog and never runs SQL itself [MutationsTable.tsx:MutationDetail].
- Route-level permission gating is declared in `src/App.tsx` (`AdminRoute requiredPermission=...`) using the lists in `src/lib/navAccess.ts`; in-page tabs also check permissions, e.g. Monitoring tabs via `hasPermission(RBAC_PERMISSIONS.LIVE_QUERIES_VIEW | LOGS_VIEW | PARTS_VIEW ...)` and Admin tabs via `ADMIN_TAB_PERMISSIONS` [Monitoring.tsx:Monitoring], [Admin.tsx:Admin].
- Parts of a page that read a statement-log table need `useCanReadStatementLogs`: the Crashes view shows `StatementLogsNotice` and never refetches, while Server errors stays open; the Long queries chip shows a dash with the permission hint [Errors.tsx:ErrorsPage], [ClusterActivity.tsx:ClusterActivityPage].
- SSO pages only follow same-app redirects: `safeClientRedirect` rejects targets that do not start with `/`, start with `//` or `/\`, or contain control characters, falling back to `/` [SsoCallback.tsx:safeClientRedirect], [SsoComplete.tsx:safeClientRedirect].
- `/logs`, `/metrics` redirect to `/monitoring` and `/settings` to `/preferences` (in `src/App.tsx`).

## Side Effects
- `Login` calls `useRbacStore.login` and, for SSO, sets `window.location.href` to `ssoApi.startUrl(provider.id, redirectTo)` [Login.tsx:Login].
- `SsoCallback` / `SsoComplete` call `completeSsoLogin` / `completeSamlLogin` on the RBAC store, then navigate [SsoCallback.tsx:SsoCallback], [SsoComplete.tsx:SsoComplete].
- `OAuthConnect` loads the request with `getSignInRequest`, calls `approveSignIn` / `denySignIn`, then `window.location.assign`s the returned redirect URL [OAuthConnect.tsx:OAuthConnect].
- `ExplainPopout` reads its initial data from localStorage key `explain_popout_data` [ExplainPopout.tsx:ExplainPopout].
- `LiveQueriesTable` can kill running queries via `useKillQuery` [LiveQueries.tsx:LiveQueriesTable].
- An expanded mutation row reads `system.part_log` as the viewer (`useMutationFailedAttempts`) and, with a remediation permission, lists the connection's remediation actions and can propose a `kill_mutation` fix [MutationsTable.tsx:MutationDetail].

## Verification
- Run: `bunx vitest run src/pages`
- Pages rendered with their real children: `Metrics.test.tsx` (the `guide` sub-tab and `NodeReadLabel`), `ClusterActivity.test.tsx` (grouped mutations through search, and a `guide` view that does not lock the sub-tabs), `Fleet.attention.test.tsx` (the strip's request, all-clear and 403), `Dashboards.test.tsx` (the recommended-alerts banner in `DashboardView`)
