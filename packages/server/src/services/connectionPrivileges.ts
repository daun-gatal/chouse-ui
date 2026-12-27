/**
 * What a connection's ClickHouse user must be able to do for every CHouse UI
 * feature to work, and a check that reports what is missing as copyable
 * GRANT statements. Saving a connection requires every required feature to
 * pass; an optional feature only warns (ADR 0031). On a shared login only
 * reading is required: stopping queries, changing data and ClickHouse access
 * admin are optional, so a login that holds SELECT and SHOW alone can be saved.
 *
 * System tables are checked by reading them (`LIMIT 0`), which is exact for
 * grants inherited through roles and for partial revokes. The one exception
 * is `parts_columns`, too slow to read on a large server. Privileges that
 * cannot be tried safely (KILL QUERY, CREATE USER, CREATE TABLE …) are
 * checked against the user's own `SHOW GRANTS`, resolved through the
 * privilege tree in `system.privileges`.
 */

import { clickhouseErrorType, isGrantError, requiredGrantFromError, type ChExecutor } from "./chExecutor";

import { OBSERVED_SYSTEM_TABLES } from "./observe/systemTables";

// ============================================
// Catalog
// ============================================

export type PrivilegeFeatureId = "core" | "monitoring" | "observability" | "query_control" | "clickhouse_roles" | "clickhouse_users" | "data_editing" | "access_admin";

/** A privilege the user must hold everywhere (`*.*`) or on the connection's default database (`db.*`). */
export interface RequiredPrivilege {
  privilege: string;
  scope: "global" | "database";
}

export interface PrivilegeFeature {
  id: PrivilegeFeatureId;
  name: string;
  description: string;
  /** Required features block a save when missing; optional ones only warn. */
  required: boolean;
  /** For an optional feature: what a person cannot do in CHouse UI while it is missing. */
  withoutIt?: readonly string[];
  systemTables: readonly string[];
  privileges: readonly RequiredPrivilege[];
}

const MONITORING_TABLES = [
  "query_log",
  "processes",
  "metrics",
  "events",
  "asynchronous_metrics",
  "metric_log",
  "asynchronous_metric_log",
  "parts",
  "parts_columns",
  "part_log",
  "merges",
  "mutations",
  "replicas",
  "replication_queue",
  "disks",
  "errors",
  "clusters",
  "macros",
  "distributed_ddl_queue",
  "distribution_queue",
  "crash_log",
] as const;

export const PRIVILEGE_FEATURES: readonly PrivilegeFeature[] = [
  {
    id: "core",
    name: "Core",
    description: "Connect, explorer, SQL editor",
    required: true,
    systemTables: ["databases", "tables", "columns", "functions", "keywords"],
    privileges: [],
  },
  {
    id: "monitoring",
    name: "Monitoring and fleet",
    description: "Metrics, live queries, dashboards",
    required: true,
    systemTables: MONITORING_TABLES,
    privileges: [],
  },
  {
    id: "observability",
    name: "Data health and observability",
    description: "Collectors, pipelines, Doctor, upgrades",
    required: true,
    systemTables: [...new Set([...OBSERVED_SYSTEM_TABLES, "server_settings", "merge_tree_settings", "settings_profile_elements"])],
    privileges: [],
  },
  {
    id: "query_control",
    name: "Query control",
    description: "Stop other ClickHouse users' queries",
    // A login may always stop its own statements, which on a shared login is
    // everything CHouse UI sent, so only other users' queries need the grant.
    required: false,
    withoutIt: [
      "Stopping a query that another ClickHouse user started, from Live queries, a typed KILL QUERY, the AI assistant or the MCP kill_query tool",
    ],
    systemTables: [],
    privileges: [{ privilege: "KILL QUERY", scope: "global" }],
  },
  {
    id: "data_editing",
    name: "Data editing",
    description: "Create, import, alter and drop tables",
    // A team may hand CHouse UI a login that can only read (issues #422, #426).
    required: false,
    withoutIt: [
      "Creating and dropping databases and tables in the explorer",
      "The Alter table dialog",
      "Importing data from a file",
      "INSERT, ALTER, CREATE, DROP, TRUNCATE and other statements that change data or schema in the SQL editor",
      "Scheduled queries that write their result to a table",
      "The AI assistant's and the MCP tools' changes to data or schema",
    ],
    systemTables: [],
    privileges: [
      { privilege: "CREATE TABLE", scope: "database" },
      { privilege: "INSERT", scope: "database" },
      { privilege: "ALTER TABLE", scope: "database" },
      { privilege: "DROP TABLE", scope: "database" },
    ],
  },
  {
    id: "access_admin",
    name: "ClickHouse access admin",
    description: "ClickHouse users and roles pages",
    // Access management lets the user create other users; many teams won't give
    // it to a UI's service account, and nothing else depends on it (ADR 0031).
    required: false,
    withoutIt: [
      "The ClickHouse users and ClickHouse roles pages in Admin",
      "The AI assistant's and the MCP tools' listing and changing of ClickHouse users and roles",
    ],
    systemTables: ["users", "roles", "grants", "role_grants"],
    privileges: [
      { privilege: "CREATE USER", scope: "global" },
      { privilege: "ALTER USER", scope: "global" },
      { privilege: "DROP USER", scope: "global" },
      { privilege: "CREATE ROLE", scope: "global" },
      { privilege: "ALTER ROLE", scope: "global" },
      { privilege: "DROP ROLE", scope: "global" },
      { privilege: "ROLE ADMIN", scope: "global" },
    ],
  },
];

