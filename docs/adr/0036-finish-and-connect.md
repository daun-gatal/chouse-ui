# 0036 — Finish and Connect: Explain Operations on the Screens That Already Exist

- **Status:** Accepted (the owner approved the plan on 2026-12-27)
- **Date:** 2026-12-27
- **Amends:** [0027](0027-connection-privilege-check.md) §4 and [0031](0031-optional-clickhouse-access-admin.md) §1: on a shared login only the reading features are required; *Query control* and *Data editing* become optional. [0032](0032-codespaces-lab.md): the lab gains scenarios. Everything else in them stands.
- **Builds on:** [0016](0016-data-observability-platform.md) (the remediation catalog, Data › Pipelines), [0021](0021-custom-dashboards.md)/[0023](0023-dashboards-v2.md) (templates, panel alerts), [0025](0025-ai-write-tiers-assistant-v3-chobi.md) (the briefing behind Chobi › Now), [0030](0030-clickhouse-parses-sql-access-checks.md) (the access check on typed text), [0033](0033-every-statement-gets-a-clickhouse-identity.md) (the executor, query ids)
- **Scope:** `services/partsPressure.ts` (new) and its two readers; Monitoring › Metrics and › Cluster; the remediation catalog; dashboard templates and panel alerts; `services/chobi/` and `GET /api/fleet/briefing`; `POST /api/query/export`; `services/connectionPrivileges.ts` and the executor; `rbac/services/auditSink.ts`; the usage view; the lab; the Helm chart; the docs. One PR, `minor`.

## Context

The plan for this release began as a list of new features: a parts advisor, a
stuck-mutation finder, an alert pack, a morning summary, a large export. A
review of the code found that most of them already existed in pieces. Parts
Pressure, the Mutations table, panel alerts, the briefing behind Chobi › Now
and the download dialog were all there. What was missing was the last step on
each screen: the reason behind a number, the link to the page that owns the
problem, and the action that fixes it.

Tests against real ClickHouse servers (23.8, 25.8, 26.3 and 26.5) then showed
that two of those screens were wrong or incomplete:

- **Parts Pressure counted merges, not parts.** It compared new parts per
  minute with merge *events* per minute. One merge removes many parts and
  writes one, so a table that merged ten parts at a time read as falling
  behind while it was keeping up. The Fleet "parts ETA" alert and
  `chouse metrics parts-pressure` used the same numbers. The fallback reject
  threshold was 300 where ClickHouse's default is 3,000, the pattern that read
  a table's own `parts_to_throw_insert` also matched
  `inactive_parts_to_throw_insert`, and the delay threshold
  (`parts_to_delay_insert`) was not shown at all, although delayed inserts are
  what an operator meets first.
- **Stuck mutations look alike.** When one mutation fails on a part, ClickHouse
  writes the same failed part and the same error onto every later mutation of
  that table, because a part goes through a table's mutations in order. Three
  rows then show three failures where one mutation is the cause. Killing the
  oldest lets the others finish. The view also failed to load on ClickHouse
  23.8, which has no `is_killed` column, and it kept a mutation marked failed
  after the failure had passed.

