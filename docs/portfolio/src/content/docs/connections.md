---
app: Admin › Connections
route: /admin/connections
permissions: connections:view
screenshot: admin-connections
---
# Connections

A **connection** is a ClickHouse server CHouse UI talks to. You can register many — one UI, many clusters — and switch between them. Manage them in **Admin › Connections** (`connections:view`; adding and changing needs `connections:edit`, removing `connections:delete`).

## Add a connection

1. **Admin › Connections › Add connection**.
2. Fill in:
   - **Connection name** — shown in the connection selector and on [Fleet](/docs/fleet/)
   - **Host** and **Port** — the ClickHouse HTTP interface, e.g. `clickhouse-server` and `8123` (`8443` with TLS)
   - **Username** and **Password** — encrypted with AES-256-GCM on the server and never sent to the browser
   - **Default database** (optional) — empty uses the server's default
   - **SSL / TLS** — connect over HTTPS
   - **Environment** (optional) — see [below](#environment)
3. **Test connection** shows the server version and latency, and checks the ClickHouse user against [every feature](#required-clickhouse-privileges). **Create** saves it once every required check passes.

`CLICKHOUSE_DEFAULT_URL`, `CLICKHOUSE_DEFAULT_USER` and `CLICKHOUSE_PRESET_URLS` pre-fill the form — see [Environment variables](/docs/configuration-env/#clickhouse-connection-defaults).

## Environment

![The Environment setting](/docs/img/app/admin-connection-environment.jpg "Mark a connection Production, Staging or Development")

**Environment** (*Not set*, *Production*, *Staging*, *Development*) labels what the connection is. A **Production** connection shows a badge in the list, and makes every AI change on it [one tier stricter](/docs/ai-approvals/#tiers): undoable changes ask once, and changes that ask once need a second approver. Leave it *Not set* for no effect.

## Who can use it

A new connection is invisible to non-admins until a [data access policy](/docs/data-access-rules/) with an allow rule for it is attached to their role. The list shows **who can reach** each connection. One connection can be the **default**, selected first for new sessions; a connection can be set **Inactive** to hide it without deleting it.

## Required ClickHouse privileges

**Test connection** checks the connection's ClickHouse user against what every feature needs — the explorer and editor, monitoring, Data Health, killing queries, changing tables in the default database, and ClickHouse users and roles — and lists each feature as granted or missing. **Create** and **Update** run the same check on the server, and save only when every required feature is granted.

On a shared login, the required features are the reading ones: the explorer and editor, monitoring and fleet, and Data Health and observability. A ClickHouse user that can only read can therefore be saved. See [a login that can only read](#a-login-that-can-only-read).

When a required feature is missing, the dialog says **Can't create this connection yet** (or **Can't save these changes yet**), opens each failing feature with its `GRANT` statements and a **Copy** button, and highlights the username. **Copy all grants** (**Copy required grants** when an optional feature is missing too) copies the script for the required features. Run it as a ClickHouse admin — or grant it to a role the user has — and press **Check again**; once every required feature passes, save.

Three features are **optional** on a shared login. Each is marked *Optional* in amber when it is missing, the connection saves with a warning, and the report lists under *You can save without it. Until it is granted, this won't work* what people lose:

| Optional feature | Grants | Without it |
| --- | --- | --- |
| **Query control** | `KILL QUERY` | Stopping a query that another ClickHouse user started. A login can always stop its own statements, which on a shared login is everything CHouse UI sent |
| **Data editing** | `CREATE TABLE`, `INSERT`, `ALTER TABLE`, `DROP TABLE` on the default database | Creating, altering and dropping tables and databases, importing files, statements that change data or schema in the SQL editor, scheduled queries that write to a table, and AI or MCP changes to data |
| **ClickHouse access admin** | `CREATE USER`, `ALTER USER`, `DROP USER`, `CREATE ROLE`, `ALTER ROLE`, `DROP ROLE`, `ROLE ADMIN` and reading `system.users`, `system.roles`, `system.grants`, `system.role_grants` | [ClickHouse users & roles](/docs/clickhouse-users-roles/) and the AI and MCP tools that list or change them. These grants let the user create other users, so you may not want to give them to CHouse UI |

A feature that needs a missing grant fails when someone uses it, with a permission error that names the grant ClickHouse asked for. On a [role-ceiling](/docs/connection-identity/) or [personal](/docs/personal-connections/) connection **Query control** stays required.

![A connection that can't be saved yet, with the grants to run](/docs/img/app/admin-connection-privileges.jpg "The ClickHouse user is missing required privileges: each failing feature lists its GRANT statements, and the optional ClickHouse access admin is marked in amber")

- **Editing** a connection checks again only when you change its host, port, user, password, SSL or default database; renaming it, or switching it on or off, doesn't. With the password field empty, the saved password is used — except when you change the host or port, or switch SSL off: then enter the password again, so the saved one never goes to another server.
- **Other databases** (information only) lists what the user can do in each database other than the default one — *Query and change*, *Query only* or *Some tables* — with the `GRANT` statements for full access. Data editing is only required on the default database, so this never blocks the save; open it when the user should work across several databases.

  ![Other databases, expanded](/docs/img/app/admin-connection-other-databases.jpg "Information only: what the user can do in each other database, with the grants for full access")
- A table the server doesn't have is shown as *not available* and doesn't count. A check that fails for another reason, such as a timeout, blocks the save until **Check again** gets through — unless it is in an optional feature.
- Existing connections keep working. **Test** on a row of the list warns when the user is missing something, optional features included.

The full list, how the check works and a script for a user that has everything are on [ClickHouse privileges](/docs/connection-privileges/).

### A login that can only read

Some teams give a UI a ClickHouse user that reads and changes nothing. Such a user can be a shared-login connection:

1. On **Test connection**, open **Read-only role** in the report and copy the script. It creates a role with `SELECT ON system.*` and `SHOW ON *.*`, grants it to the connection's user, and has a commented line for each database people should query.
2. Run it as a ClickHouse admin, press **Check again**, and save. The warning names the optional features that are off.

People can then browse, monitor and run `SELECT`; a statement that changes data is refused by ClickHouse. What those grants let everyone on the connection see (other users' query text in `system.query_log`, for one) is covered in [Least-privilege grants for a monitoring login](/docs/guide-monitoring-login-grants/).

If the user's settings profile is itself read-only, the report says so under **Read-only profile**:

- **`readonly = 2`** works as usual. ClickHouse refuses every write, whatever is granted.
- **`readonly = 1`** works with limits. ClickHouse refuses any setting sent with a request, so CHouse UI sends this login's requests without settings and does itself what it can. Prefer `readonly = 2` where you can.

| On a `readonly = 1` login | What happens |
| --- | --- |
| Who ran a statement | Still known: it is read from the query id, which is not a setting. `log_comment` is not sent, so the statement log has no CHouse tags (source, dashboard, agent) for this login |
| HTTP parameters (`default_format`, `wait_end_of_query`, session parameters) | Still sent: ClickHouse reads these in the HTTP layer rather than as settings, so SQL access checks (`EXPLAIN AST` via `default_format`) and format selection keep working |
| Time limit (`max_execution_time`) | Kept by CHouse UI: a statement that passes it is stopped (`KILL QUERY`) with a message that says so. It covers the wait for the answer, not the reading of a result that is already arriving |
| Result rows and size (`max_result_rows`, `max_result_bytes`, `result_overflow_mode`) | Kept by CHouse UI: it reads the result a row at a time, stops at the cap and stops the statement. The editor's row limit, the 10,000-row / 10 MB default of CHouse's own reads and a dashboard panel's limit all hold. Size is counted on the response text, so it can differ a little from ClickHouse's own count |
| How much a statement may read (`max_rows_to_read`, `max_bytes_to_read`, `read_overflow_mode`) | **Not applied.** A dashboard panel's 20 GiB read limit, a scheduled query's row-read limit and the row sample behind an AI table description are not enforced; such a statement runs until its time limit |
| Memory and priority (`max_memory_usage`, `priority`) | **Not applied** (scheduled queries send them) |
| Rows read and bytes read shown after a query | May read 0 or less than the true figure: the result is read as a stream of rows, which carries no totals, and ClickHouse writes its summary header before the statement has finished |
| Writes | Refused by ClickHouse, with the read-only message |

To get the limits CHouse UI can't apply, set them in the login's own settings profile in ClickHouse (`max_rows_to_read`, `max_bytes_to_read`, `max_memory_usage`), or use `readonly = 2`. A [personal connection](/docs/personal-connections/) does not support a `readonly = 1` login.

## Collection schedule

The observability collectors read every connection's system tables on a schedule — see [How data is watched](/docs/data-observability/#how-often-it-runs). **Collection schedule** in the page header sets how often each collector runs for **every connection**; a connection's **Edit** dialog sets its **own** schedule, which wins over that. Reading the schedule needs `connections:view`, changing it `connections:edit`.

![The Collection schedule sheet](/docs/img/app/admin-connections-schedule.jpg "Collection schedule: how often each collector runs, for every connection")

For each collector you choose:

- **Runs** — how often, from its fastest allowed interval up to once a day. *Inherit* follows the setting for every connection, or the built-in interval.
- **State** — *Running* or *Paused*. A paused collector stops reading that server and its Data pages stop updating; the Data page's status chip turns amber and names it. *Fleet health* can't be paused (Monitoring and alerts depend on it), and it runs once for all connections, so it has no per-connection setting.

Next to each collector you see its last run on that connection — how long it took, how many queries it ran and how much it read — and **Read per day**: that read multiplied by the runs a day at the chosen interval. In the schedule for every connection, **Read per day** is summed over the active connections. Changes apply within a few seconds on every server, with no restart, and are recorded in the audit log as `observe.collectors_update`.

## Kind: shared login, role ceiling or personal

A connection is a **shared login** unless a super admin chooses another kind, when creating it or later. On a **role ceiling** its ClickHouse user holds no grant and each person is limited to the ClickHouse role mapped to their CHouse role. On a **personal** connection each person's statements run as their own ClickHouse user.

A connection opens in one panel with three tabs: **General** (name, environment, active, default), **ClickHouse login** (kind, host, port, TLS, user, password, default database, roles and access contact) and **Who can query** (the role map, the person links, or the data access policies that apply). Each tab saves on its own, and **Test** on the login tab runs the checks without saving. Admins can create and edit shared-login connections; on the other kinds they see the login tab read-only. The **Who can query** column of the list says, for each connection, whether everyone it is meant for can use it; click it to open that tab.

![Admin › Connections with the Login and Who can query columns](/docs/img/app/admin-connections-list.jpg "Each connection's kind, the health of its login, and who can query it: a role-ceiling connection with 2 of 4 roles mapped, a shared login that is ready, and a personal connection with a link waiting for its grant") See [Connection kinds and the role ceiling](/docs/connection-identity/) and [Personal connections](/docs/personal-connections/).

## Remediation credential

In the same dialog, **Remediation credential** stores a second ClickHouse login, used only to run approved [fixes](/docs/data-incidents/#set-up-fixes-for-a-connection). It is encrypted like the main password and can be removed at any time; without it, fixes can't run on this connection.

## Grant the connection user what your team needs

The connection user's ClickHouse rights are the outer limit: CHouse UI's [permissions](/docs/permissions/) and data access can only narrow them.

| Team need | ClickHouse grant |
| --- | --- |
| Query and explore | `SELECT` on the databases people use |
| Monitoring and data observability | Read access to the `system` tables on [ClickHouse privileges](/docs/connection-privileges/) |
| Loading data, scheduled-query destinations | `INSERT` (and `CREATE TABLE` for create-if-missing) on target databases |
| Schema management in the Explorer | `CREATE`, `ALTER`, `DROP` on target databases |
| Codec trials and upgrade checks | Write access to the scratch database (`chouse_scratch`) |
| [ClickHouse users & roles](/docs/clickhouse-users-roles/) | `access_management` |

Fixes don't need any of these on the main user — they use the remediation credential.

## Credentials at rest

Connection passwords are encrypted with `RBAC_ENCRYPTION_KEY` and `RBAC_ENCRYPTION_SALT`. If those change, stored passwords can't be decrypted and must be entered again — see [Secrets](/docs/configuration-secrets/).