/**
 * Log tables ClickHouse creates lazily (on the first flush) that every server
 * has by default. When one is not there yet, its grant is checked from
 * `SHOW GRANTS` instead, so a fresh server does not pass with it ungranted.
 */
const LAZY_DEFAULT_TABLES: ReadonlySet<string> = new Set(["query_log"]);

/** Databases every server has that people don't keep data in. */
const BUILTIN_DATABASES: ReadonlySet<string> = new Set(["system", "information_schema", "INFORMATION_SCHEMA"]);

/** Keep the report readable on servers with hundreds of databases. */
export const OTHER_DATABASES_LIMIT = 50;

// ============================================
// Report
// ============================================

export type PrivilegeFeatureStatus = "granted" | "missing";

export interface PrivilegeFeatureReport {
  id: PrivilegeFeatureId;
  name: string;
  description: string;
  required: boolean;
  status: PrivilegeFeatureStatus;
  /** What is missing, e.g. "SELECT ON system.query_log", "KILL QUERY ON *.*". */
  missing: string[];
  /** System tables this server does not have; never counted as missing. */
  unavailable: string[];
  /** Checks that failed for another reason (timeout, server error), with that reason. */
  errors: string[];
  /** One GRANT statement per line, ready to run. */
  grants: string[];
  /** For an optional feature: what a person cannot do in CHouse UI while it is missing. */
  withoutIt?: string[];
  /**
   * On a connection that is not `shared` (ADR 0033 §5): who must hold this
   * feature's privileges. `system_role` is checked here; `mapped_role` comes
   * from each person's ClickHouse role and is not checked on the login;
   * `person` comes from each person's own ClickHouse user (a `personal`
   * connection); `unavailable` cannot be used on this kind. Absent on a
   * `shared` connection.
   */
  source?: "system_role" | "mapped_role" | "person" | "unavailable";
}

export interface PrivilegeReport {
  /** The connection's kind, present only when it is not `shared`. */
  kind?: string;
  /** Every required feature is granted, so the connection may be saved. */
  ok: boolean;
  /** Every feature, optional ones included, is granted. */
  complete: boolean;
  username: string;
  database: string;
  /** Distinct privileges missing across required features. */
  missingCount: number;
  /** Distinct privileges missing across optional features. */
  optionalMissingCount: number;
  features: PrivilegeFeatureReport[];
  /** The required features' GRANT statements, joined by newlines. */
  grantScript: string;
  /** The optional features' GRANT statements, joined by newlines. */
  optionalGrantScript: string;
  /**
   * Information only, never blocks or warns: what the user can do in the
   * server's other databases, since data editing is only checked on the
   * default one.
   */
  otherDatabases: OtherDatabasesReport;
  /**
   * The `readonly` setting of the checked login's profile: 0, 1 or 2, or null
   * when it could not be read. Information only, never blocks.
   */
  profileReadOnly: number | null;
  /** What a read-only profile means for this connection, in plain words. Absent when the profile is not read-only. */
  profileNote?: string;
  /**
   * On a shared login: a script that creates a role holding only what saving
   * requires and grants it to the user. Absent on the other kinds, where the
   * setup scripts of the kind create the roles.
   */
  readOnlyRoleScript?: string;
}

