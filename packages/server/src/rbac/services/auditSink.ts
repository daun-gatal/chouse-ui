/**
 * Audit events on stdout (issue #357). With `AUDIT_LOG_STDOUT` on, every audit
 * row written to the RBAC database is also written as one JSON line through
 * the server's Pino logger, so a log shipper can forward audit events without
 * reading the database. The database row stays the record: a line is written
 * only after the row is, and a failure here never reaches the caller.
 *
 * The line is a reduced copy of the row, because a log stream is read and kept
 * more widely than the audit table: values under secret-naming keys are
 * replaced, string literals in statement text are replaced by `'?'`, and email
 * and IP addresses are left out unless `AUDIT_LOG_STDOUT_PII` is on.
 */

import { logger, type Logger } from "../../utils/logger";

/** The audit row's own columns that the line carries, plus the request id when the caller had one. */
export interface AuditEvent {
  id: string;
  createdAt: Date;
  action: string;
  status: string;
  userId?: string | null;
  usernameSnapshot?: string | null;
  emailSnapshot?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
  errorMessage?: string | null;
  details?: Record<string, unknown> | null;
  ipAddress?: string | null;
  /** Not a column: the id of the HTTP request, for joining the line to the request's other log lines. */
  requestId?: string | null;
}

/** The line's fields, in a fixed set: a value that is not known is `null`, never left out. */
export interface AuditLine {
  audit: true;
  auditId: string;
  timestamp: string;
  actorId: string | null;
  actorUsername: string | null;
  actorEmail: string | null;
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  outcome: string;
  errorMessage: string | null;
  connectionId: string | null;
  requestId: string | null;
  ip: string | null;
  details: Record<string, unknown> | null;
}

const TRUE_VALUES: ReadonlySet<string> = new Set(["true", "1", "yes", "on"]);
const FALSE_VALUES: ReadonlySet<string> = new Set(["", "false", "0", "no", "off"]);

const warnedInvalid = new Map<string, string>();

/** A yes/no setting, default off. A value that is neither is reported once per key and counts as off. */
function flag(value: string | undefined, key: string, whenInvalid: string): boolean {
  const raw = (value ?? "").trim().toLowerCase();
  if (TRUE_VALUES.has(raw)) return true;
  if (!FALSE_VALUES.has(raw) && warnedInvalid.get(key) !== raw) {
    warnedInvalid.set(key, raw);
    logger.warn({ module: "Audit", key }, `${key} must be true or false; ${whenInvalid}`);
  }
  return false;
}

/**
 * `AUDIT_LOG_STDOUT` (YAML `audit.log_stdout`), default off. Read on each
 * event so a value loaded from the YAML config after import is honoured.
 */
export function auditStdoutEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return flag(env.AUDIT_LOG_STDOUT, "AUDIT_LOG_STDOUT", "audit events are not written to stdout");
}

/**
 * `AUDIT_LOG_STDOUT_PII` (YAML `audit.log_stdout_pii`), default off. A log
 * stream is read by more people, and kept by more systems, than the audit
 * table; so the actor's email address and IP address go on the line only
 * when an operator asks for them. The account id and username always do.
 */
export function auditStdoutPiiEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return flag(env.AUDIT_LOG_STDOUT_PII, "AUDIT_LOG_STDOUT_PII", "email and IP addresses are left out of audit lines");
}

const REDACTED = "[REDACTED]";
const SENSITIVE_KEY = /pass(word|phrase)?|secret|token|authorization|api[_-]?key|credential|cookie|private[_-]?key|signature|session/i;
const MAX_DEPTH = 6;

/** The words of a key: `tokenExpiresAt`, `token_expires_at` and `token-expires-at` are all `token expires at`. */
function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
}

