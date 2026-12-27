# What's new in 3.19

3.19 finishes screens that were already there. Each one now says why a number is what it is, links to the page that owns the problem, and offers the action that fixes it. It also lets a ClickHouse login that can only read be used as a connection ([ADR 0036](https://github.com/daun-gatal/chouse-ui/blob/main/docs/adr/0036-finish-and-connect.md)).

## Highlights

**Parts pressure counts parts, and shows both thresholds** — The rate used to compare new parts with merge events, so a table that merged ten parts at a time looked like it was falling behind. It now counts the parts merges remove. Each table shows its delay and reject thresholds, says when ClickHouse is **Delaying** or **Rejecting** inserts, and says when the limit does not apply because the parts are large. Open a row to see how big the table's inserts are, who writes it, and what the limit means in its own numbers. → [Parts pressure](/docs/monitoring-metrics/#parts-pressure)

**Stuck mutations are tied together, and can be killed with approval** — When one mutation fails on a part, ClickHouse writes the same error onto every mutation queued behind it. The Mutations table now marks the oldest (**Oldest of N**) and the ones waiting (**Behind**), shows *Failing* only while the failure is current, and opens the oldest to show the evidence. **Propose kill** files a fix that two approvers must accept. The view also loads on ClickHouse 23.8, where it failed before. → [Mutations](/docs/monitoring-cluster-activity/#mutations-stuck-behind-one-part)

**Needs attention, at the top of Fleet** — One strip lists open incidents, failed scheduled queries, unreachable nodes, replication trouble and tables that are rejecting, delaying or about to hit the parts limit, each with a link to the page that owns it. It needs no AI model, and it only lists what you could open yourself. Chobi's **Now** tab lists the same conditions. → [Fleet](/docs/fleet/#needs-attention)

**Recommended alerts on template dashboards** — Dashboards made from the *ClickHouse overview*, *Replication* and *Merges and parts* templates offer alerts for replica delay, read-only replicas and parts in one partition. You pick the channel; what is created are ordinary panel alerts. A new alert on any panel now starts at the threshold the panel already draws. → [Recommended alerts](/docs/dashboards/#recommended-alerts)

**Download the whole result** — The SQL editor's export has a **Whole result** mode for a `SELECT`: the server runs the query again and streams a CSV, TSV or JSON Lines file, up to 1,000,000 rows, 500 MB or 10 minutes. It passes the same access checks as running the query. → [Exports](/docs/explorer-export/)

**A ClickHouse login that can only read can be a connection** — On a shared login, only the reading features are required to save. Stopping other users' queries and editing data are optional now, like ClickHouse access admin: the report lists what stops working and offers a read-only role script. A login whose profile has `readonly = 1` works too. → [A login that can only read](/docs/connections/#a-login-that-can-only-read), [Least-privilege grants for a monitoring login](/docs/guide-monitoring-login-grants/)

**Audit events on stdout** — With `AUDIT_LOG_STDOUT=true`, every audit event is also written as one JSON line marked `"audit": true`, so a log shipper can forward it (secret keys are redacted, SQL string literals become `'?'`, and email and IP stay off unless `AUDIT_LOG_STDOUT_PII=true`). The database stays the record. → [Audit logging](/docs/audit-log/#audit-events-on-stdout)

**Smaller things** — Explain › Plan links a table read to that table's Datasets page, which now shows each filtered column's share of filters and its place in the sorting key. Metrics and Cluster say which node of a cluster they read. Usage cost counts a multi-table query once and applies the CPU rate. The lab has a table with delayed inserts, three stuck mutations and a read-only login to try all of this on. → [Visual EXPLAIN](/docs/workspace-explain/#from-a-table-read-to-its-filters), [Capacity](/docs/monitoring-capacity/#cost-rates), [Try the lab](/docs/try-the-lab/#what-to-look-at)

## Upgrading from 3.18

The RBAC database gains one column, `obs_usage_rollups.cpu_seconds`, for the CPU time behind usage cost. It is added automatically at start-up. Check these:

| What changed | What to do |
| --- | --- |
| Parts pressure rates, **Net/min** and **ETA to limit** change, because the old arithmetic was wrong. The Fleet **Parts limit ETA** tile and `chouse metrics parts-pressure` change with them | Nothing to do. Expect fewer tables to show an ETA: a table that merges several parts at a time no longer reads as heading for the limit |
| The fleet rule's **Parts ETA min** threshold uses the corrected numbers. A table already at its reject threshold and still gaining parts counts as 0 minutes; a table whose parts are too large for the limit to apply never fires | Review the threshold if you tuned it against the old numbers. Expect fewer of these alerts |
| When ClickHouse reports no `parts_to_throw_insert`, the fallback reject threshold is 3,000 (ClickHouse's default), not 300. A table's `inactive_parts_to_throw_insert` setting is no longer read as its reject threshold | Nothing to do. Tables that showed a threshold of 300, or the value of their inactive-parts setting, now show the real one |
| `GET /api/metrics/parts-pressure` rows gain `merges_per_min`, `parts_to_delay_insert`, `max_avg_part_size_for_too_many_parts`, `avg_part_bytes` and `state`. `merge_parts_per_min` now means parts merged away per minute, not merges per minute | Update scripts that read `merge_parts_per_min` as a merge count; use `merges_per_min` for that |
| A new panel alert starts at the panel's lowest display threshold with **≥**, not at **> 0** | Nothing to do. Existing alerts are unchanged. Check the value before saving a new one |
| The command palette's **Fleet** entry and the landing page after sign-in need `fleet:view`, the permission the Fleet page itself asks for. They used to follow `connections:view` | Nothing to do. Someone with `connections:view` but not `fleet:view` now lands on Home instead of a "no access" page, and no longer sees a Fleet entry that would not open. Give `fleet:view` to roles that should see Fleet |
| A shared-login connection saves when its ClickHouse user holds the reading privileges. **Query control** (`KILL QUERY`) and **Data editing** no longer block the save; they warn | Nothing to do for existing connections. Read the warning when you save one: it lists what won't work. Role-ceiling and personal connections are checked as before |
| In the privilege report, `ok` is true for a shared login that lacks `KILL QUERY` or the data-editing grants | A script that reads `ok` from `chouse connection test` to mean "can write" should read `complete`, or the feature it needs, instead |
| A login whose profile has `readonly = 1` now works. CHouse UI sends its requests without settings and keeps the time limit and the result's row and size caps itself | Nothing to do. ClickHouse is not told how much a statement may read or use on such a login (`max_rows_to_read`, `max_bytes_to_read`, `max_memory_usage`); set those in the login's settings profile, or use `readonly = 2` |
| New setting `AUDIT_LOG_STDOUT` (YAML `audit.log_stdout`, Helm `audit.logStdout`), off by default | Turn it on if you forward logs to a SIEM. Lines are written at `info` whatever `LOG_LEVEL` is. Email and IP addresses are left out unless you also set `AUDIT_LOG_STDOUT_PII` |
| On Fleet, the text of other people's running statements and of recent exceptions is shown only with `query:history:view:all` | Give that permission to roles that should keep seeing it. Everyone else still sees who, how long, how much memory and the error code |
| CSV and TSV exports put a single quote in front of a text cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return | A script that reads those files back should expect the quote on such text. Numbers and JSON output are unchanged |
| Usage cost adds CPU-hours × your **Per CPU-hour** rate, and counts a query that reads several tables once | Check the **Per CPU-hour** rate under **Cost rates**: it was not applied before, so a value set long ago now counts. Days collected before the upgrade have no CPU time |
| Helm chart 2.2.0 adds `audit.logStdout` and `audit.logStdoutPii` | Nothing to do unless you want it. Don't set `config.audit` at the same time; the chart refuses both |

The full list of changes is in the [changelog](https://github.com/daun-gatal/chouse-ui/blob/main/CHANGELOG.md).