/** What the user can do in one database other than the connection's default. */
export interface DatabaseAccess {
  name: string;
  /** `all`: SELECT on the whole database; `some`: only some tables (it is visible, so it holds something there). */
  query: "all" | "some";
  /** Holds every data-editing privilege on the whole database. */
  edit: boolean;
}

export interface OtherDatabasesReport {
  /** null when the database list couldn't be read. */
  total: number | null;
  /** At most OTHER_DATABASES_LIMIT entries, by name. */
  databases: DatabaseAccess[];
  /** GRANT statements giving the listed databases full query and edit access, one per line. */
  grantScript: string;
}

// ============================================
// Quoting
// ============================================

const PLAIN_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A ClickHouse user, role or database name for a GRANT statement. Plain names
 * stay bare; anything else is backquoted with `\` and `` ` `` escaped, since
 * ClickHouse treats `\` as an escape inside backquotes too.
 */
export function quoteGrantName(name: string): string {
  if (PLAIN_IDENTIFIER.test(name)) return name;
  return `\`${name.replace(/\\/g, "\\\\").replace(/`/g, "\\`")}\``;
}

/** Format one copyable GRANT statement for a missing directory privilege. */
export function formatGrantStatement(grant: string, grantee: string): string {
  const trimmed = grant.trim();
  const clause = /\bON\b/i.test(trimmed) ? trimmed : `${trimmed} ON *.*`;
  return `GRANT ${clause} TO ${quoteGrantName(grantee)};`;
}

function scopeTarget(scope: RequiredPrivilege["scope"], database: string): string {
  return scope === "global" ? "*.*" : `${quoteGrantName(database)}.*`;
}

// ============================================
// SHOW GRANTS parsing
// ============================================

export interface ParsedGrant {
  kind: "GRANT" | "REVOKE";
  /** Upper-cased privilege names; column-scoped entries (`SELECT(a, b)`) are dropped. */
  privileges: string[];
  /** null = every database (`*.*` or `*`). A trailing `*` is a prefix wildcard (`db*`). */
  database: string | null;
  /** null = every table in the database. */
  table: string | null;
}

/** Split on commas outside parentheses and backquotes. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let current = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      current += ch;
      if (ch === "\\" && i + 1 < text.length) {
        current += text[i + 1];
        i += 1;
      } else if (ch === "`") {
        quoted = false;
      }
      continue;
    }
    if (ch === "`") quoted = true;
    else if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function unquoteName(raw: string): string {
  const name = raw.trim();
  if (name.startsWith("`") && name.endsWith("`") && name.length >= 2) {
    return name.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return name;
}

/** Split `db.table` on the first dot outside backquotes. */
function splitTarget(target: string): { database: string | null; table: string | null } {
  if (target === "*" || target === "*.*") return { database: null, table: null };
  let quoted = false;
  for (let i = 0; i < target.length; i += 1) {
    const ch = target[i];
    if (quoted && ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "`") quoted = !quoted;
    else if (ch === "." && !quoted) {
      const database = unquoteName(target.slice(0, i));
      const table = unquoteName(target.slice(i + 1));
      return { database: database === "*" ? null : database, table: table === "*" ? null : table };
    }
  }
  // A bare name is a non-table target (user name, engine, definer): it never covers a database.
  return { database: unquoteName(target), table: "" };
}

/**
 * Parse `SHOW GRANTS` output. Role grants (`GRANT r TO u`) carry no `ON` and
 * are skipped, since the caller expands roles itself.
 */
export function parseGrantLines(lines: readonly string[]): ParsedGrant[] {
  const parsed: ParsedGrant[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    const match = /^(GRANT|REVOKE)\s+(.+?)\s+ON\s+(\S+)\s+(?:TO|FROM)\s+/i.exec(line);
    if (!match) continue;
    const kind = match[1].toUpperCase() === "GRANT" ? "GRANT" : "REVOKE";
    const privileges = splitTopLevel(match[2])
      .filter((p) => !p.includes("("))
      .map((p) => p.replace(/\s+/g, " ").trim().toUpperCase())
      .filter((p) => p.length > 0);
    if (privileges.length === 0) continue;
    parsed.push({ kind, privileges, ...splitTarget(match[3]) });
  }
  return parsed;
}

// ============================================
// Privilege tree
// ============================================

export interface PrivilegeTreeRow {
  privilege: string;
  aliases?: string[];
  level?: string | null;
  parent_group?: string | null;
}

