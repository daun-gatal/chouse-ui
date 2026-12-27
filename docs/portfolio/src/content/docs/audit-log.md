---
app: Admin › Audit logs
route: /admin/audit
permissions: audit:view
screenshot: admin-audit
---
# Audit logging

CHouse UI records user actions and query history with actor context — the who/what/when trail for shared database access. View it under **Admin › Audit logs** (requires `audit:view`). Every action name is listed in the [audit event catalog](/docs/audit-events/).

## What is recorded

| Event class | Examples |
| --- | --- |
| Query executions | Every query run through the proxy, with SQL, connection, timing |
| Auth events | Logins, failed logins, SSO callbacks, token use |
| Admin actions | User/role/connection/SSO/data-access changes, AI model changes |
| Operational actions | Kills, exports, uploads, scheduled-job mutations |

Each entry carries the acting user, role, connection, timestamp and outcome.

## Working with the audit log

- **Filter** by user, action type, connection and time range
- **Export** the filtered set (requires `audit:export`) for external retention/compliance tooling
- **Delete** entries (requires `audit:delete`) — typically not needed; prefer export + retention at the storage layer

## Query history vs audit log

| | Query history | Audit log |
| --- | --- | --- |
| Scope | Per-user queries in the workspace | All user actions app-wide |
| Visibility | Own (`query:history:view`) or everyone's (`query:history:view:all`) | `audit:view` |
| Purpose | Personal productivity | Governance/compliance |

## Storage & retention

Entries live in the RBAC database (SQLite or PostgreSQL). Retention is whatever your database backup policy enforces — CHouse UI does not auto-purge. For long-term compliance, export periodically or point backups at the database.

## Audit events on stdout

Set `AUDIT_LOG_STDOUT=true` (YAML `audit.log_stdout`, Helm `audit.logStdout`) to also write every audit event to the server's standard output, so a log shipper can forward it to your SIEM without reading the database. It is off by default.

- Each event is one JSON line in the server's log stream, marked `"audit": true`. Filter on that field.
- Lines are written at `info` whatever `LOG_LEVEL` is, so `LOG_LEVEL=warn` does not silence them.
- A line is written only after the entry is stored. The database stays the record: if writing the line fails, the action still succeeds and the entry is still in **Admin › Audit logs**.

The line is a reduced copy of the entry, because a log stream is usually read and kept by more people and systems than the audit table. The entry in the database is not changed. On the line:

- **Secrets by key.** A value in `details` under a key that names a secret (password, passphrase, token, secret, API key, authorization, cookie, credential, private key, signature, session) is replaced with `[REDACTED]`, at any depth. A key is kept only when its last word clearly describes the secret instead of holding it: `tokenId`, `tokenName`, `tokenPrefix`, `tokenScopes`, `passwordChanged`, `tokenExpiresAt`. Anything else is redacted, including `password_format` and `secretAt`.
- **Statement text.** In a value under a key that holds SQL (`query`, `sql`, `statement`, `command`, `ddl`, a key ending in `Preview`, and their plurals), every string literal is written as `'?'`. So `CREATE USER bob IDENTIFIED BY 'hunter2'` becomes `CREATE USER bob IDENTIFIED BY '?'`, and `s3('https://…', 'key', 'secret')` becomes `s3('?', '?', '?')`. Heredoc literals (`$tag$…$tag$`) are masked too, and a literal the stored text was cut inside is masked to its end. Names, numbers, keywords and comments are kept.
- **Email and IP addresses.** `actorEmail` and `ip` are `null`, and `email` / `ip` values inside `details` are `[REDACTED]`, unless you also set `AUDIT_LOG_STDOUT_PII=true` (YAML `audit.log_stdout_pii`, Helm `audit.logStdoutPii`, off by default). The account id and username are always on the line.
- **Not changed.** `errorMessage` is the stored error as it is, and so is any `details` value under a key that is none of the above. A ClickHouse error can quote part of the statement that failed; if that matters for your log pipeline, drop or mask `errorMessage` in the shipper.

| Field | Content |
| --- | --- |
| `audit` | Always `true` |
| `auditId` | The entry's id in the audit log |
| `timestamp` | When it was recorded, ISO 8601 |
| `actorId`, `actorUsername` | Who acted, as stored on the entry |
| `actorEmail` | The actor's email address with `AUDIT_LOG_STDOUT_PII=true`, otherwise `null` |
| `action` | The action name, from the [audit event catalog](/docs/audit-events/) |
| `resourceType`, `resourceId` | What it acted on |
| `outcome` | The entry's status: `success`, `failed` or `failure` |
| `errorMessage` | The error, for a failed action, as stored |
| `connectionId` | The connection, when the entry names one |
| `requestId` | The HTTP request's id, to join the line to the request's other log lines |
| `ip` | The client address with `AUDIT_LOG_STDOUT_PII=true`, otherwise `null` |
| `details` | The entry's details, reduced as described above |

Every field is always present; one that is not known is `null`. The line also carries the logger's own fields (`level`, `time`, `msg: "audit"`).

Both settings accept `true`, `1`, `yes`, `on` and `false`, `0`, `no`, `off`. Anything else counts as off and is reported once in the log.

## Security posture

- Audit entries are append-only from the UI perspective; deletion is its own auditable permission
- Combined with [data access rules](/docs/data-access-rules/) and the [permission catalog](/docs/permissions/), the audit log closes the loop: access is controlled, enforced and recorded
