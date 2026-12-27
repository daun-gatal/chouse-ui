---
app: Monitoring › Cluster
route: /monitoring/cluster
permissions: cluster:view
screenshot: monitoring-cluster
---
# Cluster activity

**Monitoring › Cluster** (`/monitoring/cluster`, permission `cluster:view`) answers *is the machinery stuck?* — mutations, replication, topology, the insert backlog and `ON CLUSTER` DDL at a glance.

## Panels

### Mutations (`system.mutations`)

Every unfinished mutation, and those created in the past 7 days, with its command, progress, parts left and last failure.

| Status | Meaning |
| --- | --- |
| **Active** | Still running, with no current failure |
| **Failing** | Its latest attempt failed and the part it failed on is still waiting. `system.mutations` keeps the last error for as long as a mutation is unfinished, so an old error alone is not shown as failing: the failed part must still be waiting or, when ClickHouse names no part, the failure must be at most 15 minutes old |
| **Failing · reason hidden** | It is failing, and ClickHouse did not give the reason. From ClickHouse 27.1 the reason is hidden from a login without `SELECT` on the table |
| **Done** | Finished |
| **Killed** | Stopped with `KILL MUTATION` |

Mutations that fail on the same part are tied together, and a failing one can be killed with approval: see [Stuck mutations](#stuck-mutations).

### Replication queue (`system.replication_queue`)

- Pending replication tasks per table
- Long-lived queue entries indicate a replica falling behind or a ZooKeeper/Keeper issue

### Per-replica status (`system.replicas`)

- Lag per replica (absolute and relative to the leader)
- Queue depth per replica

### Topology (`system.clusters`)

Shards and replicas of each cluster, with per-host health such as error counts — check it when lag or DDL points at one host.

### Insert backlog (`system.distribution_queue`)

Inserts into `Distributed` tables waiting to be sent to their shards. A growing backlog means a shard is unreachable or slow. (Shown as unavailable on servers without this table.)

### DDL queue (`system.distributed_ddl_queue`)

`ON CLUSTER` DDL from the last day per host, so a statement stuck or failed on one replica is visible.

### DDL simulator

Paste an `ALTER TABLE … UPDATE` or `ALTER TABLE … DELETE` to **estimate it before running it**: affected rows, parts and bytes rewritten, duration and disk needed. It only runs read-only estimate queries — it never executes the mutation — and accepts nothing but `UPDATE`/`DELETE` mutations.

## Stuck mutations

### Mutations stuck behind one part

A part goes through a table's mutations in order. When one mutation fails on a part, every later mutation of that table waits behind it on the same part, and ClickHouse writes the first one's error onto all of them. Three rows then show the same failure although only one mutation is broken.

The table ties them together: the oldest is marked **Oldest of N**, the others **Behind *id***. Start with the oldest. Open it to see the evidence:

- the part all of them name, and whether they report the same error (`system.mutations`)
- which one is the oldest (`create_time`)
- how many failed attempts on that part ClickHouse logged in the last hour (`system.part_log`; *Attempt count unavailable* when the log can't be read)
- the failure reason

A mutation that fails alone opens the same way.

### Kill a mutation

With `remediation:propose`, the opened row has **Propose kill**. It files a [fix](/docs/data-incidents/#fixes-with-approval) of type `kill_mutation` for that mutation. The fix is high-impact: it needs two approvers, it can't be rolled back (parts the mutation already rewrote stay rewritten), and after it runs CHouse UI checks that the mutation is no longer unfinished. Once a kill is proposed, the row shows the proposal and its state instead of the button. Like every fix it runs with the connection's [remediation credential](/docs/guide-approve-a-fix/), which needs the `ALTER` privilege of the mutation's own command on the table (`ALTER UPDATE`, `ALTER DELETE`, …) and `SELECT` on `system.mutations`.

Killing the oldest mutation of a stuck group lets the others continue. The catalog takes plain database and table names only; for other names, run `KILL MUTATION` yourself.

The view loads on ClickHouse 23.8, which has no `is_killed` column: *Killed* is not shown there.

## Blocked-task indicator strip

A compact strip aggregates the four "cluster is struggling" signals:

| Signal | Threshold behavior |
| --- | --- |
| Long queries | Queries running past a threshold |
| Long merges | Merges taking too long |
| Open mutations | Mutations pending too long |
| Max replica lag | The worst replica lag in the cluster |

A non-empty strip means: look at [parts](/docs/monitoring-parts/) and the tables below before trusting dashboards.

## Typical reads

| Strip state | Meaning | First check |
| --- | --- | --- |
| Empty | Machinery healthy | Nothing |
| Long merges + many parts | Ingest rate outpacing merges | Parts view, [schema advisor](/docs/monitoring-schema-advisor/) |
| Open mutations | Someone ran heavy ALTERs, or a mutation is stuck | Mutations table: look for **Failing** and **Oldest of N** |
| Max replica lag | A replica is behind | Per-replica panel; Keeper health in [Metrics → ZooKeeper](/docs/monitoring-metrics/) |

## Underlying data

| Table | Used for |
| --- | --- |
| `system.mutations` | Mutations panel |
| `system.part_log` | Failed attempts in an opened mutation |
| `system.replication_queue` | Queue panel |
| `system.replicas` | Replica lag/depth |
| `system.clusters` | Topology |
| `system.distribution_queue` | Insert backlog |
| `system.distributed_ddl_queue` | DDL queue |
| `system.query_log` | Long-query signal in the strip |

> **Tip:** Pair this tab with an alert on replica lag — the strip tells you when you're on the page; the alert tells you when to open the page. [Fleet rules](/docs/alerting/#fleet-rules) have no replica-lag threshold (they cover node memory, query memory, query duration and parts), so use a [panel alert](/docs/dashboards/#panel-alerts): create a dashboard from the **Replication** template and add an alert on its *Max replica delay* panel.