export interface PrivilegeTree {
  parent: Map<string, string>;
  children: Map<string, string[]>;
  level: Map<string, string | null>;
  canonical: Map<string, string>;
}

export function buildPrivilegeTree(rows: readonly PrivilegeTreeRow[]): PrivilegeTree {
  const tree: PrivilegeTree = { parent: new Map(), children: new Map(), level: new Map(), canonical: new Map() };
  for (const row of rows) {
    const name = row.privilege.toUpperCase();
    tree.canonical.set(name, name);
    for (const alias of row.aliases ?? []) tree.canonical.set(alias.toUpperCase(), name);
    tree.level.set(name, row.level ?? null);
    if (row.parent_group) {
      const parent = row.parent_group.toUpperCase();
      tree.parent.set(name, parent);
      const siblings = tree.children.get(parent) ?? [];
      siblings.push(name);
      tree.children.set(parent, siblings);
    }
  }
  tree.canonical.set("ALL PRIVILEGES", "ALL");
  return tree;
}

function selfAndAncestors(tree: PrivilegeTree, privilege: string): Set<string> {
  const out = new Set<string>([privilege, "ALL"]);
  let current = tree.parent.get(privilege);
  while (current) {
    out.add(current);
    current = tree.parent.get(current);
  }
  return out;
}

function selfAndDescendants(tree: PrivilegeTree, privilege: string): Set<string> {
  const out = new Set<string>();
  const stack = [privilege];
  while (stack.length > 0) {
    const next = stack.pop();
    if (next === undefined || out.has(next)) continue;
    out.add(next);
    stack.push(...(tree.children.get(next) ?? []));
  }
  return out;
}

/** Levels that can never be granted on `db.*`, so they don't count against a database-scoped check. */
const NON_DATABASE_LEVELS: ReadonlySet<string> = new Set(["GLOBAL", "USER_NAME", "NAMED_COLLECTION", "TABLE_ENGINE", "DEFINER", "SOURCE"]);

/** null database = everywhere (`*.*`); a table narrows the target to that one table. */
export interface PrivilegeTarget {
  database: string | null;
  table?: string;
}

function databaseMatches(pattern: string, database: string): boolean {
  return pattern.endsWith("*") ? database.startsWith(pattern.slice(0, -1)) : pattern === database;
}

/** Does a grant on this line reach all of the target? */
function covers(grant: ParsedGrant, target: PrivilegeTarget): boolean {
  if (grant.database === null) return true;
  if (target.database === null || grant.table === "") return false;
  if (!databaseMatches(grant.database, target.database)) return false;
  return grant.table === null || (target.table !== undefined && grant.table === target.table);
}

/** Does a revoke on this line take anything away inside the target? */
function overlaps(revoke: ParsedGrant, target: PrivilegeTarget): boolean {
  if (revoke.database === null || target.database === null) return true;
  if (revoke.table === "") return false;
  const sameDatabase = databaseMatches(revoke.database, target.database) || databaseMatches(target.database, revoke.database);
  if (!sameDatabase) return false;
  return revoke.table === null || target.table === undefined || revoke.table === target.table;
}

function canonical(tree: PrivilegeTree, name: string): string {
  return tree.canonical.get(name) ?? name;
}

function heldDirectly(grants: readonly ParsedGrant[], tree: PrivilegeTree, privilege: string, target: PrivilegeTarget): boolean {
  const granting = selfAndAncestors(tree, privilege);
  const granted = grants.some((g) => g.kind === "GRANT" && covers(g, target) && g.privileges.some((p) => granting.has(canonical(tree, p))));
  if (!granted) return false;
  const revoking = new Set([...granting, ...selfAndDescendants(tree, privilege)]);
  return !grants.some((g) => g.kind === "REVOKE" && overlaps(g, target) && g.privileges.some((p) => revoking.has(canonical(tree, p))));
}

/**
 * Whether the grantee holds `privilege` on `target`, given one grant list per
 * grantee (the user, then each enabled role). ClickHouse expands partial
 * grants into the remaining children (`ALTER TABLE` minus `ALTER DELETE`
 * prints as the other ALTER privileges), so a privilege also counts as held
 * when every child that applies to the target is held.
 */
