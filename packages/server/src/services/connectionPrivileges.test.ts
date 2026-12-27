import { describe, expect, it } from "bun:test";

import { requiredGrantFromError, type ChExecutor } from "./chExecutor";

import {
  OTHER_DATABASES_LIMIT,
  PRIVILEGE_FEATURES,
  buildPrivilegeTree,
  checkConnectionPrivileges,
  holdsPrivilege,
  parseGrantLines,
  privilegeReportMessage,
  profileReadOnlyNote,
  quoteGrantName,
  readOnlyRoleScript,
  type PrivilegeTreeRow,
} from "./connectionPrivileges";

/** The part of ClickHouse's system.privileges these tests need, with its real shape. */
const TREE_ROWS: PrivilegeTreeRow[] = [
  { privilege: "ALL", aliases: ["ALL PRIVILEGES"], level: null, parent_group: null },
  { privilege: "SELECT", level: "COLUMN", parent_group: "ALL" },
  { privilege: "INSERT", level: "COLUMN", parent_group: "ALL" },
  { privilege: "ALTER", level: null, parent_group: "ALL" },
  { privilege: "ALTER TABLE", level: null, parent_group: "ALTER" },
  { privilege: "ALTER UPDATE", aliases: ["UPDATE"], level: "COLUMN", parent_group: "ALTER TABLE" },
  { privilege: "ALTER DELETE", aliases: ["DELETE"], level: "COLUMN", parent_group: "ALTER TABLE" },
  { privilege: "ALTER COLUMN", level: null, parent_group: "ALTER TABLE" },
  { privilege: "ALTER ADD COLUMN", level: "COLUMN", parent_group: "ALTER COLUMN" },
  { privilege: "ALTER DROP COLUMN", level: "COLUMN", parent_group: "ALTER COLUMN" },
  { privilege: "ALTER NAMED COLLECTION", level: "NAMED_COLLECTION", parent_group: "ALTER" },
  { privilege: "CREATE", level: null, parent_group: "ALL" },
  { privilege: "CREATE TABLE", level: "TABLE", parent_group: "CREATE" },
  { privilege: "CREATE FUNCTION", level: "GLOBAL", parent_group: "CREATE" },
  { privilege: "DROP", level: null, parent_group: "ALL" },
  { privilege: "DROP TABLE", level: "TABLE", parent_group: "DROP" },
  { privilege: "KILL QUERY", level: "GLOBAL", parent_group: "ALL" },
  { privilege: "ACCESS MANAGEMENT", level: null, parent_group: "ALL" },
  { privilege: "CREATE USER", level: "USER_NAME", parent_group: "ACCESS MANAGEMENT" },
  { privilege: "ALTER USER", level: "USER_NAME", parent_group: "ACCESS MANAGEMENT" },
  { privilege: "DROP USER", level: "USER_NAME", parent_group: "ACCESS MANAGEMENT" },
  { privilege: "CREATE ROLE", level: "USER_NAME", parent_group: "ACCESS MANAGEMENT" },
  { privilege: "ALTER ROLE", level: "USER_NAME", parent_group: "ACCESS MANAGEMENT" },
  { privilege: "DROP ROLE", level: "USER_NAME", parent_group: "ACCESS MANAGEMENT" },
  { privilege: "ROLE ADMIN", level: "GLOBAL", parent_group: "ACCESS MANAGEMENT" },
];
const TREE = buildPrivilegeTree(TREE_ROWS);

function holds(lines: string[], privilege: string, database: string | null, table?: string): boolean {
  return holdsPrivilege([parseGrantLines(lines)], TREE, privilege, { database, table });
}

describe("quoteGrantName", () => {
  it("keeps plain names bare and backquotes the rest", () => {
    expect(quoteGrantName("chouse_reader")).toBe("chouse_reader");
    expect(quoteGrantName("chouse-reader")).toBe("`chouse-reader`");
    expect(quoteGrantName("a`b")).toBe("`a\\`b`");
    expect(quoteGrantName("a\\b")).toBe("`a\\\\b`");
    expect(quoteGrantName("x` TO admin; DROP USER y --")).toBe("`x\\` TO admin; DROP USER y --`");
  });
});

describe("parseGrantLines", () => {
  it("parses targets, revokes and column grants", () => {
    const parsed = parseGrantLines([
      "GRANT SELECT, KILL QUERY ON *.* TO r1",
      "GRANT CREATE USER ON * TO r1",
      "GRANT INSERT(a, b), ALTER UPDATE ON analytics.t TO r1",
      "GRANT SELECT ON `my-db`.`t.x` TO `odd user` WITH GRANT OPTION",
      "REVOKE SELECT ON system.processes FROM r1",
      "GRANT TABLE ENGINE ON MergeTree TO r1",
      "GRANT monrole TO r1",
    ]);
    expect(parsed).toEqual([
      { kind: "GRANT", privileges: ["SELECT", "KILL QUERY"], database: null, table: null },
      { kind: "GRANT", privileges: ["CREATE USER"], database: null, table: null },
      { kind: "GRANT", privileges: ["ALTER UPDATE"], database: "analytics", table: "t" },
      { kind: "GRANT", privileges: ["SELECT"], database: "my-db", table: "t.x" },
      { kind: "REVOKE", privileges: ["SELECT"], database: "system", table: "processes" },
      { kind: "GRANT", privileges: ["TABLE ENGINE"], database: "MergeTree", table: "" },
    ]);
  });

  it("skips lines that are only column grants", () => {
    expect(parseGrantLines(["GRANT SELECT(a) ON db.t TO u"])).toEqual([]);
  });
});

