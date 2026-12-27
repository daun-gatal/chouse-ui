---
app: Monitoring › Capacity
route: /monitoring/capacity
permissions: capacity:view
screenshot: monitoring-capacity
---
# Capacity

**Monitoring › Capacity** tells you *when you run out of disk, and what to reclaim first*. Forecasts come from `system.disks` and `part_log` growth; codec savings are measured on samples, not guessed.

## What's on the screen

| Area | Shows |
| --- | --- |
| Header | **Disk used**, **First disk at threshold**, **Growth**, **Reclaimable** |
| **Disk usage per node** | Used ratio per node over 30 days |
| **Disk forecasts** | When each disk reaches the threshold (`OBSERVE_CAPACITY_THRESHOLD`, default 85%) |
| **Top growth** | The fastest-growing tables |
| **Codec & TTL advisor** | Where a better codec or a TTL would save the most |
| **Codec trials** | Results of codec measurements you ran |
| **Cost by consumer · 30d** | Bytes read and CPU time per consumer over 30 days, priced at your rates (needs `cost:view`). The 20 consumers that read the most |

Tables that are still written but never read are listed on [Data › Coverage](/docs/data-coverage/#cold-data) as cold data.

## Measure a codec

**Measure a codec** (needs `upgrades:run`) copies a 1M-row sample of one column into the scratch database (`OBSERVE_SCRATCH_DATABASE`, default `chouse_scratch`) and compares compression with the candidate codec. The original table is never touched. The connection's user needs write access to the scratch database.

When the saving is worth it, apply the codec as a [fix](/docs/data-incidents/#fixes-with-approval) — codec changes run only inside the maintenance window.

## Cost rates

Costs are estimates. For each consumer:

```
cost = TiB read × Per TiB read + CPU-hours × Per CPU-hour
```

Set the **Currency**, **Per TiB read** and **Per CPU-hour** rates under **Cost rates** (needs `settings:update`).

- **Bytes and CPU time come from `system.query_log`**, for finished `SELECT` queries: `read_bytes`, and the CPU time ClickHouse counted for the query.
- **A query is counted once.** ClickHouse records one figure per query, not per table, so a query that read several of your tables gives each an equal share of its bytes and CPU time. A consumer's total is then exactly what its queries used. Before 3.19 such a query was counted once per table, which overstated cost for joins.
- **CPU time is collected from 3.19 on.** Usage collected by an earlier version has no CPU time, so those days are priced on bytes read only. The 30-day window fills with CPU time as new days are collected.