export function holdsPrivilege(grantSets: readonly (readonly ParsedGrant[])[], tree: PrivilegeTree, privilege: string, target: PrivilegeTarget): boolean {
  const name = canonical(tree, privilege.toUpperCase());
  if (grantSets.some((grants) => heldDirectly(grants, tree, name, target))) return true;
  const children = (tree.children.get(name) ?? []).filter(
    (child) => target.database === null || !NON_DATABASE_LEVELS.has(tree.level.get(child) ?? ""),
  );
  return children.length > 0 && children.every((child) => holdsPrivilege(grantSets, tree, child, target));
}

// ============================================
// Probing
// ============================================

interface ErrorInfo {
  message: string;
  type: string;
}

function errorInfo(error: unknown): ErrorInfo {
  return { message: error instanceof Error ? error.message : String(error), type: clickhouseErrorType(error) };
}

/** The table is not on this server, or needs config it doesn't have (distributed_ddl_queue without Keeper). */
const UNAVAILABLE_TYPES: ReadonlySet<string> = new Set(["UNKNOWN_TABLE", "NO_ELEMENTS_IN_CONFIG", "NO_ZOOKEEPER", "UNKNOWN_DATABASE"]);

type TableProbe = { kind: "ok" } | { kind: "denied"; grant: string } | { kind: "unavailable" } | { kind: "error"; reason: string };

async function textRows(client: ChExecutor, query: string): Promise<string[]> {
  const result = await client.query({ query, format: "TabSeparatedRaw" });
  const text = await result.text();
  return text.split("\n").filter((line) => line.trim().length > 0);
}

/**
 * ClickHouse lists every column of every part before it applies `LIMIT 0` to
 * system.parts_columns, which times out on a large server (issue #452).
 * Describing the SELECT applies the same grants without reading. Keep this to
 * tables that need it: some check access only when read (system.users needs
 * SHOW USERS on servers that don't require grants for system tables), and
 * describing those would pass a user who can't read them.
 */
const DESCRIBED_TABLES: ReadonlySet<string> = new Set(["parts_columns"]);

function probeQuery(table: string): string {
  const select = `SELECT * FROM system.${table}`;
  return DESCRIBED_TABLES.has(table) ? `DESCRIBE TABLE (${select})` : `${select} LIMIT 0`;
}