describe("holdsPrivilege", () => {
  it("accepts the privilege, an ancestor, or ALL on a covering target", () => {
    expect(holds(["GRANT KILL QUERY ON *.* TO u"], "KILL QUERY", null)).toBe(true);
    expect(holds(["GRANT ALL ON *.* TO u"], "KILL QUERY", null)).toBe(true);
    expect(holds(["GRANT ALTER ON analytics.* TO u"], "ALTER TABLE", "analytics")).toBe(true);
    expect(holds(["GRANT ACCESS MANAGEMENT ON *.* TO u"], "ROLE ADMIN", null)).toBe(true);
    expect(holds(["GRANT CREATE TABLE ON *.* TO u"], "CREATE TABLE", "analytics")).toBe(true);
  });

  it("rejects a narrower target or another database", () => {
    expect(holds(["GRANT CREATE TABLE ON analytics.* TO u"], "CREATE TABLE", "other")).toBe(false);
    expect(holds(["GRANT CREATE TABLE ON analytics.t TO u"], "CREATE TABLE", "analytics")).toBe(false);
    expect(holds(["GRANT KILL QUERY ON analytics.* TO u"], "KILL QUERY", null)).toBe(false);
    expect(holds(["GRANT INSERT(a) ON analytics.* TO u"], "INSERT", "analytics")).toBe(false);
    expect(holds([], "KILL QUERY", null)).toBe(false);
  });

  it("honours prefix wildcards", () => {
    expect(holds(["GRANT INSERT ON analytics*.* TO u"], "INSERT", "analytics_eu")).toBe(true);
    expect(holds(["GRANT INSERT ON analytics*.* TO u"], "INSERT", "raw")).toBe(false);
  });

  it("matches a single table target", () => {
    expect(holds(["GRANT SELECT ON system.query_log TO u"], "SELECT", "system", "query_log")).toBe(true);
    expect(holds(["GRANT SELECT ON system.parts TO u"], "SELECT", "system", "query_log")).toBe(false);
  });

  it("treats a revoke inside the target as not held", () => {
    expect(holds(["GRANT INSERT ON analytics.* TO u", "REVOKE INSERT ON analytics.secret FROM u"], "INSERT", "analytics")).toBe(false);
    expect(holds(["GRANT SELECT ON *.* TO u", "REVOKE SELECT ON system.processes FROM u"], "SELECT", "system", "query_log")).toBe(true);
    expect(holds(["GRANT SELECT ON *.* TO u", "REVOKE SELECT ON system.processes FROM u"], "SELECT", "system", "processes")).toBe(false);
    expect(holds(["GRANT ALTER ON analytics.* TO u", "REVOKE ALTER DELETE ON analytics.* FROM u"], "ALTER TABLE", "analytics")).toBe(false);
  });

  it("counts a group as held when ClickHouse printed it as all of its children", () => {
    const expanded = ["GRANT CREATE USER, ALTER USER, DROP USER, CREATE ROLE, ALTER ROLE, DROP ROLE ON * TO u", "GRANT ROLE ADMIN ON *.* TO u"];
    expect(holds(expanded, "ACCESS MANAGEMENT", null)).toBe(true);
    expect(holds(["GRANT ALTER UPDATE, ALTER DELETE, ALTER ADD COLUMN, ALTER DROP COLUMN ON analytics.* TO u"], "ALTER TABLE", "analytics")).toBe(true);
    expect(holds(["GRANT ALTER UPDATE, ALTER ADD COLUMN, ALTER DROP COLUMN ON analytics.* TO u"], "ALTER TABLE", "analytics")).toBe(false);
  });

  it("ignores children that can't be granted on a database when checking one", () => {
    // ALTER NAMED COLLECTION is never part of ALTER on db.*.
    expect(holds(["GRANT ALTER TABLE ON analytics.* TO u"], "ALTER", "analytics")).toBe(true);
    expect(holds(["GRANT ALTER TABLE ON *.* TO u"], "ALTER", null)).toBe(false);
  });

  it("combines grants from the user and each role", () => {
    const sets = [parseGrantLines(["GRANT ALTER UPDATE, ALTER DELETE ON analytics.* TO u"]), parseGrantLines(["GRANT ALTER COLUMN ON analytics.* TO r"])];
    expect(holdsPrivilege(sets, TREE, "ALTER TABLE", { database: "analytics" })).toBe(true);
    // A role's revoke only narrows that role.
    const withRevoke = [parseGrantLines(["GRANT INSERT ON analytics.* TO u"]), parseGrantLines(["GRANT INSERT ON *.* TO r", "REVOKE INSERT ON analytics.* FROM r"])];
    expect(holdsPrivilege(withRevoke, TREE, "INSERT", { database: "analytics" })).toBe(true);
  });

  it("resolves aliases", () => {
    expect(holds(["GRANT ALL PRIVILEGES ON *.* TO u"], "KILL QUERY", null)).toBe(true);
    expect(holds(["GRANT DELETE, UPDATE, ALTER COLUMN ON db.* TO u"], "ALTER TABLE", "db")).toBe(true);
  });

  it("without a tree, only exact grants and ALL count", () => {
    const bare = buildPrivilegeTree([]);
    expect(holdsPrivilege([parseGrantLines(["GRANT KILL QUERY ON *.* TO u"])], bare, "KILL QUERY", { database: null })).toBe(true);
    expect(holdsPrivilege([parseGrantLines(["GRANT ALL ON *.* TO u"])], bare, "KILL QUERY", { database: null })).toBe(true);
    expect(holdsPrivilege([parseGrantLines(["GRANT ACCESS MANAGEMENT ON *.* TO u"])], bare, "CREATE USER", { database: null })).toBe(false);
  });
});

