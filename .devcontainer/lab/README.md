# .devcontainer/lab

## Overview

The CHouse UI lab: a private, disposable copy of CHouse UI with four
ClickHouse servers on different versions (26.5, 26.3, 25.8, 23.8), sample data,
example content for every area and four [scenarios](#scenarios) for the screens to explain. Visitors open it in
their own GitHub Codespace from the README badge, the landing page's "Run your
own lab" button or the docs page *Try the lab*. The same stack runs in CI
(`.github/workflows/lab.yml`) and on any machine with Docker. It runs the
**published** CHouse UI image and changes no app code. See ADR 0032
(`docs/adr/0032-codespaces-lab.md`).

## Interface

- `[devcontainer.json]` - the Codespaces definition: Ubuntu base image with docker-in-docker, a 2-CPU / 8 GB machine, port 5521 forwarded and opened in the browser, optional `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` secrets, `up.sh` on every start, `WELCOME.md` opened.
- `[up.sh]` - starts the lab and prints the sign-in banner. Inputs: `CHOUSE_IMAGE`, `CLICKHOUSE_IMAGE_26_5`, `CLICKHOUSE_IMAGE_26_3`, `CLICKHOUSE_IMAGE_25_8`, `CLICKHOUSE_IMAGE_23_8`, `LAB_URL`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `LAB_AI_MODEL`. Exit status is the loader's.
- `[compose.yml]` - project `chouse-lab`: services `chouse-ui`, `clickhouse-26-5`, `clickhouse-26-3`, `clickhouse-25-8`, `clickhouse-23-8`, one `load-*` per server, and `seed` (profile `tools`, run on demand).
- `[load.sh]` - the query-load loop run by each `load-*` service; its first argument is the server's host. With `delayed-inserts` as the second argument (the default server's service only) it also runs `tiny_batch_writer`, the writer and upkeep of the delayed-inserts scenario.
- `[WELCOME.md]` - the visitor guide opened in the codespace.
- Subdirectory: [seed](./seed/README.md) - the loader, the scenarios, the showcase content and the smoke check.

## Invariants

- No fixed secrets: `up.sh` writes `.env` (mode 600, gitignored) with random `JWT_SECRET`, `RBAC_ENCRYPTION_KEY`, `RBAC_ENCRYPTION_SALT`, admin password and ClickHouse password on the first run, and `compose.yml` refuses to start without them (`${VAR:?}`) `[up.sh:rand_hex]`, `[compose.yml:JWT_SECRET]`.
- A leftover lab whose `.env` is gone is removed before a fresh start, because its encrypted data can't be read with new secrets `[up.sh:PROJECT]`.
- CORS is pinned to the lab's own origins: the codespace URL (or `LAB_URL`), `localhost:5521` and `127.0.0.1:5521`, rewritten on every run, never `*` `[up.sh:lab_url]`.
- AI keys pass through from the environment to the `seed` run only; they are never written to `.env` `[compose.yml:OPENAI_API_KEY]`.
- `up.sh` is safe to run again: secrets are reused and the loader skips anything that exists `[up.sh:compose]`.
- The load talks to ClickHouse directly, not through the CHouse API, so it is never rate limited or audited; every query carries a `lab:` log comment `[load.sh:ch]`.
- Four ClickHouse servers, one per version under test (`26.5-alpine`, `26.3.63.123-alpine`, `25.8-alpine`, `23.8-alpine`), share one config: memory-capped at 1 GB each for the 8 GB machine, with `part_log` on so Data can learn write patterns `[compose.yml:clickhouse_low_memory]`. The hosts and versions match `LAB_SERVERS` in `seed/lib.ts`, which the smoke check verifies against each server's `version()`.
- A service's own `environment:` replaces the anchor's environment, so each `load-*` service names its server with `command:` instead `[compose.yml:load-26-5]`.
- `shop.page_events` can't reach its reject threshold (400 parts in one partition): a partition holds one minute of writes, and the writer's 0.4 s pause caps that at 150 inserts. The writer stops while the table has more than 1,500 active parts or the upkeep query gets no answer `[load.sh:tiny_batch_writer]`.
- The scenarios create ClickHouse users with narrow grants and no fixed password: `page_tracker` (insert into `shop.page_events` only) and `lab_readonly` (read only) use the lab's random ClickHouse password; `lab_alert_sink` (insert into `lab.alert_sink` only) uses a password derived from it (the first 32 hex digits of a SHA-256 over a fixed label and that password), because that one is visible in the webhook channel's URL to anyone who may view channels `[seed/scenarios.ts:alertSinkPassword]`. The digest has no salt and needs none here: the lab's ClickHouse password is never a default. `up.sh` writes 128 random bits per lab, `compose.yml` does not start without them and the loader refuses an empty one `[seed/lib.ts:readConfig]`, so the digest cannot be guessed back. Start the lab with `up.sh`; a hand-chosen short password would lose that.
- The stuck mutations are queued only while `system.mutations` has no row for `shop.returns`, so a second run never queues them again, including after a visitor resolved them `[seed/scenarios.ts:ensureStuckMutations]`.