Issues from outside the project are mostly about access, not features: a
ClickHouse login that can only read could not be saved as a connection
(#422, #426), a login whose profile has `readonly = 1` did not work at all, and
audit events could only be read from the RBAC database (#357).

## Decision

**Extend the screens that exist; add no new surface.** Each item below finishes
one screen or connects two.

1. **One module builds the parts-pressure SQL**
   (`services/partsPressure.ts`), read by the Metrics page and by the fleet
   snapshot, so the page, the Fleet tile, the alerter and the CLI cannot
   disagree.
   - The rate counts parts: `net = new parts − (parts merged away − merges)`,
     from `NewPart` rows and the `merged_from` length of finished `MergeParts`
     rows.
   - Both thresholds are read, the table's own setting first, then
     `system.merge_tree_settings`, then ClickHouse's defaults (1,000 and
     3,000). The state follows ClickHouse's own check: the largest active part
     count of any partition against the two thresholds, skipped when the parts
     of that partition average above `max_avg_part_size_for_too_many_parts`.
     A table in that last state gets no ETA and no alert, because ClickHouse
     does not apply the limit to it.
   - A row opens to explain itself: insert sizes over 24 hours from
     `system.part_log`, who writes the table from Data › Pipelines, and what
     the limit means with the table's own numbers.
   - The view reads the node the connection reached. It says so
     ("Reads *host* · 1 of N nodes") instead of pretending to cover the
     cluster.

2. **Mutations that fail on the same part are shown as one problem.** The
   oldest is marked "Oldest of N", the others "Behind *id*". *Failing* is
   shown only while the failure is current (the failed part is still waiting,
   or the failure is recent). **Killing a mutation is a catalog action**
   (`kill_mutation`), not a button: it needs two approvers, it has no
   rollback because parts already rewritten stay rewritten, and it is verified
   afterwards. A kill ends work someone asked for, so it gets the same
   approval as any other irreversible fix.

3. **Recommended alerts are ordinary panel alerts.** A template names, for some
   of its panels, one of the panel's own display thresholds, a number of
   checks in a row and an interval. A dashboard made from the template offers
   them; the person who accepts picks the channel, and what is created is a
   normal panel alert. A new alert rule engine was not built: the panel alert
   evaluator already has durations ("for N checks"), access checks and
   delivery. A new panel alert also starts at the panel's lowest display
   threshold instead of "> 0", so the alert and the colour agree.

4. **One briefing builder.** The briefing behind Chobi › Now gains fleet
   conditions (replication trouble; tables rejecting, delaying or about to hit
   the parts limit) and is also served as `GET /api/fleet/briefing` under
   `fleet:view`, with no model call, for a "Needs attention" strip on Fleet.
   The fleet collector reads with the connection's own account, so a snapshot
   knows more than the viewer may. Each condition is therefore filtered by
   its source: it is listed only for someone who holds the permission of the
   page it links to (`cluster:view`, `metrics:view:advanced`), and a table is
   named only when the viewer's data access rules show it. The snapshot,
   history and live-metric routes apply the same rule to what they return,
   and give the text of other people's running statements and recent
   exceptions only to a viewer with `query:history:view:all`, the permission
   that shows everyone's statements elsewhere; without it the row keeps who,
   how long, how much memory and the error code, and is flagged so the card
   says "not shown to you".

5. **Whole-result download goes through the same check as running the
   query.** `POST /api/query/export` passes the statement through the gates
   `/execute` uses (the access check on the exact text, ADR 0030; the schema
   preflight; agent governance), accepts only what ClickHouse parsed as a
   `SELECT`, writes the same audit entry, and stops at fixed caps: 1,000,000
   rows, 500 MB, 10 minutes. The caps are constants. No request field raises
   them. An account runs at most two such downloads at once and a server
   process eight; a further one is refused with `429`. In CSV and TSV (this
   file and the browser-built one from loaded rows), a text cell that starts
   with `=`, `+`, `-`, `@`, a tab or a carriage return gets a single quote in
   front, so a spreadsheet does not run someone's data as a formula; numbers
   are left alone.

6. **A shared login that can only read can be saved.** This amends 0027 §4
   and 0031 §1. On a shared-login connection the required features are the
   reading ones (*Core*, *Monitoring and fleet*, *Data health and
   observability*). *Query control* and *Data editing* join *ClickHouse access
   admin* as optional: the save succeeds with a warning, and the report lists
   what will not work.
   - *Why it is safe.* The save gate was never a security boundary. It exists
     so a saved connection supports the features people expect. What a person
     may do is decided by CHouse RBAC and data access rules before a
     statement is sent, and by ClickHouse's own grants when it arrives.
     Removing grants from the login can only make ClickHouse refuse more.
   - *Fail closed at the point of use.* A feature that needs a missing grant
     fails with ClickHouse's refusal, shown as a permission error that names
     the grant ClickHouse asked for. Nothing falls back to a wider path.
   - *Role-ceiling and personal connections are unchanged.* There the system
     role stops statements for every person, each of whom runs under their own
     role or user, so *Query control* stays required.
   - The report offers a script for a role that holds exactly what saving
     requires, with a comment on what those grants let people see.

7. **A login whose profile has `readonly = 1` works.** ClickHouse refuses every
   setting sent with a request on such a login. The executor learns this from
   the first refusal, confirms it with `getSetting('readonly')`, and from then
   on sends that login's requests without settings. Attribution still works,
   because it is read from the query id (ADR 0033), which is not a setting.
   The HTTP interface's own parameters are not settings and are still sent:
   `default_format` (the access check reads `EXPLAIN AST` through it, since a
   trailing `FORMAT` would become part of the statement being parsed), the
   session parameters and `wait_end_of_query`.
   CHouse keeps what it can itself: the time limit (the statement is stopped
   when it passes), and the result's row and size caps and overflow mode,
   by reading the response a row at a time and stopping the statement at the
   cap. A reader that asked for 64-bit integers as JSON numbers gets them
   converted, since a server that quotes them by default cannot be told
   otherwise. What ClickHouse is not told at all is listed under Known
   limits; the report says so and recommends `readonly = 2`.

8. **Audit events can also go to stdout.** With `AUDIT_LOG_STDOUT=true`, every
   audit row is also written as one JSON line with `"audit": true`, at `info`
   whatever `LOG_LEVEL` is, after the row is stored. The line is a reduced
   copy of the row, because a log stream is read and kept more widely than
   the audit table: values under keys that name a secret are replaced in
   `details` (a key is kept only when its last word says it describes the
   secret, such as `tokenId`), string literals inside statement text are
   written as `'?'` (so `IDENTIFIED BY '…'` and `s3(…, 'key', 'secret')` do
   not reach the log), and the actor's email and IP address are left out
   unless `AUDIT_LOG_STDOUT_PII=true`. `errorMessage` is written as stored.
   The database row is unchanged and stays the record; a failure to write the
   line never fails the request.

9. **Smaller connections between screens.** Explain › Plan links a table read
   to that table's Datasets page. Datasets says how much of the filtering a
   column takes ("% of filters") and where the column sits in the sorting key.
   Usage cost no longer counts a multi-table query once per table.

10. **The lab shows the screens with something real** (amends 0032): a table
    whose inserts are being delayed, three mutations stuck on one part, a
    read-only login, an alert channel that stays inside the lab, and the
    *Merges and parts* and *Replication* dashboards.

## Consequences

- Parts Pressure numbers change on upgrade, and so does the Fleet "parts ETA"
  alert: tables that merge several parts at a time stop reading as heading for
  the limit. This is a correction, not a new rule, but an operator who tuned
  the alert against the old numbers should look at it again.
- **The view is one node.** Parts, merges, mutations and logs are read from the
  node the connection reached. On a cluster the label says which node and how
  many there are. The other nodes are not read.
- **No parts history.** The view is the current state plus a rate over the
  chosen window. Nothing is stored, so there is no chart of how a table got
  there.
- **Mutation grouping was verified on plain `MergeTree` only.** `Replicated*`
  tables name mutations differently and keep them in Keeper; the grouping
  rule (same table, same failed part) should hold but was not tested there.
  `kill_mutation` runs without `ON CLUSTER`: a mutation id belongs to one
  shard.
- **ClickHouse 27.1 was not tested.** It hides `latest_fail_reason` from a role
  without `SELECT` on the table. The view shows "Failing · reason hidden" for
  that case, built from the documented behaviour.
- **Export backpressure was proven with a fake stream only.** The server pulls
  the next rows from ClickHouse only when the client has taken the previous
  frame; this was tested against a simulated slow reader, not a slow network
  to a real browser. A browser without the save-file picker holds the file in
  memory until it finishes.
- **On a `readonly = 1` login ClickHouse enforces none of the settings CHouse
  sends.** The list, from every setting the executor and its callers attach:
  - *Kept by CHouse instead:* `max_execution_time` (abort and `KILL QUERY`; it
    covers the wait for the answer, not the reading of a result that is
    arriving); `max_result_rows`, `max_result_bytes` and
    `result_overflow_mode` (counted while reading, on the response text, so
    the size can differ a little from ClickHouse's own; a raw response read
    with `exec` is bounded by size only);
    `output_format_json_quote_64bit_integers = 0` (converted from the column
    types); `readonly` (sent as `1`, which the profile takes).
  - *Not applied:* `max_rows_to_read`, `max_bytes_to_read` and
    `read_overflow_mode` (a dashboard panel's 20 GiB read limit, a scheduled
    query's row-read limit, the row sample behind an AI table description and
    the upgrade check's trial run); `max_memory_usage` and `priority`
    (scheduled queries); `log_comment` (no source, dashboard or agent tags in
    the statement log, so anything that finds CHouse's statements by tag does
    not find this login's; attribution by query id is unaffected).
  - *Not relevant:* the settings sent with writes (`async_insert`,
    `date_time_input_format`, `input_format_*`, `insert_deduplication_token`,
    `distributed_*`), which such a login refuses anyway.
  - The rows-read and bytes-read figures shown after a query can read 0 or
    low there: they come from a response header ClickHouse writes before the
    statement has finished.
  - A personal connection does not support such a login.
  The login's own settings profile is where the unapplied limits belong.
- **Whole-result downloads are bounded per pod.** Two at once per account and
  eight in all on one server process; with several replicas the bound across
  the deployment is that times the pod count.
- **Fleet Doctor still reads statement previews.** The fleet snapshot, history
  and live-metric routes blank other people's statements and error text
  without `query:history:view:all`; a Doctor scan (`doctor:run`) still passes
  the running statements it finds to the model.
- A shared-login connection can now be saved in a state where killing other
  users' queries, changing data and ClickHouse user management all fail. The
  warning at save time and the report on **Test** are where an administrator
  learns it.
- The Fleet page is the default landing page only for people with
  `fleet:view`. Someone with `connections:view` alone now lands on Home
  instead of a "no access" page.

## Alternatives considered

- **Whole-cluster coverage by fanning out to every node, or with
  `clusterAllReplicas`** — a direct fan-out needs every node to be reachable
  from CHouse and each node's storage settings read per host;
  `clusterAllReplicas` depends on inter-server credentials being configured
  between the nodes (see [0015](0015-cluster-aware-materialize-destinations.md)).
  Neither can be assumed, and a view that silently covers some nodes is worse
  than one that says it covers one.
- **A standalone CLI check** (`chouse doctor`-style) — it would be a second
  implementation of the same rules, read by fewer people than the screens.
  The CLI already prints the corrected parts-pressure data.
- **A unified findings feed replacing the notification bell** — a new surface
  with its own read state, when the briefing already lists the same
  conditions and each has a page that owns it.
- **Six new fleet rules** (replica lag, read-only replicas, delayed inserts and
  so on) — the fleet rule engine is four fixed thresholds with no duration. A
  replica that is behind for one sample is normal; without "for N checks" the
  rules would flap. Panel alerts have the duration, so the presets use them.
- **A Prometheus endpoint** — a second way to export what dashboards and panel
  alerts already read, with its own auth and cardinality questions, and no
  request for it.
- **A public demo** — rejected in [0032](0032-codespaces-lab.md); the lab in
  the visitor's own codespace gains the scenarios instead.
- **Keep refusing read-only shared logins and document a workaround** — the
  workaround is to grant write privileges to an account the team wanted
  read-only, which is the opposite of what they asked for.

## Verification

- `services/partsPressure.test.ts`, `services/fleetMetrics.test.ts`,
  `routes/metrics.test.ts`: the rate arithmetic, both thresholds, the state,
  the ETA, the `part_log` fallback, the insert-size route and its access check.
- `src/pages/clusterMutations.test.ts`, `MutationsTable.test.tsx`,
  `useMonitoringTimeline.mutations.test.tsx`: grouping, the current-failure
  rule, the 23.8 column. `services/remediation/catalog.test.ts`,
  `routes/remediation.test.ts`: `kill_mutation`.
- `services/dashboards/alertPresets.test.ts`,
  `src/features/dashboards/alertPresets.test.ts`,
  `RecommendedAlerts.test.tsx`: presets and the prefill.
- `services/chobi/fleetConditions.test.ts`, `briefing.test.ts`,
  `routes/fleet.briefing.test.ts`: conditions and per-source filtering.
- `routes/queryExport.test.ts`, `routes/query.test.ts`,
  `routes/exportSlots.test.ts`: formats, caps, the SELECT-only rule, the
  shared gates, formula neutralising, and the download slots on every way a
  download can end.
- `services/connectionPrivileges.test.ts`,
  `services/chExecutor/profileReadOnly.test.ts`,
  `services/chExecutor/bareResult.test.ts`: optional features per kind, the
  read-only role script, requests without settings, and results read under
  the ceilings ClickHouse cannot be given. A `readonly = 1` user was also
  driven by hand through the access check, the editor path and the privilege
  report on ClickHouse 23.8 and 25.8.
- `rbac/services/auditSink.test.ts`, `rbac.test.ts`: the line, redaction by
  key, literal masking in statement text, the email and IP opt-in, the level.
- `services/fleetSnapshotAccess.test.ts`, `routes/fleet.snapshots.test.ts`:
  tables and other people's statement and error text on all four routes.
- The lab (`.devcontainer/lab`) runs the delayed-insert and stuck-mutation
  scenarios on a real server.