describe("requiredGrantFromError", () => {
  it("reads the grant from ClickHouse's message, without the column list", () => {
    expect(requiredGrantFromError("r1: Not enough privileges. To execute this query, it's necessary to have the grant SELECT ON system.metric_log. (ACCESS_DENIED) (version 26.5.7.64)")).toBe("SELECT ON system.metric_log");
    expect(requiredGrantFromError("necessary to have the grant SELECT(hostname, event_date, ProfileEvent_Query) ON system.metric_log. (ACCESS_DENIED)")).toBe("SELECT ON system.metric_log");
    expect(requiredGrantFromError("Authentication failed")).toBeNull();
  });
});

// ============================================
// checkConnectionPrivileges
// ============================================

interface FakeServer {
  /** Tables whose probe fails, with the ClickHouse error type. */
  tables?: Record<string, { type: string; message?: string }>;
  grantsFinal?: string[] | "unsupported";
  grants?: string[];
  roles?: Record<string, string[]>;
  privilegesTree?: PrivilegeTreeRow[] | "denied";
  /** What `system.databases` lists; unset makes the query fail. */
  databases?: string[];
  /** The profile's `readonly`; unset makes the query fail. */
  readonly?: number;
}

class FakeClickHouseError extends Error {
  type: string;
  constructor(type: string, message: string) {
    super(message);
    this.type = type;
  }
}

