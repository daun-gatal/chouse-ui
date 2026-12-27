---
app: Monitoring › Parts
route: /monitoring/parts
permissions: parts:view
screenshot: monitoring-parts
---
# Parts

Parts (`/monitoring/parts`, permission `parts:view`) turns `system.part_log` into a health picture of how data lands, merges and mutates on disk.

This page shows what happened to parts over time. Whether a table is close to ClickHouse's *too many parts* limit right now is on another screen: **Monitoring › Metrics › Parts pressure** lists tables by the active parts in their fullest partition against `parts_to_delay_insert` and `parts_to_throw_insert`, says whether ClickHouse is delaying or rejecting inserts now, and gives the rate of new parts against parts merged away with an estimate of when the limit would be reached. See [Parts pressure](/docs/monitoring-metrics/#parts-pressure).

## Stacked area charts

The main chart stacks part operations over the active [time window](/docs/monitoring-overview/):

| Series | Meaning |
| --- | --- |
| Merges | Parts merged together — the good pressure |
| Mutations | ALTER-based rewrites |
| Downloads | Replicated fetches |
| Removals | Parts cleaned up |

A healthy cluster shows steady merges with removals tracking them. Spikes in mutations or a merge plateau with rising part counts is the classic "too many parts" risk.

## Event table

Below the chart, a paginated table of raw part-log events — per-part rows with operation, size, duration and outcome. Use it for pinpointing *which* partition/part misbehaved after the chart shows *when*.

## Chouse AI diagnosis

With `ai:optimize`, part-log rows expose **Diagnose**:

- Part-health read: merge pressure, too-many-parts symptoms, partition key evaluation
- Same read-only engine as the rest of Chouse AI — see [Chouse AI in-tab](/docs/ai-in-tab/)

## Related surfaces

| Question | Go to |
| --- | --- |
| How close is a table to *too many parts*? | **Parts pressure** tab of [Metrics](/docs/monitoring-metrics/#parts-pressure) |
| Which columns waste disk? | [Schema advisor](/docs/monitoring-schema-advisor/) |
| Are mutations stuck? | [Cluster activity](/docs/monitoring-cluster-activity/) |
| What caused the merge storm? | [Query logs → By table](/docs/monitoring-query-logs/) |
| Storage growth over time | [Metrics → Storage](/docs/monitoring-metrics/) |

## Underlying data

| Table | Used for |
| --- | --- |
| `system.part_log` | Chart + events |
| `system.parts` | Current part counts (context for pressure reads) |

> **Tip:** Partition by day (not hour) for most team-scale tables — the advisor and parts views make partition-key mistakes obvious once you know to look.
