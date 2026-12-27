# Least-privilege ClickHouse grants for a monitoring login

A monitoring tool needs a ClickHouse login that can read how the server is doing and change nothing. This guide lists the grants such a login needs, what each one unlocks, and what the login can still see that you might not expect. It applies to any tool, not only CHouse UI.

Every statement and result below was run on ClickHouse 25.8 and 23.8 with the configuration their official Docker images ship. Where the two differ, the guide says so. One point about ClickHouse 27.1 is marked as not tested here.

## The three grants

| Grant | What it unlocks | Without it |
| --- | --- | --- |
| `SELECT ON system.*` | Reading `system.query_log`, `system.processes`, `system.parts`, `system.mutations`, `system.replicas` and the other system tables | On 25.8 the query is refused (`ACCESS_DENIED`, code 497). On 23.8 it may still work; see [below](#238-against-newer-versions) |
| `SHOW ON *.*` | Rows about your own databases in `system.tables`, `system.columns`, `system.parts` and `system.mutations`, and `SHOW CREATE TABLE` | No error. The tables answer with **zero rows** for every database but `system` |
| `SELECT` on the tables you want analysed | `EXPLAIN` of a query on those tables (`EXPLAIN indexes = 1`, `EXPLAIN ESTIMATE`) | `EXPLAIN` is refused, naming the columns it needs |

The second row is the one that surprises people. A login with only `SELECT ON system.*` can read `system.parts`, and gets an empty result:

```sql
-- as a login with SELECT ON system.* only
SELECT count() FROM system.parts WHERE database = 'shop';      -- 0
SELECT count() FROM system.mutations WHERE database = 'shop';  -- 0
SELECT count() FROM system.tables WHERE database = 'shop';     -- 0
```

ClickHouse filters these tables to the databases and tables the login is allowed to see. A dashboard built on that login shows no parts, no mutations and no tables, with no error to explain why. `SHOW ON *.*` makes the rows appear. It does not let the login read the tables' data: `SELECT count() FROM shop.returns` is still refused.

`SELECT` on your own tables is optional. Grant it only on the databases where you want query plans explained, and remember that it is a real read grant: the login can then read that data.

From ClickHouse 27.1, `system.mutations.latest_fail_reason` is empty unless the login also has `SELECT` on the table the mutation belongs to. This was not tested here (27.1 was not available); on 25.8 and 23.8 the failure text is visible with `SHOW` alone.

## What the login can see

Read access to the system tables is access to more than metrics.

- **Every user's query text.** `system.query_log` holds the statements of all users, with their literals. A query such as `SELECT 'api_key=sk-live-123'` is stored exactly as written. The password in a `CREATE USER … IDENTIFIED BY` statement is not stored.
- **Queries that are running now.** `system.processes` shows other users' statements while they run, again with their literals.
- **Data values inside error messages.** A failed mutation or merge records its exception in `system.part_log` and in `system.mutations.latest_fail_reason`. An error such as `Cannot parse string 'two' as UInt32` quotes the value from the row that failed.
- **Table definitions.** `SHOW ON *.*` allows `SHOW CREATE TABLE` for every table.
- **Users and grants, on newer versions.** On 25.8, `SELECT ON system.*` was enough to read `system.users` and `system.grants` (names, allowed hosts, authentication type, grants). On 23.8 the same queries were refused without `SHOW USERS`.

Give the login to the same people you would let read the query log.

## What the login can't do

With the three grants and nothing else, each of these was refused on both versions:

| Statement | Refused with |
| --- | --- |
| `INSERT`, `CREATE TABLE` | `ACCESS_DENIED`: missing `INSERT` / `CREATE TABLE` |
| `OPTIMIZE TABLE` | `ACCESS_DENIED`: missing `OPTIMIZE` |
| `KILL MUTATION` | `Not allowed to kill mutation`: it needs the `ALTER` privilege the mutation itself needed |
| `KILL QUERY` on another user's query | `attempts to kill query created by` the other user |
| `SYSTEM FLUSH LOGS` | `ACCESS_DENIED`: missing `SYSTEM FLUSH LOGS` |

The last one matters when reading: `system.query_log` and `system.part_log` are written in batches (every 7.5 seconds by default), so the newest events are a few seconds behind and this login can't force a flush.

## `readonly = 1` or `readonly = 2`

The `readonly` setting is a second lock, on top of grants. Set on the user, it can't be removed by that user.

| | `readonly = 1` | `readonly = 2` |
| --- | --- | --- |
| Reads | Allowed | Allowed |
| Writes, even with an `INSERT` grant | Refused: `Cannot execute query in readonly mode` (code 164) | Refused the same way |
| Changing a setting for one query | **Refused**: `Cannot modify 'log_comment' setting in readonly mode` (code 164) | Allowed |
| Setting `readonly` back to `0` | Refused | Refused |

`readonly = 1` breaks most tools, because most tools attach settings to their queries: a log comment so the query can be found later, a time limit, a row limit. All three ways of passing a setting were refused with `readonly = 1`: a client option (`--log_comment`), a `SETTINGS` clause, and an HTTP URL parameter. A query with no settings at all still ran.

Use `readonly = 2` when you want the second lock. It keeps the login from writing even if someone later grants it more by mistake, and it leaves the login free to change settings, including limits such as `max_execution_time` and `max_memory_usage`.

Without any `readonly` setting, the grants alone already refuse every write. The setting is protection against a future grant, not a replacement for narrow grants.

## 23.8 against newer versions

- **System tables may be open to everyone on 23.8.** The `config.xml` in the 23.8 image sets `select_from_system_db_requires_grant` to `false`, and the 25.8 image sets it to `true`. With `false`, a user with no grants at all read every user's statements from `system.query_log`. Check your own server's value; if it is `false`, the `SELECT ON system.*` grant is not what protects those tables.
- **Columns missing from `system.mutations`.** 23.8 has no `is_killed` and no `latest_fail_error_code_name`. A query that names them fails there.
- **System tables that don't exist yet.** The 25.8 server had tables the 23.8 server did not, for example `system.error_log`, `system.query_metric_log`, `system.view_refreshes` and `system.detached_tables`. `GRANT SELECT ON system.*` covers whatever a version has. A grant on one named table that doesn't exist is accepted without an error on both versions, so a per-table script doesn't fail on an older server either.
- **`system.users` and `system.grants`** need `SHOW USERS` (and `SHOW ROLES` for grants) on 23.8, as noted above.

## The role script

Run as a ClickHouse administrator. Change the password, and replace `shop` with each database whose queries you want explained, or drop that line.

```sql
CREATE ROLE IF NOT EXISTS monitoring_readonly;

-- The system tables
GRANT SELECT ON system.* TO monitoring_readonly;
-- So system.tables, system.parts and system.mutations list your databases
GRANT SHOW ON *.* TO monitoring_readonly;
-- Optional, per database: EXPLAIN on its tables (this also lets the login read them)
GRANT SELECT ON shop.* TO monitoring_readonly;

CREATE USER IF NOT EXISTS monitoring
  IDENTIFIED WITH sha256_password BY 'change-me'
  SETTINGS readonly = 2;
GRANT monitoring_readonly TO monitoring;
SET DEFAULT ROLE monitoring_readonly TO monitoring;
```

The script can be run again: the second run changes nothing.

## Check it yourself

Sign in as the new login and run these. The comments give the result on both tested versions.

```sql
SHOW GRANTS;
-- GRANT monitoring_readonly TO monitoring

SELECT value FROM system.settings WHERE name = 'readonly';
-- 2

-- More than zero only with SHOW ON *.*
SELECT count() FROM system.parts WHERE active AND database != 'system';

-- Other users' statements are visible
SELECT count() FROM system.query_log WHERE user != currentUser();

-- A per-query setting works with readonly = 2, and fails with code 164 under readonly = 1
SELECT 1 SETTINGS log_comment = 'check';

-- Both refused with ACCESS_DENIED
CREATE TABLE default.should_fail (a UInt8) ENGINE = Memory;
SYSTEM FLUSH LOGS;
```

Then, as an administrator, check what the server itself allows without grants:

```sql
CREATE USER IF NOT EXISTS no_grants IDENTIFIED WITH sha256_password BY 'change-me-too';
```

Sign in as `no_grants` and run `SELECT count() FROM system.query_log`. If it returns a number, any user on this server can read the query log, whatever you grant the monitoring login. Drop the user afterwards (`DROP USER no_grants`).

## Using the login with CHouse UI

From 3.19 a login like this one can be saved as a shared-login [connection](/docs/connections/#a-login-that-can-only-read). **Test connection** reports, feature by feature, what the login can and can't do, with the `GRANT` statements for what is missing. The reading side is what a connection requires: the explorer, Monitoring, Fleet and Data. Killing other users' queries, editing tables and managing ClickHouse users are optional, and the report lists what stops working without them. It also offers a **Read-only role** script with the grants above.

CHouse UI reads more system tables than a typical dashboard, so check the report before saving: on ClickHouse 23.8, reading `system.settings_profile_elements` also needed `SHOW SETTINGS PROFILES ON *.*`, which the script includes. [ClickHouse privileges](/docs/connection-privileges/) lists every table.

Both `readonly` levels work. With `readonly = 2` nothing changes. With `readonly = 1` CHouse UI sends the login's requests without settings: statements are still attributed by query id, and CHouse UI keeps the time limit and the result's row and size caps itself. It cannot limit how much a statement reads or how much memory it uses (`max_rows_to_read`, `max_bytes_to_read`, `max_memory_usage`), so set those in the login's settings profile — see [the full list](/docs/connections/#a-login-that-can-only-read). `readonly = 2` remains the better choice, for the reasons in the `readonly` section above.