function fakeClient(server: FakeServer): { client: ChExecutor; queries: string[] } {
  const queries: string[] = [];
  const respond = (rows: unknown[] | string[], text = false): { json: () => Promise<unknown>; text: () => Promise<string> } => ({
    json: async () => rows,
    text: async () => (text ? (rows as string[]).join("\n") + "\n" : ""),
  });
  const client = {
    query: async ({ query }: { query: string }) => {
      queries.push(query);
      const probe = /^(?:DESCRIBE TABLE \(SELECT \* FROM system\.(\w+)\)|SELECT \* FROM system\.(\w+) LIMIT 0)$/.exec(query);
      const table = probe?.[1] ?? probe?.[2];
      if (table) {
        const failure = server.tables?.[table];
        if (failure) throw new FakeClickHouseError(failure.type, failure.message ?? `${failure.type} on ${table}`);
        return respond([]);
      }
      if (query === "SHOW GRANTS FINAL") {
        if (server.grantsFinal === "unsupported") throw new FakeClickHouseError("SYNTAX_ERROR", "Syntax error: failed at position 13 ('FINAL')");
        return respond(server.grantsFinal ?? [], true);
      }
      if (query === "SHOW GRANTS") return respond(server.grants ?? [], true);
      if (query === "SELECT role_name FROM system.enabled_roles") return respond(Object.keys(server.roles ?? {}), true);
      const role = /^SHOW GRANTS FOR (.+)$/.exec(query)?.[1];
      if (role) return respond(server.roles?.[role.replace(/`/g, "")] ?? [], true);
      if (query === "SELECT name FROM system.databases ORDER BY name") {
        if (!server.databases) throw new FakeClickHouseError("TIMEOUT_EXCEEDED", "Timeout exceeded");
        return respond(server.databases, true);
      }
      if (query.startsWith("SELECT privilege, aliases, level, parent_group FROM system.privileges")) {
        if (server.privilegesTree === "denied") throw new FakeClickHouseError("ACCESS_DENIED", "Not enough privileges");
        return respond(server.privilegesTree ?? TREE_ROWS);
      }
      if (query === "SELECT getSetting('readonly')" && server.readonly !== undefined) return respond([String(server.readonly)], true);
      throw new Error(`unexpected query: ${query}`);
    },
  };
  // Only `query` is used by the check; the cast keeps the fake small.
  return { client: client as unknown as ChExecutor, queries };
}

const FULL_GRANTS = ["GRANT ALL ON *.* TO chouse"];

function feature(report: Awaited<ReturnType<typeof checkConnectionPrivileges>>, id: string): (typeof report.features)[number] {
  const found = report.features.find((f) => f.id === id);
  if (!found) throw new Error(`no feature ${id}`);
  return found;
}

describe("checkConnectionPrivileges", () => {
  it("passes a fully granted user and lists tables the server doesn't have", async () => {
    const { client } = fakeClient({ grantsFinal: FULL_GRANTS, tables: { crash_log: { type: "UNKNOWN_TABLE" }, distributed_ddl_queue: { type: "NO_ELEMENTS_IN_CONFIG" } } });
    const report = await checkConnectionPrivileges(client, { username: "chouse", database: "analytics" });
    expect(report.ok).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.missingCount).toBe(0);
    expect(report.optionalMissingCount).toBe(0);
    expect(report.grantScript).toBe("");
    expect(report.optionalGrantScript).toBe("");
    expect(feature(report, "monitoring").unavailable).toEqual(["system.distributed_ddl_queue", "system.crash_log"]);
    expect(report.features.map((f) => f.id)).toEqual(PRIVILEGE_FEATURES.map((f) => f.id));
  });

  it("reports denied tables and missing privileges with GRANT statements", async () => {
    const { client } = fakeClient({
      grantsFinal: ["GRANT SELECT ON analytics.* TO `chouse-ro`", "GRANT CREATE TABLE, INSERT ON analytics.* TO `chouse-ro`"],
      tables: {
        metric_log: { type: "ACCESS_DENIED", message: "Not enough privileges. To execute this query, it's necessary to have the grant SELECT(a, b) ON system.metric_log. (ACCESS_DENIED)" },
        processes: { type: "ACCESS_DENIED", message: "Not enough privileges" },
        users: { type: "ACCESS_DENIED", message: "Not enough privileges. To execute this query, it's necessary to have the grant SELECT ON system.users. (ACCESS_DENIED)" },
      },
    });
    const report = await checkConnectionPrivileges(client, { username: "chouse-ro", database: "analytics" });
    expect(report.ok).toBe(false);
    expect(feature(report, "core").status).toBe("granted");
    expect(feature(report, "monitoring").missing).toEqual(["SELECT ON system.processes", "SELECT ON system.metric_log"]);
    // processes is needed by two features but counted once.
    expect(feature(report, "observability").missing).toEqual(["SELECT ON system.processes"]);
    expect(feature(report, "query_control").grants).toEqual(["GRANT KILL QUERY ON *.* TO `chouse-ro`;"]);
    expect(feature(report, "data_editing").grants).toEqual(["GRANT ALTER TABLE, DROP TABLE ON analytics.* TO `chouse-ro`;"]);
    expect(feature(report, "access_admin").grants).toEqual([
      "GRANT SELECT ON system.users TO `chouse-ro`;",
      "GRANT CREATE USER, ALTER USER, DROP USER, CREATE ROLE, ALTER ROLE, DROP ROLE, ROLE ADMIN ON *.* TO `chouse-ro`;",
    ]);
    // Only reading blocks the save: the rest is counted and scripted apart.
    for (const id of ["query_control", "data_editing", "access_admin"]) expect(feature(report, id).required).toBe(false);
    expect(report.complete).toBe(false);
    expect(report.missingCount).toBe(2);
    expect(report.optionalMissingCount).toBe(11);
    expect(report.grantScript.split("\n")).toEqual([
      "GRANT SELECT ON system.processes TO `chouse-ro`;",
      "GRANT SELECT ON system.metric_log TO `chouse-ro`;",
    ]);
    expect(report.optionalGrantScript.split("\n")).toEqual([
      "GRANT KILL QUERY ON *.* TO `chouse-ro`;",
      "GRANT ALTER TABLE, DROP TABLE ON analytics.* TO `chouse-ro`;",
      "GRANT SELECT ON system.users TO `chouse-ro`;",
      "GRANT CREATE USER, ALTER USER, DROP USER, CREATE ROLE, ALTER ROLE, DROP ROLE, ROLE ADMIN ON *.* TO `chouse-ro`;",
    ]);
    const message = privilegeReportMessage(report);
    expect(message).toStartWith("chouse-ro is missing 2 privileges across 2 features. Run as an admin, then save again:\nGRANT SELECT ON system.processes");
    expect(message).not.toContain("CREATE USER");
    expect(message).not.toContain("KILL QUERY");
    expect(message).not.toContain("ALTER TABLE");
  });

  it("saves a login that can only read, and reports what is optional and missing", async () => {
    const { client } = fakeClient({
      grantsFinal: ["GRANT SHOW ON *.* TO ro", "GRANT SELECT ON system.* TO ro"],
      tables: Object.fromEntries(["users", "roles", "grants", "role_grants"].map((table) => [table, { type: "ACCESS_DENIED", message: "Not enough privileges" }])),
      databases: ["default", "system"],
      readonly: 0,
    });
    const report = await checkConnectionPrivileges(client, { username: "ro", database: "shop" });
    expect(report.ok).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.missingCount).toBe(0);
    expect(report.grantScript).toBe("");
    for (const id of ["core", "monitoring", "observability"]) expect(feature(report, id)).toMatchObject({ required: true, status: "granted" });
    expect(feature(report, "query_control")).toMatchObject({ required: false, status: "missing", missing: ["KILL QUERY ON *.*"], grants: ["GRANT KILL QUERY ON *.* TO ro;"] });
    expect(feature(report, "data_editing")).toMatchObject({
      required: false,
      status: "missing",
      missing: ["CREATE TABLE ON shop.*", "INSERT ON shop.*", "ALTER TABLE ON shop.*", "DROP TABLE ON shop.*"],
      grants: ["GRANT CREATE TABLE, INSERT, ALTER TABLE, DROP TABLE ON shop.* TO ro;"],
    });
    expect(feature(report, "access_admin")).toMatchObject({ required: false, status: "missing" });
    // Each optional feature says what a person cannot do without it; a required one has nothing to say.
    for (const id of ["query_control", "data_editing", "access_admin"]) expect(feature(report, id).withoutIt?.length).toBeGreaterThan(0);
    expect(feature(report, "data_editing").withoutIt).toContain("Importing data from a file");
    expect("withoutIt" in feature(report, "core")).toBe(false);
    expect(report.optionalGrantScript.split("\n").slice(0, 2)).toEqual([
      "GRANT KILL QUERY ON *.* TO ro;",
      "GRANT CREATE TABLE, INSERT, ALTER TABLE, DROP TABLE ON shop.* TO ro;",
    ]);
    expect(privilegeReportMessage(report)).toBe("ro is missing 0 privileges across 0 features.");
  });

  it("still refuses a login that cannot read the system tables", async () => {
    const denied = (table: string): { type: string; message: string } => ({ type: "ACCESS_DENIED", message: `Not enough privileges. To execute this query, it's necessary to have the grant SELECT ON system.${table}. (ACCESS_DENIED)` });
    const { client } = fakeClient({
      grantsFinal: ["GRANT ALL ON shop.* TO writer", "GRANT KILL QUERY ON *.* TO writer"],
      tables: { query_log: denied("query_log"), parts: denied("parts"), tables: denied("tables") },
    });
    const report = await checkConnectionPrivileges(client, { username: "writer", database: "shop" });
    expect(report.ok).toBe(false);
    expect(feature(report, "core")).toMatchObject({ required: true, status: "missing", missing: ["SELECT ON system.tables"] });
    expect(feature(report, "monitoring").status).toBe("missing");
    expect(feature(report, "data_editing").status).toBe("granted");
    expect(report.grantScript).toContain("GRANT SELECT ON system.query_log TO writer;");
  });

  it("writes a read-only role script for a shared login, quoting odd names", async () => {
    const { client } = fakeClient({ grantsFinal: FULL_GRANTS });
    const report = await checkConnectionPrivileges(client, { username: "svc-chouse", database: "my db" });
    expect(report.readOnlyRoleScript).toBe(readOnlyRoleScript("svc-chouse", "my db"));
    const lines = (report.readOnlyRoleScript ?? "").split("\n");
    expect(lines.filter((line) => !line.startsWith("--"))).toEqual([
      "CREATE ROLE IF NOT EXISTS chouse_readonly;",
      "GRANT SELECT ON system.* TO chouse_readonly;",
      "GRANT SHOW ON *.* TO chouse_readonly;",
      "GRANT SHOW SETTINGS PROFILES ON *.* TO chouse_readonly;",
      "GRANT chouse_readonly TO `svc-chouse`;",
    ]);
    const comments = lines.filter((line) => line.startsWith("--")).join("\n");
    expect(comments).toContain("system.query_log shows the text of every user's queries");
    expect(comments).toContain("system.part_log exception text can contain data values");
    expect(comments).toContain("system.processes shows other users' running queries");
    expect(comments).toContain("-- GRANT SELECT ON `my db`.* TO chouse_readonly;");
    // A name cannot close the quoting or start a statement of its own.
    const hostile = readOnlyRoleScript("u`; DROP USER x; --", "d\\`\nGRANT ALL");
    expect(hostile).toContain("GRANT chouse_readonly TO `u\\`; DROP USER x; --`;");
    expect(hostile).toContain("-- GRANT SELECT ON your_database.* TO chouse_readonly;");
    expect(hostile.split("\n").filter((line) => !line.startsWith("--") && !/^(CREATE ROLE IF NOT EXISTS|GRANT (SELECT|SHOW|chouse_readonly)) /.test(line))).toEqual([]);
  });

  it("reports a read-only profile as a note, without changing what blocks", async () => {
    for (const [level, phrase] of [[1, "readonly = 1"], [2, "readonly = 2"]] as const) {
      const { client } = fakeClient({ grantsFinal: FULL_GRANTS, readonly: level });
      const report = await checkConnectionPrivileges(client, { username: "u" });
      expect(report.ok).toBe(true);
      expect(report.profileReadOnly).toBe(level);
      expect(report.profileNote).toContain(phrase);
    }
    expect(profileReadOnlyNote(1)).toStartWith("This login is read-only at the profile level (readonly = 1): CHouse cannot attach its usual limits and tags; attribution uses query ids.");
    expect(profileReadOnlyNote(1)).toContain("readonly = 2");

    const plain = await checkConnectionPrivileges(fakeClient({ grantsFinal: FULL_GRANTS, readonly: 0 }).client, { username: "u" });
    expect(plain.profileReadOnly).toBe(0);
    expect("profileNote" in plain).toBe(false);
    // The setting could not be read: unknown, and nothing fails.
    const unknown = await checkConnectionPrivileges(fakeClient({ grantsFinal: FULL_GRANTS }).client, { username: "u" });
    expect(unknown).toMatchObject({ ok: true, profileReadOnly: null });
  });

  it("asks for the profile before the other checks, so a read-only login is known before they run side by side", async () => {
    const { client, queries } = fakeClient({ grantsFinal: FULL_GRANTS, readonly: 1 });
    await checkConnectionPrivileges(client, { username: "u" });
    expect(queries[0]).toBe("SELECT getSetting('readonly')");
  });

  it("checks data editing on the default database when none is set, quoting odd names", async () => {
    const { client } = fakeClient({ grantsFinal: ["GRANT SELECT, KILL QUERY, ACCESS MANAGEMENT ON *.* TO u"] });
    const report = await checkConnectionPrivileges(client, { username: "u", database: "  " });
    expect(report.database).toBe("default");
    expect(feature(report, "data_editing").grants).toEqual(["GRANT CREATE TABLE, INSERT, ALTER TABLE, DROP TABLE ON default.* TO u;"]);
    const odd = await checkConnectionPrivileges(fakeClient({ grantsFinal: [] }).client, { username: "u", database: "my-db" });
    expect(feature(odd, "data_editing").grants[0]).toContain(" ON `my-db`.* TO u;");
  });

  it("falls back to SHOW GRANTS plus each enabled role on servers without FINAL", async () => {
    const { client, queries } = fakeClient({
      grantsFinal: "unsupported",
      grants: ["GRANT KILL QUERY ON *.* TO u", "GRANT ops TO u"],
      roles: { ops: ["GRANT CREATE TABLE, INSERT, ALTER, DROP ON analytics.* TO ops"], "odd-role": ["GRANT ACCESS MANAGEMENT ON *.* TO `odd-role`"] },
    });
    const report = await checkConnectionPrivileges(client, { username: "u", database: "analytics" });
    expect(report.ok).toBe(true);
    expect(queries).toContain("SHOW GRANTS FOR `odd-role`");
  });

  it("needs the query_log grant even before the server has created the table", async () => {
    const lazy = { query_log: { type: "UNKNOWN_TABLE" } };
    const without = await checkConnectionPrivileges(fakeClient({ grantsFinal: ["GRANT KILL QUERY, ACCESS MANAGEMENT ON *.* TO u", "GRANT CREATE TABLE, INSERT, ALTER, DROP ON default.* TO u"], tables: lazy }).client, { username: "u" });
    expect(feature(without, "monitoring").missing).toEqual(["SELECT ON system.query_log"]);
    const withGrant = await checkConnectionPrivileges(fakeClient({ grantsFinal: FULL_GRANTS, tables: lazy }).client, { username: "u" });
    expect(feature(withGrant, "monitoring").unavailable).toEqual(["system.query_log"]);
    expect(withGrant.ok).toBe(true);
  });

  it("describes parts_columns instead of reading it, and reads every other table", async () => {
    const { client, queries } = fakeClient({ grantsFinal: FULL_GRANTS });
    await checkConnectionPrivileges(client, { username: "u" });
    // Reading parts_columns lists every column of every part, even with LIMIT 0 (#452).
    expect(queries).not.toContain("SELECT * FROM system.parts_columns LIMIT 0");
    // The rest are read: system.users and others check access only then.
    expect(queries.filter((q) => q.startsWith("DESCRIBE"))).toEqual(["DESCRIBE TABLE (SELECT * FROM system.parts_columns)"]);
    expect(queries).toContain("SELECT * FROM system.users LIMIT 0");
  });

  it("reports a missing parts_columns grant from the describe", async () => {
    const { client } = fakeClient({ grantsFinal: FULL_GRANTS, tables: { parts_columns: { type: "ACCESS_DENIED", message: "Not enough privileges" } } });
    const report = await checkConnectionPrivileges(client, { username: "u" });
    expect(report.ok).toBe(false);
    expect(feature(report, "monitoring").missing).toEqual(["SELECT ON system.parts_columns"]);
  });

  it("fails a feature whose check errored, without inventing a grant", async () => {
    const { client } = fakeClient({ grantsFinal: FULL_GRANTS, tables: { replicas: { type: "TIMEOUT_EXCEEDED", message: "Timeout exceeded: elapsed 5 seconds\nstack…" } } });
    const report = await checkConnectionPrivileges(client, { username: "u" });
    expect(report.ok).toBe(false);
    expect(report.missingCount).toBe(0);
    expect(feature(report, "monitoring").errors).toEqual(["system.replicas: Timeout exceeded: elapsed 5 seconds"]);
    expect(feature(report, "monitoring").grants).toEqual([]);
    expect(privilegeReportMessage(report)).toBe("Couldn't check every privilege for u: system.replicas: Timeout exceeded: elapsed 5 seconds. Try again.");
  });

  it("passes the save without access management, and says the report is incomplete", async () => {
    const { client } = fakeClient({
      grantsFinal: ["GRANT SELECT, KILL QUERY ON *.* TO reader", "GRANT CREATE TABLE, INSERT, ALTER, DROP ON default.* TO reader"],
      tables: {
        users: { type: "ACCESS_DENIED", message: "Not enough privileges" },
        roles: { type: "ACCESS_DENIED", message: "Not enough privileges" },
        grants: { type: "ACCESS_DENIED", message: "Not enough privileges" },
        role_grants: { type: "ACCESS_DENIED", message: "Not enough privileges" },
      },
    });
    const report = await checkConnectionPrivileges(client, { username: "reader" });
    expect(report.ok).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.missingCount).toBe(0);
    expect(report.grantScript).toBe("");
    expect(report.optionalMissingCount).toBe(11);
    expect(report.optionalGrantScript.split("\n")).toEqual([
      "GRANT SELECT ON system.users TO reader;",
      "GRANT SELECT ON system.roles TO reader;",
      "GRANT SELECT ON system.grants TO reader;",
      "GRANT SELECT ON system.role_grants TO reader;",
      "GRANT CREATE USER, ALTER USER, DROP USER, CREATE ROLE, ALTER ROLE, DROP ROLE, ROLE ADMIN ON *.* TO reader;",
    ]);
    expect(feature(report, "access_admin").status).toBe("missing");
  });

  it("doesn't block on a check that errored in an optional feature", async () => {
    const { client } = fakeClient({ grantsFinal: FULL_GRANTS, tables: { role_grants: { type: "TIMEOUT_EXCEEDED", message: "Timeout exceeded" } } });
    const report = await checkConnectionPrivileges(client, { username: "u" });
    expect(report.ok).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.optionalMissingCount).toBe(0);
    expect(feature(report, "access_admin").errors).toEqual(["system.role_grants: Timeout exceeded"]);
    expect(report.grantScript).toBe("");
    expect(report.optionalGrantScript).toBe("");
  });

  it("requires only the features that read", () => {
    expect(PRIVILEGE_FEATURES.filter((f) => f.required).map((f) => f.id)).toEqual(["core", "monitoring", "observability"]);
    // What is required holds no privilege beyond reading system tables.
    expect(PRIVILEGE_FEATURES.filter((f) => f.required).flatMap((f) => f.privileges)).toEqual([]);
    for (const optional of PRIVILEGE_FEATURES.filter((f) => !f.required)) expect(optional.withoutIt?.length).toBeGreaterThan(0);
  });

  it("reports, for information, what the user can do in the other databases", async () => {
    const { client } = fakeClient({
      grantsFinal: [
        "GRANT KILL QUERY ON *.* TO u",
        "GRANT SELECT, CREATE TABLE, INSERT, ALTER, DROP ON analytics.* TO u",
        "GRANT SELECT ON raw.* TO u",
        "GRANT SELECT, CREATE TABLE, INSERT, ALTER, DROP ON `stage*`.* TO u",
        "GRANT SELECT ON `odd-db`.events TO u",
      ],
      databases: ["INFORMATION_SCHEMA", "analytics", "information_schema", "odd-db", "raw", "stage_eu", "system"],
    });
    const report = await checkConnectionPrivileges(client, { username: "u", database: "analytics" });
    expect(report.otherDatabases.total).toBe(3);
    expect(report.otherDatabases.databases).toEqual([
      { name: "odd-db", query: "some", edit: false },
      { name: "raw", query: "all", edit: false },
      { name: "stage_eu", query: "all", edit: true },
    ]);
    expect(report.otherDatabases.grantScript.split("\n")).toEqual([
      "GRANT SELECT, CREATE TABLE, INSERT, ALTER TABLE, DROP TABLE ON `odd-db`.* TO u;",
      "GRANT CREATE TABLE, INSERT, ALTER TABLE, DROP TABLE ON raw.* TO u;",
    ]);
    // Information only: read-only databases don't fail the save (only access admin, optional, is missing).
    expect(report.ok).toBe(true);
    expect(report.complete).toBe(false);
    expect(feature(report, "data_editing").status).toBe("granted");
  });

  it("caps the database list, and leaves it empty when it can't be read", async () => {
    const many = Array.from({ length: OTHER_DATABASES_LIMIT + 5 }, (_, i) => `db${String(i).padStart(3, "0")}`);
    const capped = await checkConnectionPrivileges(fakeClient({ grantsFinal: FULL_GRANTS, databases: ["default", ...many] }).client, { username: "u" });
    expect(capped.otherDatabases.total).toBe(OTHER_DATABASES_LIMIT + 5);
    expect(capped.otherDatabases.databases).toHaveLength(OTHER_DATABASES_LIMIT);
    expect(capped.otherDatabases.databases.every((db) => db.query === "all" && db.edit)).toBe(true);
    expect(capped.otherDatabases.grantScript).toBe("");

    const unreadable = await checkConnectionPrivileges(fakeClient({ grantsFinal: FULL_GRANTS }).client, { username: "u" });
    expect(unreadable.ok).toBe(true);
    expect(unreadable.otherDatabases).toEqual({ total: null, databases: [], grantScript: "" });
  });

  it("still works when system.privileges is unreadable", async () => {
    const { client } = fakeClient({ grantsFinal: FULL_GRANTS, privilegesTree: "denied" });
    expect((await checkConnectionPrivileges(client, { username: "u" })).ok).toBe(true);
  });

  it("lets connection errors through", async () => {
    const client = { query: async () => { throw new FakeClickHouseError("AUTHENTICATION_FAILED", "Authentication failed"); } };
    await expect(checkConnectionPrivileges(client as unknown as ChExecutor, { username: "u" })).rejects.toThrow("Authentication failed");
  });
});