## Side Effects

- Docker: pulls the CHouse UI and ClickHouse images, creates the `chouse-lab` project with volumes `chouse-data`, `clickhouse-26-5-data`, `clickhouse-26-3-data`, `clickhouse-25-8-data` and `clickhouse-23-8-data`, and publishes port 5521.
- Files: `.devcontainer/lab/.env` and `.devcontainer/lab/.state/` (`seed.json`, `login.txt`, `banner.txt`), all gitignored.
- Each `load-*` service writes about 500 rows to `shop.orders_raw` on its server every 30 seconds.
- On the default server, `load-26-5` also writes one to seven rows to `shop.page_events` about 100 times a minute, merges that table's closed partitions once a minute and drops its partitions after 15 minutes (a few hundred parts and a few thousand rows at any time).
- On the default server, three mutations on `shop.returns` fail and are retried by ClickHouse until one is killed. Each retry adds a row to `system.part_log` and a line to the server log.
- Alerts sent to the *Lab alert sink* channel become rows of `lab.alert_sink` on the default server, kept for 7 days.
- With an AI key, the visitor's provider is called (and bills the visitor) when they use AI features.

## Scenarios

Four situations are kept ready in ClickHouse so the screens that explain them have something real to show. `seed/scenarios.ts` creates them; all but the read-only login live on the default server (26.5).

| Scenario | What it is | Where to look |
|---|---|---|
| Delayed inserts | `shop.page_events` sits above its delay threshold and below its reject threshold, fed by a writer that sends tiny batches | **Monitoring › Metrics › Parts pressure**, **Data › Pipelines**, the *Merges and parts* dashboard |
| Three mutations, one stuck part | Three unfinished mutations on `shop.returns`, all failing on the same part | **Monitoring › Cluster › Mutations** |
| Read-only login | ClickHouse user `lab_readonly` on the 26.3 server | **Admin › Connections › Test connection** |
| Alert sink | A webhook channel that writes into `lab.alert_sink` | **Admin › Alerting**, the *Merges and parts* and *Replication* dashboards |

### Delayed inserts

ClickHouse delays an insert when the fullest partition of the table has more active parts than `parts_to_delay_insert` (1,000 by default) and rejects it above `parts_to_throw_insert` (3,000). The count is taken from the fullest partition, but the delay then applies to every insert into the table.

`shop.page_events` is built to stay between the two:

- Its own settings lower the thresholds to 40 and 400.
- It has one partition per minute (`PARTITION BY toStartOfMinute(event_time)`), so parts only pile up in the current minute.
- `max_bytes_to_merge_at_max_space_in_pool = 1` means no part is small enough for a background merge, so nothing merges on its own.
- The writer in `load.sh` inserts one to seven rows about 100 times a minute, each insert making one part. It connects over HTTP as the ClickHouse user `page_tracker` with the User-Agent `page-tracker/1.4`, so it is told apart from the lab's other load (user `admin`).
- Once a minute the same loop, as `admin`, merges every partition older than the last full minute into one part (`OPTIMIZE … PARTITION ID … FINAL`) and drops partitions older than 15 minutes.

The newest full minute is therefore never merged before the next one is complete, and the fullest partition holds about 100 parts all the time. Measured on ClickHouse 23.8, 25.8 and 26.5: 102 to 123 parts in the fullest partition, every insert delayed (inserts took 0.14 to 0.24 s), none rejected in 16 minutes, and at most 16 partitions and under 200 KiB on disk once old partitions are being dropped. Over a 5-minute window, inserts create about 510 parts and merges remove about 505, so the table is not heading for the reject threshold.

In the first minute after a start, and for a minute after the codespace resumes, the table is below the delay threshold.

### Three mutations, one stuck part

`shop.returns` has three parts, one per month. One row in the middle part has `quantity_text = 'two'`. The loader queues, in this order:

1. `ALTER TABLE shop.returns UPDATE quantity = toUInt32(quantity_text) WHERE 1`, which fails on that part every time it is tried (`Cannot parse string 'two' as UInt32`);
2. `ALTER TABLE shop.returns UPDATE reason = lower(reason) WHERE 1`;
3. `ALTER TABLE shop.returns DELETE WHERE status = 'test'`.

