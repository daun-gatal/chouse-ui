---
app: Fleet
route: /fleet
permissions: fleet:view
screenshot: fleet
---
# Fleet view

**Fleet** shows every ClickHouse [connection](/docs/connections/) you can reach side by side, one card per connection, so you can see the whole estate at once and drill into the one that needs attention.

## What's on the screen

| Area | Shows |
| --- | --- |
| **Needs attention** | What to look at first across every connection, each with a link to the page that owns it. See [below](#needs-attention) |
| Status counts | How many connections are **healthy**, **degraded** or **down** — click one to filter |
| Cards (or compact rows) | Per connection: status, ClickHouse version, memory use, active queries, the longest-running query, replica lag, **Parts limit ETA** and per-node trend sparklines |
| Version colour | Red when the connection's ClickHouse line is out of support, amber when a newer patch is out — hover for why, click to open [Upgrades](/docs/monitoring-upgrades/#fleet). Needs `UPGRADE_CHECK_ENABLED` |
| Fleet inventory | Databases and tables at a glance |
| Fleet trends | Memory and lag over the selected history window |
| Recent exceptions | The latest failed queries from `system.query_log` across the fleet, from the past hour |

Use the toolbar to filter by name or host, sort, switch between **card** and **compact row** view, pick the **history window** and set **auto-refresh** (15s, 30s, 60s or off).

Click a card to open that connection's [Monitoring](/docs/monitoring-overview/) with it already selected.

## Needs attention

The strip at the top of the page lists what needs a look on any connection you can reach, problems first:

| Item | Listed when | **Open** goes to |
| --- | --- | --- |
| Incident | A data incident is open | The incident |
| Scheduled query | An enabled scheduled query's last run failed | The job |
| Unreachable node | The collector's last sample of a connection failed | — |
| Replication | Replicas are lagging or read-only: 30 seconds of lag is a warning, 5 minutes or a sick replica a problem | [Monitoring › Cluster](/docs/monitoring-cluster-activity/) |
| Parts pressure | ClickHouse is rejecting or delaying inserts into a table, or the table reaches its reject threshold within 3 hours at the current rate. Up to three tables per connection | [Parts pressure](/docs/monitoring-metrics/#parts-pressure) |

**Open** switches to the item's connection first when it is not the active one. The strip shows five rows and **View all** for the rest, refreshes every minute, and says **All clear** when there is nothing.

It is built from data, with no AI call, so it works where no AI model is set up. It is the same list [Chobi](/docs/chobi/#now) shows under **Now**.

You only see what you could open yourself:

- Incidents need `observe:view` or `data_health:view`; scheduled queries need `scheduled_queries:view`.
- Replication items need `cluster:view`, and parts items need `metrics:view:advanced`: the permissions of the pages they link to.
- A table is named only when your [data access rules](/docs/data-access-rules/) show it on that connection.

A source you can't read is named under the list (**Not included: …**) instead of being left out silently.

## Parts limit ETA

The **Parts limit ETA** tile on a card shows the soonest time any table on that connection is projected to reach its reject threshold, with the table's name, or **converging** when no table is gaining parts. A table at its reject threshold that is still gaining parts shows an ETA of 0. When ClickHouse is delaying or rejecting inserts into a table right now, a second line names that table and the state, whether or not the table is still growing. A table whose parts are too large for the limit to apply has no ETA. The arithmetic is the one on [Parts pressure](/docs/monitoring-metrics/#parts-pressure), over the last 10 minutes.

## Where the numbers come from

The browser doesn't query your clusters. A collector on the server samples every connection on a fixed interval and stores snapshots, and the Fleet page reads those. One request serves every viewer, however many tabs are open.

| Setting | Default | Effect |
| --- | --- | --- |
| `OBSERVE_FLEET_INTERVAL` | `30` | Seconds between samples (`FLEET_POLL_INTERVAL_SECONDS` still works; this one wins) |
| `FLEET_RETENTION_HOURS` | `24` | How much history the trends can show |
| `FLEET_METRIC_TIMEOUT_SECONDS` | `15` | Time limit for one metric query against a cluster |

The collector runs on every pod; a lease per connection makes sure only one pod samples each connection at a time, so adding replicas doesn't multiply the load on ClickHouse. It reads `system.asynchronous_metrics`, `system.processes`, `system.merges`, `system.mutations`, `system.replicas`, `system.parts`, `system.part_log`, `system.query_log`, `system.tables`, `system.databases`, `system.server_settings` and `system.merge_tree_settings`.

> **Note:** Before 3.14 the collector was optional (`FLEET_POLLER_ENABLED`). It now always runs; the variable is ignored with a warning.

If the page shows **Snapshot worker stalled**, no fresh samples have arrived. Check the server logs for collector errors and that the connection's user can read the system tables (**Admin › Connections › Edit › Test connection**).

## Alerts

Fleet samples also feed [threshold alerts](/docs/alerting/) — node memory, per-query memory, long-running queries and the parts limit ETA — delivered to Slack or email, optionally with an automatic [Doctor](/docs/doctor/) root-cause report.

## Who can see it

`fleet:view` opens the page. Users see a card for each connection their roles' [data access policies](/docs/data-access-rules/) allow; super admins see every connection. Fleet snapshots, history and live metrics are filtered for people who are not administrators:

- **Tables.** Only the parts-pressure tables their data access rules allow are listed, and the replica behind the largest lag is named only when its table is allowed. Anything outside them is counted but not named (**table not shown to you**).
- **Other people's statements.** The text of the longest-running and highest-memory statements, and the error text of recent exceptions, is shown only with `query:history:view:all` (the permission that shows everyone's queries elsewhere). Without it the card and the exceptions feed keep the user, duration, memory, time and error code (and ClickHouse's name for the error, such as `UNKNOWN_TABLE`, when it has one) and say **statement not shown to you** or **error text not shown to you**.

Users without `fleet:view` land on [Home](/docs/home/) for their connection instead, including those who hold `connections:view` (that permission opens **Admin › Connections**, not Fleet).
