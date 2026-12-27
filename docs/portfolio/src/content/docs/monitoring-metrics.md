---
app: Monitoring › Metrics
route: /monitoring/metrics
permissions: metrics:view, metrics:view:advanced
screenshot: monitoring-metrics
---
# Metrics

Metrics (`/monitoring/metrics`, permission `metrics:view`; deeper tabs need `metrics:view:advanced`) is the server-health suite: ten tabs built on `system.metrics`, `system.events`, `system.asynchronous_metrics` and, for Parts pressure, `system.parts` and `system.part_log`. **Overview** needs `metrics:view`; every other tab needs `metrics:view:advanced`.

## The ten tabs

| Tab | Shows |
| --- | --- |
| **Overview** | The headline counters: uptime, queries, connections, memory at a glance |
| **Performance** | Query throughput/latency trends, cache hit rates |
| **Storage** | Disk usage and growth by database/table |
| **Merges** | Merge activity and pressure over time |
| **Parts pressure** | How close each table is to ClickHouse's *too many parts* limit, and why. See [below](#parts-pressure) |
| **Errors** | Error-rate trends (complementing the [Errors viewer](/docs/monitoring-errors/)) |
| **Memory** | Server RAM breakdown (RSS attributed to active queries / caches / merges / primary keys / index, vs total), allocator history, top-memory queries |
| **CPU** | Load average, threads, pools; CPU mode-split + concurrency charts; top-CPU queries |
| **ZooKeeper** | Keeper transactions, traffic and system-load time-series |
| **Network** | Interface traffic and connection trends |

## Parts pressure

ClickHouse slows inserts into a table down, and then rejects them, when one partition of the table holds too many active parts. **Parts pressure** lists up to 50 tables, the fullest partition first, against those two thresholds.

| Column | Shows |
| --- | --- |
| **Worst partition** | Active parts in the table's fullest partition against its reject threshold, as a bar. A mark on the bar is the delay threshold. The line under it gives both: `delay 1,000 · reject 3,000` |
| **Active parts** | Active parts in the whole table |
| **Insert/min** | New parts written by inserts per minute |
| **Merged/min** | Parts merged away per minute |
| **Net/min** | New parts minus the parts merges removed. A merge of ten parts removes ten and writes one, so it counts as nine removed |
| **ETA to limit** | When the fullest partition reaches the reject threshold at the current net rate. Empty when the table is not gaining parts |

The rates cover the window you pick in the toolbar: 5, 15 or 30 minutes.

A row carries a state when ClickHouse is acting on the table now:

| State | Meaning |
| --- | --- |
| **Delaying** | The fullest partition is at or past `parts_to_delay_insert`. ClickHouse slows down every insert into the table |
| **Rejecting** | It is at or past `parts_to_throw_insert`. Inserts fail with *too many parts* |
| *limit does not apply* | The parts of that partition average more than `max_avg_part_size_for_too_many_parts`. ClickHouse then applies neither threshold, so the row shows no state and no ETA |

Each threshold is the table's own setting when it has one, otherwise the server's value from `system.merge_tree_settings`, otherwise ClickHouse's default (1,000 to delay, 3,000 to reject, 1 GiB for the part size).

Click a row to see why:

- **Insert sizes · last 24 h**: inserts into the table by rows written (under 1,000, 1,000 to 100,000, over 100,000) and the median, from `system.part_log`. Many small inserts are the usual cause of too many parts.
- **Who writes it**: the clients and users that insert into the table, with inserts per minute and median rows, from [Data › Pipelines](/docs/data-pipelines/). Shown with `observe:view` when a writer is recorded.
- **What the limit means here**: the rule in one sentence with this table's numbers.

Tables are filtered by your [data access rules](/docs/data-access-rules/). On a server without `system.part_log`, or when the connection's ClickHouse user may not read it, part counts and thresholds still show and the rates read 0.

The same numbers feed the **Parts limit ETA** tile on [Fleet](/docs/fleet/), the *Parts ETA min* threshold of a [fleet rule](/docs/alerting/#fleet-rules) and `chouse metrics parts-pressure`. The Fleet snapshot uses a 10-minute window and the 20 fullest tables.

## One node of a cluster

Metrics reads the ClickHouse node the connection reached. When that node belongs to a cluster with more than one node, the toolbar shows **Reads *host* · 1 of N nodes**. Parts, merges and logs on the other nodes are not included. [Cluster](/docs/monitoring-cluster-activity/) shows the same label.

## Reading the memory tab

The memory breakdown is the fastest "where did the RAM go?" answer:

1. **RSS attribution** — active queries vs caches vs merges vs primary keys vs index, against total server RAM
2. **Allocator history** — growth patterns that precede OOM kills
3. **Top-memory-queries table** — which statements hold the memory

The same signal appears in [query logs](/docs/monitoring-query-logs/) as per-query memory-pressure flags (flame ≥ 25 %, triangle ≥ 10 % of cluster RAM).

## Reading the CPU tab

- **Load average / threads / pools** — background pool starvation shows as merges stalling (cross-check [parts](/docs/monitoring-parts/))
- **CPU mode-split** — user vs system vs IO wait; IO-heavy clusters need disk work, not CPU tuning
- **Top-CPU queries** — candidates for [optimization](/docs/workspace-ai-assist/)

## Time ranges

All tabs share the global [time-range picker](/docs/monitoring-overview/) — presets and the Grafana-style drill-down calendar. Charts are theme-aware (light/dark) and render with high-performance charting for dense windows.

## Underlying data

| Table | Used by |
| --- | --- |
| `system.metrics` | Point-in-time counters |
| `system.events` | Cumulative counters (deltas charted) |
| `system.asynchronous_metrics` | Periodic gauges (RAM, disk, load) |
| `system.query_log` | Top-memory/CPU query tables |
| `system.parts`, `system.part_log`, `system.merges`, `system.tables`, `system.merge_tree_settings` | Parts pressure |

> **Tip:** Start investigations in Overview; drill into Memory/CPU when the summary looks wrong; confirm the "why" in query logs.