A part goes through a table's mutations in order, so the two valid mutations can't pass the first one on that part. `system.mutations` shows all three unfinished with the same `latest_failed_part` and the first one's error; the other two parts finish all three. Killing the first mutation lets the other two finish within seconds; the middle part then keeps `quantity = 0`:

```sql
KILL MUTATION WHERE database = 'shop' AND table = 'returns' AND mutation_id = 'mutation_4.txt';
```

(Read the real `mutation_id` from `system.mutations`; it is the oldest row.)

To put the scenario back, drop the table and run the loader again:

```bash
docker exec chouse-lab-clickhouse-26-5-1 sh -c 'clickhouse-client --user admin --password "$CLICKHOUSE_PASSWORD" -q "DROP TABLE IF EXISTS shop.returns SYNC"' && bash .devcontainer/lab/up.sh
```

The scenario runs only on the 26.5 server. ClickHouse 23.8 retries a failed mutation several times a second without backing off (26 failed attempts in 5 seconds when measured), which would fill `system.part_log` and the server log there.

### Read-only login

`lab_readonly` exists on the 26.3 server only, with `SELECT ON system.*`, `SHOW ON *.*`, `SELECT ON shop.*` and `SELECT ON analytics.*`. It has no `readonly` setting, so every build can use it: CHouse UI before 3.19 does not work with a login whose profile has `readonly = 1`, which refuses the per-query settings those builds send. Its password is the lab's ClickHouse password:

```bash
grep '^CLICKHOUSE_PASSWORD=' .devcontainer/lab/.env
```

To see what CHouse UI makes of such a login, open **Admin › Connections › Add connection** and enter host `clickhouse-26-3`, port `8123`, user `lab_readonly`, that password, SSL off, then press **Test connection**. The privilege report lists what the login can and can't serve.

The loader does not create this connection, because whether it can be saved depends on the build the lab runs:

- **CHouse UI 3.19 and newer** save it as a shared login, with a warning that names the optional features that are off (stopping other users' queries, data editing, ClickHouse access admin). The report also offers a read-only role script.
- **CHouse UI 3.18.x** tests the login but refuses to save it (`PRIVILEGES_MISSING`: `KILL QUERY` and the table-editing privileges), so creating it from the loader would fail there.

The lab runs `ghcr.io/daun-gatal/chouse-ui:latest` unless `CHOUSE_IMAGE` says otherwise, so a visitor gets whichever of the two the latest release is.

### Alert sink

The *Lab alert sink* channel is a webhook whose URL is ClickHouse's own HTTP interface on the default server: each notification is inserted as one row of `lab.alert_sink` (`INSERT … FORMAT JSONAsString`), as the user `lab_alert_sink`, which can do nothing else. Nothing leaves the lab. Read what was sent with `SELECT * FROM lab.alert_sink ORDER BY received_at DESC`. A new *Lab fleet thresholds* rule notifies this channel; a rule from an earlier lab is left as it was.

### Which CHouse UI build the scenarios need

The loader, the load and the smoke check use only API routes and ClickHouse features that the published image has, and were run against `ghcr.io/daun-gatal/chouse-ui:latest` (3.18.3). What each screen makes of a scenario depends on the build the lab runs (`CHOUSE_IMAGE`). From 3.19, Parts pressure shows `shop.page_events` as **Delaying** between its two thresholds and opens to its insert sizes and writer, the Mutations table ties the three mutations together and offers **Propose kill** on the oldest, the Fleet strip lists both, and the read-only login can be saved. On 3.18.3, Parts pressure lists `shop.page_events` against its reject threshold only and has no "delaying" state, and the fleet rule reports the table as heading for the limit (it sent `~30m to parts limit` two minutes after the lab started), because that build counts one part removed per merge.

To run the lab on a build that is not published, such as this checkout, build an image and name it. `up.sh` does not pull an image that already exists locally:

```bash
docker build -t chouse-ui:dev .
CHOUSE_IMAGE=chouse-ui:dev bash .devcontainer/lab/up.sh
```

`.github/workflows/lab.yml` does the same for a pull request that changes the server or the Dockerfile.

## Verification

- Run: `bunx vitest run .devcontainer/lab/seed` (unit tests for the loader and smoke check)
- Type-check: `bunx tsc -p .devcontainer/lab/seed/tsconfig.json`
- Whole stack (Docker): `bash .devcontainer/lab/up.sh && docker compose -p chouse-lab -f .devcontainer/lab/compose.yml run --rm -T seed /lab/smoke.ts`, then `docker compose -p chouse-lab down -v`; CI runs the same in `.github/workflows/lab.yml`.