/** Last words that say a key holds a secret's id, label or state, not the secret. */
const DESCRIBING_WORDS: ReadonlySet<string> = new Set(["id", "ids", "name", "names", "prefix", "count", "type", "scope", "scopes", "enabled", "changed", "set"]);
/** `…<one of these>At` is a time: `tokenExpiresAt`, `passwordChangedAt`. A bare `secretAt` is not. */
const TIME_VERBS: ReadonlySet<string> = new Set(["created", "updated", "expires", "expired", "changed", "rotated", "used", "issued", "revoked", "set"]);

/**
 * A key that names a secret is redacted unless its last word clearly says it
 * describes one (`tokenId`, `passwordChanged`, `tokenLastUsedAt`). The words
 * are whole words, so `password_format` and `secretAt` stay redacted: when a
 * key is in doubt, its value is not written.
 */
function describesOnly(words: string[]): boolean {
  const last = words[words.length - 1];
  if (last === undefined) return false;
  if (last === "at") return words.length >= 3 && TIME_VERBS.has(words[words.length - 2]);
  return words.length >= 2 && DESCRIBING_WORDS.has(last);
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key) && !describesOnly(keyWords(key));
}

/** Keys whose value is the text of a statement: `query`, `sql`, `statement`, `command`, `ddl`, `…Preview`, and their plurals. */
const SQL_WORDS: ReadonlySet<string> = new Set(["query", "queries", "sql", "statement", "statements", "command", "commands", "ddl", "preview"]);

function isSqlKey(key: string): boolean {
  return keyWords(key).some((word) => SQL_WORDS.has(word));
}

/** Keys that hold a person's email or network address. */
function isPiiKey(key: string): boolean {
  const words = keyWords(key);
  const last = words[words.length - 1];
  const prev = words[words.length - 2];
  return (
    last === "email" ||
    last === "emails" ||
    (last === "snapshot" && (prev === "email" || prev === "emails")) ||
    last === "ip" ||
    ((last === "address" || last === "addresses") && prev === "ip")
  );
}

/**
 * A statement with every string literal replaced by `'?'`, so a password in
 * `IDENTIFIED BY '…'` or a key in `s3(…, '…', '…')` is not written. It reads
 * the text the way ClickHouse's lexer does, as far as quoting goes:
 *
 * - `'…'` with `''` and backslash escapes, and `$tag$…$tag$` heredocs, are literals;
 * - `"…"` and `` `…` `` are names and are kept (they may hold an apostrophe);
 * - line comments (`--`, `#`) and block comments are kept, so an apostrophe
 *   in one cannot shift which quotes open and close;
 * - a literal the text was cut inside (audit rows keep the first characters
 *   of a statement) is masked to the end.
 */
export function maskSqlLiterals(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "'") {
      i++;
      while (i < n) {
        if (sql[i] === "\\") i += 2;
        else if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (sql[i] === "'") break;
        else i++;
      }
      i++;
      out += "'?'";
    } else if (ch === '"' || ch === "`") {
      const start = i++;
      while (i < n) {
        if (sql[i] === "\\") i += 2;
        else if (sql[i] === ch && sql[i + 1] === ch) i += 2;
        else if (sql[i] === ch) break;
        else i++;
      }
      i++;
      out += sql.slice(start, i);
    } else if ((ch === "-" && next === "-") || ch === "#") {
      const end = sql.indexOf("\n", i);
      const stop = end === -1 ? n : end;
      out += sql.slice(i, stop);
      i = stop;
    } else if (ch === "/" && next === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === "/" && sql[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (sql[j] === "*" && sql[j + 1] === "/") {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      out += sql.slice(i, j);
      i = j;
    } else if (ch === "$") {
      const tag = /^\$([A-Za-z0-9_]*)\$/.exec(sql.slice(i))?.[0];
      if (!tag) {
        out += ch;
        i++;
        continue;
      }
      const end = sql.indexOf(tag, i + tag.length);
      i = end === -1 ? n : end + tag.length;
      out += "'?'";
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

interface RedactOptions {
  /** Keep email and IP addresses. */
  pii: boolean;
}

function redactValue(value: unknown, depth: number, options: RedactOptions, sqlText: boolean): unknown {
  if (typeof value === "string") return sqlText ? maskSqlLiterals(value) : value;
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[TRUNCATED]";
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1, options, sqlText));
  if (value instanceof Date) return value.toISOString();
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (isSensitiveKey(key) || (!options.pii && isPiiKey(key) && inner !== null && inner !== undefined)) out[key] = REDACTED;
    else out[key] = redactValue(inner, depth + 1, options, sqlText || isSqlKey(key));
  }
  return out;
}