async function probeTable(client: ChExecutor, table: string): Promise<TableProbe> {
  try {
    const result = await client.query({ query: probeQuery(table), format: "JSONEachRow" });
    await result.json();
    return { kind: "ok" };
  } catch (error) {
    const info = errorInfo(error);
    if (isGrantError(error)) return { kind: "denied", grant: requiredGrantFromError(info.message) ?? `SELECT ON system.${table}` };
    if (UNAVAILABLE_TYPES.has(info.type)) return { kind: "unavailable" };
    return { kind: "error", reason: info.message.split("\n")[0].trim().slice(0, 200) };
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * The user's grants, one list per grantee. `SHOW GRANTS FINAL` already folds
 * in every role; servers without it (24.8 and older) get the user's own
 * grants plus `SHOW GRANTS FOR` each enabled role.
 */
async function loadGrantSets(client: ChExecutor): Promise<ParsedGrant[][]> {
  try {
    return [parseGrantLines(await textRows(client, "SHOW GRANTS FINAL"))];
  } catch (error) {
    if (errorInfo(error).type !== "SYNTAX_ERROR") throw error;
  }
  const sets = [parseGrantLines(await textRows(client, "SHOW GRANTS"))];
  const roles = await textRows(client, "SELECT role_name FROM system.enabled_roles");
  for (const role of roles) {
    sets.push(parseGrantLines(await textRows(client, `SHOW GRANTS FOR ${quoteGrantName(role)}`)));
  }
  return sets;
}

async function loadPrivilegeTree(client: ChExecutor): Promise<PrivilegeTree> {
  try {
    const result = await client.query({ query: "SELECT privilege, aliases, level, parent_group FROM system.privileges", format: "JSONEachRow" });
    return buildPrivilegeTree((await result.json()) as PrivilegeTreeRow[]);
  } catch {
    // Without the tree only exact grants (and ALL) count, which can only over-report.
    return buildPrivilegeTree([]);
  }
}

/**
 * GRANT statements for what is missing: privileges on the same target share
 * one statement, SELECT grants stay one per table so each line can be copied
 * on its own.
 */
function grantStatements(missing: readonly string[], username: string): string[] {
  const grantee = quoteGrantName(username);
  const groups = new Map<string, { target: string; privileges: string[] }>();
  for (const item of missing) {
    const at = item.lastIndexOf(" ON ");
    const privilege = at === -1 ? item.trim() : item.slice(0, at);
    const target = at === -1 ? "*.*" : item.slice(at + 4);
    const key = privilege === "SELECT" ? item : target;
    const group = groups.get(key) ?? { target, privileges: [] };
    group.privileges.push(privilege);
    groups.set(key, group);
  }
  return [...groups.values()].map((g) => `GRANT ${g.privileges.join(", ")} ON ${g.target} TO ${grantee};`);
}

export interface PrivilegeCheckInput {
  username: string;
  /** The connection's default database; data editing is checked there. */
  database?: string | null;
  /**
   * For a `shared_ceiling` or `personal` connection: the system role. The handle
   * passed in must already name it on its requests. The login itself holds nothing,
   * so system reads, listing ClickHouse roles/users, and stopping queries are
   * checked on this role, data editing comes from each person's mapped role or
   * own user, and ClickHouse users and roles management is unavailable.
   */
  ceiling?: { kind: string; systemRole: string };
}

/** Required directory-read feature for identity-managed connections, checked on the system role. */
const IDENTITY_DIRECTORY_FEATURE: Record<string, PrivilegeFeature | undefined> = {
  shared_ceiling: {
    id: "clickhouse_roles",
    name: "ClickHouse roles",
    description: "List ClickHouse roles for role mapping",
    required: true,
    systemTables: ["roles"],
    privileges: [],
  },
  personal: {
    id: "clickhouse_users",
    name: "ClickHouse users",
    description: "List and verify ClickHouse users for person links",
    required: true,
    systemTables: ["users"],
    privileges: [],
  },
};

/**
 * Features a kind with a system role still requires though a shared login does
 * not. There the system role stops statements for every person, each of whom
 * runs under their own role or user, so none of them is the role's own.
 */
const REQUIRED_ON_SYSTEM_ROLE: ReadonlySet<PrivilegeFeatureId> = new Set(["query_control"]);

function featuresForCheck(ceiling?: PrivilegeCheckInput["ceiling"]): readonly PrivilegeFeature[] {
  if (!ceiling) return PRIVILEGE_FEATURES;
  const directory = IDENTITY_DIRECTORY_FEATURE[ceiling.kind];
  if (!directory) return PRIVILEGE_FEATURES;
  const features = PRIVILEGE_FEATURES.map((f) => (REQUIRED_ON_SYSTEM_ROLE.has(f.id) ? { ...f, required: true } : f));
  const insertAt = features.findIndex((f) => f.id === "data_editing");
  if (insertAt === -1) return [...features, directory];
  return [...features.slice(0, insertAt), directory, ...features.slice(insertAt)];
}

/** The role the generated read-only script creates. */
const READ_ONLY_ROLE = "chouse_readonly";

/**
 * A script for a ClickHouse admin: a role that holds exactly what saving a
 * shared login requires, granted to the user. The comment says what those
 * grants let everyone on the connection see, since it is more than metadata.
 */
export function readOnlyRoleScript(username: string, database: string): string {
  const role = quoteGrantName(READ_ONLY_ROLE);
  // The example sits in a comment, which a line break in the name would end.
  const example = /[\r\n]/.test(database) ? "your_database" : quoteGrantName(database);
  return [
    "-- A read-only role for CHouse UI. Run as a ClickHouse admin.",
    "-- What these grants let people who use this connection see:",
    "--   system.query_log shows the text of every user's queries",
    "--   system.part_log exception text can contain data values",
    "--   system.processes shows other users' running queries",
    `CREATE ROLE IF NOT EXISTS ${role};`,
    `GRANT SELECT ON system.* TO ${role};`,
    `GRANT SHOW ON *.* TO ${role};`,
    "-- Older servers (seen on 23.8) read system.settings_profile_elements only with this:",
    `GRANT SHOW SETTINGS PROFILES ON *.* TO ${role};`,
    `GRANT ${role} TO ${quoteGrantName(username)};`,
    "-- To let people query a database's tables, grant it too, for example:",
    `-- GRANT SELECT ON ${example}.* TO ${role};`,
  ].join("\n");
}

/** The `readonly` setting of the login's profile. `getSetting` needs no grant; a failure leaves it unknown. */
async function loadProfileReadOnly(client: ChExecutor): Promise<number | null> {
  try {
    const [value] = await textRows(client, "SELECT getSetting('readonly')");
    const level = Number(value);
    return Number.isInteger(level) && level >= 0 && level <= 2 ? level : null;
  } catch {
    // Information only: a failure here must not fail the check.
    return null;
  }
}

/** What a read-only profile means, for the report. */
export function profileReadOnlyNote(level: number | null): string | undefined {
  if (level === 1) {
    return "This login is read-only at the profile level (readonly = 1): CHouse cannot attach its usual limits and tags; attribution uses query ids. CHouse keeps the time limit and the result's row and size limits itself. Limits on how much a statement may read or how much memory it may use (max_rows_to_read, max_bytes_to_read, max_memory_usage) are not applied unless the login's settings profile sets them. ClickHouse refuses statements that change data, whatever is granted. With readonly = 2 the login stays read-only and CHouse can attach all of them.";
  }
  if (level === 2) {
    return "This login is read-only at the profile level (readonly = 2): ClickHouse refuses statements that change data, whatever is granted.";
  }
  return undefined;
}

/** Which features a kind checks on the system role; the rest are not the login's to hold. */
const CEILING_SOURCE: Record<PrivilegeFeatureId, "system_role" | "mapped_role" | "unavailable"> = {
  core: "system_role",
  monitoring: "system_role",
  observability: "system_role",
  query_control: "system_role",
  clickhouse_roles: "system_role",
  clickhouse_users: "system_role",
  data_editing: "mapped_role",
  access_admin: "unavailable",
};

/**
 * Check the connected user against every feature. Connection and login
 * failures are thrown (the caller reports them as such); a single check
 * that fails for another reason is reported in that feature's `errors`,
 * and still fails the feature.
 */
export async function checkConnectionPrivileges(client: ChExecutor, input: PrivilegeCheckInput): Promise<PrivilegeReport> {
  const database = input.database?.trim() || "default";
  const activeFeatures = featuresForCheck(input.ceiling);
  const tables = [...new Set(activeFeatures.flatMap((f) => f.systemTables))];
  // Asked first and alone: on a `readonly = 1` profile this is where the executor
  // learns to send without settings, before the checks below run side by side.
  const profileReadOnly = await loadProfileReadOnly(client);
  const [probes, grantSets, tree, databaseNames] = await Promise.all([
    mapLimit(tables, 8, (table) => probeTable(client, table)),
    loadGrantSets(client),
    loadPrivilegeTree(client),
    loadDatabaseNames(client),
  ]);
  const probeOf = new Map(tables.map((table, i) => [table, probes[i]]));

  const grantee = input.ceiling ? input.ceiling.systemRole : input.username;
  const features = activeFeatures.map((feature): PrivilegeFeatureReport => {
    const ceilingSource = input.ceiling ? CEILING_SOURCE[feature.id] : undefined;
    const source = ceilingSource === "mapped_role" && input.ceiling?.kind === "personal" ? "person" : ceilingSource;
    if (source === "mapped_role" || source === "person" || source === "unavailable") {
      // Not the login's or the system role's to hold, so nothing to check and nothing to block on.
      return { id: feature.id, name: feature.name, description: feature.description, required: false, status: "granted", missing: [], unavailable: [], errors: [], grants: [], source };
    }
    const missing: string[] = [];
    const unavailable: string[] = [];
    const errors: string[] = [];
    for (const table of feature.systemTables) {
      const probe = probeOf.get(table);
      if (!probe || probe.kind === "ok") continue;
      if (probe.kind === "denied") missing.push(probe.grant);
      else if (probe.kind === "error") errors.push(`system.${table}: ${probe.reason}`);
      else if (LAZY_DEFAULT_TABLES.has(table) && !holdsPrivilege(grantSets, tree, "SELECT", { database: "system", table })) {
        missing.push(`SELECT ON system.${table}`);
      } else {
        unavailable.push(`system.${table}`);
      }
    }
    for (const required of feature.privileges) {
      const target = { database: required.scope === "global" ? null : database };
      if (!holdsPrivilege(grantSets, tree, required.privilege, target)) {
        missing.push(`${required.privilege} ON ${scopeTarget(required.scope, database)}`);
      }
    }
    const failed = missing.length > 0 || errors.length > 0;
    return {
      id: feature.id,
      name: feature.name,
      description: feature.description,
      required: feature.required,
      status: failed ? "missing" : "granted",
      missing,
      unavailable,
      errors,
      grants: grantStatements(missing, grantee),
      ...(!feature.required && feature.withoutIt ? { withoutIt: [...feature.withoutIt] } : {}),
      ...(source ? { source } : {}),
    };
  });

  const required = features.filter((f) => f.required);
  const optional = features.filter((f) => !f.required);
  const requiredMissing = new Set(required.flatMap((f) => f.missing));
  const requiredGrants = new Set(required.flatMap((f) => f.grants));
  const profileNote = profileReadOnlyNote(profileReadOnly);
  return {
    ...(input.ceiling ? { kind: input.ceiling.kind } : {}),
    ok: required.every((f) => f.status === "granted"),
    complete: features.every((f) => f.status === "granted"),
    username: input.username,
    database,
    missingCount: requiredMissing.size,
    // A privilege a required feature also needs is counted (and granted) there.
    optionalMissingCount: new Set(optional.flatMap((f) => f.missing).filter((m) => !requiredMissing.has(m))).size,
    features,
    grantScript: [...requiredGrants].join("\n"),
    optionalGrantScript: [...new Set(optional.flatMap((f) => f.grants).filter((g) => !requiredGrants.has(g)))].join("\n"),
    // On a ceiling connection what a person may do in other databases is their mapped role's business.
    otherDatabases: input.ceiling ? { total: null, databases: [], grantScript: "" } : otherDatabasesReport(databaseNames, database, grantSets, tree, input.username),
    profileReadOnly,
    ...(profileNote ? { profileNote } : {}),
    ...(input.ceiling ? {} : { readOnlyRoleScript: readOnlyRoleScript(input.username, database) }),
  };
}

/** The databases the user can see (ClickHouse lists only those it holds something on), or null when unreadable. */
async function loadDatabaseNames(client: ChExecutor): Promise<string[] | null> {
  try {
    return await textRows(client, "SELECT name FROM system.databases ORDER BY name");
  } catch {
    // Information only: a failure here must not fail the check.
    return null;
  }
}

const DATA_EDITING_PRIVILEGES: readonly string[] = (PRIVILEGE_FEATURES.find((f) => f.id === "data_editing")?.privileges ?? []).map((p) => p.privilege);

function otherDatabasesReport(
  names: readonly string[] | null,
  defaultDatabase: string,
  grantSets: readonly (readonly ParsedGrant[])[],
  tree: PrivilegeTree,
  username: string,
): OtherDatabasesReport {
  if (names === null) return { total: null, databases: [], grantScript: "" };
  const others = names.filter((name) => name !== defaultDatabase && !BUILTIN_DATABASES.has(name));
  const grantee = quoteGrantName(username);
  const databases = others.slice(0, OTHER_DATABASES_LIMIT).map((name): DatabaseAccess => ({
    name,
    query: holdsPrivilege(grantSets, tree, "SELECT", { database: name }) ? "all" : "some",
    edit: DATA_EDITING_PRIVILEGES.every((privilege) => holdsPrivilege(grantSets, tree, privilege, { database: name })),
  }));
  const grantScript = databases
    .filter((db) => db.query !== "all" || !db.edit)
    .map((db) => {
      const privileges = [...(db.query === "all" ? [] : ["SELECT"]), ...(db.edit ? [] : DATA_EDITING_PRIVILEGES)];
      return `GRANT ${privileges.join(", ")} ON ${quoteGrantName(db.name)}.* TO ${grantee};`;
    })
    .join("\n");
  return { total: others.length, databases, grantScript };
}

/** One readable line for API clients that only show `error.message`; covers required features only. */
export function privilegeReportMessage(report: PrivilegeReport): string {
  const blocking = report.features.filter((f) => f.required);
  const failing = blocking.filter((f) => f.status === "missing").length;
  const errors = [...new Set(blocking.flatMap((f) => f.errors))];
  if (report.missingCount === 0 && errors.length > 0) {
    return `Couldn't check every privilege for ${report.username}: ${errors.join("; ")}. Try again.`;
  }
  const summary = `${report.username} is missing ${report.missingCount} ${report.missingCount === 1 ? "privilege" : "privileges"} across ${failing} ${failing === 1 ? "feature" : "features"}.`;
  return report.grantScript ? `${summary} Run as an admin, then save again:\n${report.grantScript}` : summary;
}