// A `shared_ceiling` connection (ADR 0033 §5): the login holds nothing, so the
// report is about the system role, and data editing is each person's mapped role's.
describe("checkConnectionPrivileges on a role-ceiling connection", () => {
  const SYSTEM_ROLE = { chouse_system: ["GRANT SELECT ON system.* TO chouse_system", "GRANT SHOW, KILL QUERY ON *.* TO chouse_system"] };
  const ceiling = { kind: "shared_ceiling", systemRole: "chouse_system" };

  it("passes with a system role that reads system tables and stops queries, with no data grant anywhere", async () => {
    const { client } = fakeClient({ grantsFinal: "unsupported", grants: ["GRANT chouse_system TO svc"], roles: SYSTEM_ROLE, databases: ["system", "shop"] });
    const report = await checkConnectionPrivileges(client, { username: "svc", database: "shop", ceiling });
    expect(report).toMatchObject({ kind: "shared_ceiling", ok: true, missingCount: 0 });
    const source = Object.fromEntries(report.features.map((f) => [f.id, f.source]));
    expect(source).toEqual({ core: "system_role", monitoring: "system_role", observability: "system_role", query_control: "system_role", clickhouse_roles: "system_role", data_editing: "mapped_role", access_admin: "unavailable" });
    expect(feature(report, "clickhouse_roles")).toMatchObject({ required: true, status: "granted", missing: [], grants: [] });
    // Not the login's to hold: never missing, never blocking, nothing to grant.
    for (const id of ["data_editing", "access_admin"]) {
      expect(report.features.find((f) => f.id === id)).toMatchObject({ required: false, status: "granted", missing: [], grants: [] });
    }
    expect(report.otherDatabases).toEqual({ total: null, databases: [], grantScript: "" });
  });

  it("requires system.roles on a role-ceiling connection and names the system role in the grant", async () => {
    const { client } = fakeClient({
      grantsFinal: "unsupported",
      grants: ["GRANT chouse_system TO svc"],
      roles: SYSTEM_ROLE,
      tables: { roles: { type: "ACCESS_DENIED", message: "Not enough privileges. To execute this query, it's necessary to have the grant SHOW ROLES ON *.*. (ACCESS_DENIED)" } },
      databases: [],
    });
    const report = await checkConnectionPrivileges(client, { username: "svc", database: "shop", ceiling });
    expect(report.ok).toBe(false);
    expect(report.missingCount).toBe(1);
    expect(feature(report, "clickhouse_roles")).toMatchObject({
      required: true,
      status: "missing",
      missing: ["SHOW ROLES ON *.*"],
      grants: ["GRANT SHOW ROLES ON *.* TO chouse_system;"],
      source: "system_role",
    });
    expect(report.grantScript).toBe("GRANT SHOW ROLES ON *.* TO chouse_system;");
  });

  it("handles a bare ClickHouse privilege error without an ON clause cleanly", async () => {
    const { client } = fakeClient({
      grantsFinal: "unsupported",
      grants: ["GRANT chouse_system TO svc"],
      roles: SYSTEM_ROLE,
      tables: { roles: { type: "ACCESS_DENIED", message: "Not enough privileges. To execute this query, it's necessary to have the grant SHOW ROLES. (ACCESS_DENIED)" } },
      databases: [],
    });
    const report = await checkConnectionPrivileges(client, { username: "svc", database: "shop", ceiling });
    expect(report.ok).toBe(false);
    expect(feature(report, "clickhouse_roles").grants).toEqual(["GRANT SHOW ROLES ON *.* TO chouse_system;"]);
  });

  it("requires system.users on a personal connection and names the system role in the grant", async () => {
    const personal = { kind: "personal", systemRole: "chouse_system" };
    const passing = await checkConnectionPrivileges(
      fakeClient({ grantsFinal: "unsupported", grants: ["GRANT chouse_system TO svc"], roles: SYSTEM_ROLE, databases: [] }).client,
      { username: "svc", database: "shop", ceiling: personal },
    );
    expect(passing.ok).toBe(true);
    expect(Object.fromEntries(passing.features.map((f) => [f.id, f.source]))).toEqual({
      core: "system_role",
      monitoring: "system_role",
      observability: "system_role",
      query_control: "system_role",
      clickhouse_users: "system_role",
      data_editing: "person",
      access_admin: "unavailable",
    });

    const failing = await checkConnectionPrivileges(
      fakeClient({
        grantsFinal: "unsupported",
        grants: ["GRANT chouse_system TO svc"],
        roles: SYSTEM_ROLE,
        tables: { users: { type: "ACCESS_DENIED", message: "Not enough privileges. To execute this query, it's necessary to have the grant SHOW USERS ON *.*. (ACCESS_DENIED)" } },
        databases: [],
      }).client,
      { username: "svc", database: "shop", ceiling: personal },
    );
    expect(failing.ok).toBe(false);
    expect(failing.missingCount).toBe(1);
    expect(feature(failing, "clickhouse_users")).toMatchObject({
      required: true,
      status: "missing",
      missing: ["SHOW USERS ON *.*"],
      grants: ["GRANT SHOW USERS ON *.* TO chouse_system;"],
      source: "system_role",
    });
    expect(failing.grantScript).toBe("GRANT SHOW USERS ON *.* TO chouse_system;");
  });

  it("names the system role, not the login, in the grants it asks for", async () => {
    const { client } = fakeClient({ grantsFinal: "unsupported", grants: ["GRANT chouse_system TO svc"], roles: { chouse_system: ["GRANT SELECT ON system.* TO chouse_system"] }, databases: [] });
    const report = await checkConnectionPrivileges(client, { username: "svc", database: "shop", ceiling });
    expect(report.ok).toBe(false);
    expect(report.grantScript).toBe("GRANT KILL QUERY ON *.* TO chouse_system;");
    expect(report.grantScript).not.toContain("svc");
  });

  it("still requires the system role to stop queries on both kinds that have one, and offers no read-only script", async () => {
    for (const kind of ["shared_ceiling", "personal"]) {
      const { client } = fakeClient({ grantsFinal: "unsupported", grants: ["GRANT chouse_system TO svc"], roles: { chouse_system: ["GRANT SELECT ON system.* TO chouse_system", "GRANT SHOW ON *.* TO chouse_system"] }, databases: [] });
      const report = await checkConnectionPrivileges(client, { username: "svc", database: "shop", ceiling: { kind, systemRole: "chouse_system" } });
      expect(report.ok).toBe(false);
      expect(feature(report, "query_control")).toMatchObject({ required: true, status: "missing", missing: ["KILL QUERY ON *.*"], source: "system_role" });
      expect("withoutIt" in feature(report, "query_control")).toBe(false);
      expect(report.features.filter((f) => f.required).map((f) => f.id)).toEqual(["core", "monitoring", "observability", "query_control", kind === "personal" ? "clickhouse_users" : "clickhouse_roles"]);
      expect("readOnlyRoleScript" in report).toBe(false);
    }
  });

  it("leaves a shared connection's report without the new fields", async () => {
    const { client } = fakeClient({ grantsFinal: ["GRANT ALL ON *.* TO svc WITH GRANT OPTION"], databases: ["shop"] });
    const report = await checkConnectionPrivileges(client, { username: "svc", database: "shop" });
    expect("kind" in report).toBe(false);
    expect(report.features.every((f) => !("source" in f))).toBe(true);
  });
});