/**
 * A copy of an audit row's `details` for the stdout line. The row itself is
 * stored as the caller wrote it; this guards a stream that leaves the
 * database's access rules:
 *
 * - a value under a key that names a secret is replaced;
 * - string literals inside a value under a key that holds statement text
 *   (`query`, `sql`, `statement`, `command`, `ddl`, `…Preview`) are replaced by `'?'`;
 * - a value under an `email` or `ip` key is replaced unless `pii` is set.
 */
export function redactAuditDetails(details: Record<string, unknown> | null | undefined, options: RedactOptions = { pii: false }): Record<string, unknown> | null {
  if (!details) return null;
  const redacted = redactValue(details, 0, options, false);
  return redacted !== null && typeof redacted === "object" && !Array.isArray(redacted) ? { ...redacted } : null;
}

function connectionIdOf(event: AuditEvent): string | null {
  const fromDetails = event.details?.connectionId;
  if (typeof fromDetails === "string" && fromDetails !== "") return fromDetails;
  return event.resourceType === "connection" && event.resourceId ? event.resourceId : null;
}

/**
 * The line for one audit row. The actor's email and the IP address are on it
 * only with `pii` (`AUDIT_LOG_STDOUT_PII`); without it both fields are `null`,
 * so the line keeps its fixed set of fields.
 */
export function auditLine(event: AuditEvent, options: RedactOptions = { pii: false }): AuditLine {
  return {
    audit: true,
    auditId: event.id,
    timestamp: event.createdAt.toISOString(),
    actorId: event.userId ?? null,
    actorUsername: event.usernameSnapshot ?? null,
    actorEmail: options.pii ? event.emailSnapshot ?? null : null,
    action: event.action,
    resourceType: event.resourceType ?? null,
    resourceId: event.resourceId ?? null,
    outcome: event.status,
    errorMessage: event.errorMessage ?? null,
    connectionId: connectionIdOf(event),
    requestId: event.requestId ?? null,
    ip: options.pii ? event.ipAddress ?? null : null,
    details: redactAuditDetails(event.details, options),
  };
}

let auditLogger: Pick<Logger, "info"> | null = null;

/** A child at `info`, so `LOG_LEVEL=warn` does not silence audit lines an operator turned on. */
function stdoutLogger(): Pick<Logger, "info"> {
  auditLogger ??= logger.child({}, { level: "info" });
  return auditLogger;
}

/** Replace the logger audit lines go to, for tests. Throws outside `bun test`. */
export function setAuditLoggerForTests(log: Pick<Logger, "info"> | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("setAuditLoggerForTests is only available under test");
  auditLogger = log;
}

/**
 * Write the line for a stored audit row when `AUDIT_LOG_STDOUT` is on. Never
 * throws: the row is already stored, and a broken log stream must not fail
 * the request that was audited.
 */
export function emitAuditEvent(event: AuditEvent): void {
  try {
    if (!auditStdoutEnabled()) return;
    stdoutLogger().info(auditLine(event, { pii: auditStdoutPiiEnabled() }), "audit");
  } catch (error) {
    try {
      logger.warn({ module: "Audit", err: error instanceof Error ? error.message : String(error) }, "Could not write an audit event to stdout");
    } catch {
      // The log stream itself is broken; the database row is the record.
    }
  }
}
