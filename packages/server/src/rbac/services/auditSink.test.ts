import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import pino from "pino";

import { auditLine, auditStdoutEnabled, auditStdoutPiiEnabled, emitAuditEvent, maskSqlLiterals, redactAuditDetails, setAuditLoggerForTests, type AuditEvent } from "./auditSink";

const event: AuditEvent = {
  id: "audit-1",
  createdAt: new Date("2026-12-27T10:00:00.000Z"),
  action: "connection.update",
  status: "success",
  userId: "user-1",
  usernameSnapshot: "ada",
  emailSnapshot: "ada@example.com",
  resourceType: "connection",
  resourceId: "conn-1",
  ipAddress: "10.0.0.7",
  requestId: "req-1",
  details: { name: "prod", password: "hunter2", nested: { apiKey: "sk-123", tokenId: "pat-9", list: [{ clientSecret: "s" }] } },
};

/** A real Pino logger writing to memory, so a test sees the line as stdout would. */
function capture(): { lines: string[]; log: pino.Logger } {
  const lines: string[] = [];
  const log = pino({ level: "info" }, { write: (chunk: string) => void lines.push(chunk) });
  return { lines, log };
}

describe("auditStdoutEnabled", () => {
  it("is off by default and for a no", () => {
    for (const value of [undefined, "", "false", "0", "no", "off", " FALSE "]) {
      expect(auditStdoutEnabled({ AUDIT_LOG_STDOUT: value })).toBe(false);
    }
  });

  it("is on for a yes, in any case", () => {
    for (const value of ["true", "1", "yes", "on", " TRUE "]) {
      expect(auditStdoutEnabled({ AUDIT_LOG_STDOUT: value })).toBe(true);
    }
  });

  it("counts a value that is neither as off", () => {
    expect(auditStdoutEnabled({ AUDIT_LOG_STDOUT: "maybe" })).toBe(false);
  });
});

describe("auditStdoutPiiEnabled", () => {
  it("is off unless it is a yes", () => {
    for (const value of [undefined, "", "false", "0", "maybe"]) expect(auditStdoutPiiEnabled({ AUDIT_LOG_STDOUT_PII: value })).toBe(false);
    for (const value of ["true", "1", " YES ", "on"]) expect(auditStdoutPiiEnabled({ AUDIT_LOG_STDOUT_PII: value })).toBe(true);
  });

  it("does not follow AUDIT_LOG_STDOUT", () => {
    expect(auditStdoutPiiEnabled({ AUDIT_LOG_STDOUT: "true" })).toBe(false);
  });
});

describe("maskSqlLiterals", () => {
  it("replaces a password and an object-storage key", () => {
    expect(maskSqlLiterals("CREATE USER bob IDENTIFIED BY 'hunter2'")).toBe("CREATE USER bob IDENTIFIED BY '?'");
    expect(maskSqlLiterals("CREATE USER bob IDENTIFIED WITH sha256_password BY 'hunter2' HOST IP '10.0.0.1'")).toBe("CREATE USER bob IDENTIFIED WITH sha256_password BY '?' HOST IP '?'");
    expect(maskSqlLiterals("INSERT INTO t SELECT * FROM s3('https://b.s3.amazonaws.com/k.csv', 'AKIAKEY', 'secretkey', 'CSV')")).toBe("INSERT INTO t SELECT * FROM s3('?', '?', '?', '?')");
  });

  it("reads doubled quotes and backslash escapes as part of the literal", () => {
    expect(maskSqlLiterals("SELECT 'it''s', 'a\\'b', 'c\\\\', 1")).toBe("SELECT '?', '?', '?', 1");
    expect(maskSqlLiterals("ALTER USER u IDENTIFIED BY 'p''w\\'x' SETTINGS a = 1")).toBe("ALTER USER u IDENTIFIED BY '?' SETTINGS a = 1");
    expect(maskSqlLiterals("SELECT ''")).toBe("SELECT '?'");
  });

  it("masks a literal the text was cut inside, to the end", () => {
    expect(maskSqlLiterals("CREATE USER bob IDENTIFIED BY 'hunter2-is-very-lo")).toBe("CREATE USER bob IDENTIFIED BY '?'");
    expect(maskSqlLiterals("SELECT 'a', 'b\\")).toBe("SELECT '?', '?'");
  });

  it("is not thrown off by an apostrophe in a comment or a quoted name", () => {
    expect(maskSqlLiterals("-- don't\nCREATE USER u IDENTIFIED BY 'secret'")).toBe("-- don't\nCREATE USER u IDENTIFIED BY '?'");
    expect(maskSqlLiterals("/* it's */ CREATE USER u IDENTIFIED BY 'secret'")).toBe("/* it's */ CREATE USER u IDENTIFIED BY '?'");
    expect(maskSqlLiterals("# it's\nSELECT 'secret'")).toBe("# it's\nSELECT '?'");
    expect(maskSqlLiterals("SELECT `o'col`, \"it's\" FROM t WHERE k = 'secret'")).toBe("SELECT `o'col`, \"it's\" FROM t WHERE k = '?'");
  });

  it("masks heredoc literals", () => {
    expect(maskSqlLiterals("SELECT $doc$se'cret$doc$, 1")).toBe("SELECT '?', 1");
    expect(maskSqlLiterals("SELECT $doc$cut off")).toBe("SELECT '?'");
    expect(maskSqlLiterals("SELECT {p:String}, $1")).toBe("SELECT {p:String}, $1");
    expect(maskSqlLiterals("SELECT $$my-p@ss!$$")).toBe("SELECT '?'");
    expect(maskSqlLiterals("SELECT $1a$my-p@ss!$1a$")).toBe("SELECT '?'");
    expect(maskSqlLiterals("SELECT $$don't$$, 'hunter2'")).toBe("SELECT '?', '?'");
    const longTag = `$${"a".repeat(140)}$`;
    expect(maskSqlLiterals(`SELECT ${longTag}my-p@ss!${longTag}`)).toBe("SELECT '?'");
  });

  it("tracks nested block comments like ClickHouse", () => {
    expect(maskSqlLiterals("/* outer /* inner */ ' */ CREATE USER bob IDENTIFIED BY 'hunter2'")).toBe(
      "/* outer /* inner */ ' */ CREATE USER bob IDENTIFIED BY '?'",
    );
  });

  it("leaves a statement without literals as it is", () => {
    expect(maskSqlLiterals("SELECT a, 42 FROM db.t WHERE x > 1.5")).toBe("SELECT a, 42 FROM db.t WHERE x > 1.5");
    expect(maskSqlLiterals("")).toBe("");
  });
});

describe("redactAuditDetails", () => {
  it("masks string literals in statement text, under any key that holds one", () => {
    expect(
      redactAuditDetails({
        query: "CREATE USER bob IDENTIFIED BY 'hunter2'",
        sql: "SELECT * FROM s3('u', 'key', 'secret')",
        statement: "SELECT 'a'",
        queryPreview: "SELECT 'b'",
        command: "KILL QUERY WHERE query_id = 'q'",
        nested: { lastSql: "SELECT 'c'", statements: ["SELECT 'd'", "SELECT 2"] },
        queryId: "chouse:p:u1:abc",
        note: "it's fine",
      }),
    ).toEqual({
      query: "CREATE USER bob IDENTIFIED BY '?'",
      sql: "SELECT * FROM s3('?', '?', '?')",
      statement: "SELECT '?'",
      queryPreview: "SELECT '?'",
      command: "KILL QUERY WHERE query_id = '?'",
      nested: { lastSql: "SELECT '?'", statements: ["SELECT '?'", "SELECT 2"] },
      queryId: "chouse:p:u1:abc",
      note: "it's fine",
    });
  });

  it("redacts a secret-naming key unless its last word clearly describes the secret", () => {
    expect(
      redactAuditDetails({
        password_format: "sha256:abcdef",
        secretAt: "s3://bucket/secret",
        passwordFormat: "x",
        tokenValue: "v",
        token_data: "v",
        secretSet: "kept: a flag word",
        tokenExpiresAt: "2026-01-01",
        token_last_used_at: "2026-01-02",
        password_changed_at: "2026-01-03",
        sessionId: "s-1",
        tokenScopes: ["a"],
        id: "plain",
      }),
    ).toEqual({
      password_format: "[REDACTED]",
      secretAt: "[REDACTED]",
      passwordFormat: "[REDACTED]",
      tokenValue: "[REDACTED]",
      token_data: "[REDACTED]",
      secretSet: "kept: a flag word",
      tokenExpiresAt: "2026-01-01",
      token_last_used_at: "2026-01-02",
      password_changed_at: "2026-01-03",
      sessionId: "s-1",
      tokenScopes: ["a"],
      id: "plain",
    });
  });

  it("leaves email and IP addresses out unless asked for them", () => {
    const details = {
      email: "bob@example.com",
      targetEmail: "eve@example.com",
      emails: ["a@example.com"],
      emailSnapshot: "snap@example.com",
      ip: "10.0.0.9",
      ipAddress: "10.0.0.8",
      ipAddresses: ["10.0.0.6"],
      clientIp: "10.0.0.7",
      emailVerified: true,
      username: "bob",
      oldEmail: null,
    };
    expect(redactAuditDetails(details)).toEqual({
      email: "[REDACTED]",
      targetEmail: "[REDACTED]",
      emails: "[REDACTED]",
      emailSnapshot: "[REDACTED]",
      ip: "[REDACTED]",
      ipAddress: "[REDACTED]",
      ipAddresses: "[REDACTED]",
      clientIp: "[REDACTED]",
      emailVerified: true,
      username: "bob",
      oldEmail: null,
    });
    expect(redactAuditDetails(details, { pii: true })).toEqual(details);
  });

  it("replaces values under keys that name a secret, at any depth, and keeps ids and labels", () => {
    expect(
      redactAuditDetails({
        password: "p",
        newPassword: "p2",
        Authorization: "Bearer x",
        refresh_token: "r",
        tokenId: "pat-1",
        tokenName: "ci",
        passwordChanged: true,
        inner: [{ secret: "s", host: "ch" }],
      }),
    ).toEqual({
      password: "[REDACTED]",
      newPassword: "[REDACTED]",
      Authorization: "[REDACTED]",
      refresh_token: "[REDACTED]",
      tokenId: "pat-1",
      tokenName: "ci",
      passwordChanged: true,
      inner: [{ secret: "[REDACTED]", host: "ch" }],
    });
  });

  it("redacts a whole object stored under a secret's key", () => {
    expect(redactAuditDetails({ credentials: { user: "u", pass: "p" } })).toEqual({ credentials: "[REDACTED]" });
  });

  it("returns null for no details and does not change its input", () => {
    const details = { password: "p" };
    expect(redactAuditDetails(undefined)).toBeNull();
    redactAuditDetails(details);
    expect(details.password).toBe("p");
  });

  it("stops at a fixed depth", () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 10; i += 1) deep = { deep };
    expect(JSON.stringify(redactAuditDetails(deep))).toContain("[TRUNCATED]");
  });
});

describe("auditLine", () => {
  it("has the same keys for a full row and an empty one", () => {
    const full = auditLine(event);
    const empty = auditLine({ id: "a", createdAt: new Date(0), action: "auth.login", status: "failed" });
    expect(Object.keys(empty)).toEqual(Object.keys(full));
    expect(empty).toMatchObject({ audit: true, actorId: null, connectionId: null, requestId: null, ip: null, details: null, outcome: "failed" });
  });

  it("carries the row's fields", () => {
    expect(auditLine(event)).toMatchObject({
      audit: true,
      auditId: "audit-1",
      timestamp: "2026-12-27T10:00:00.000Z",
      actorId: "user-1",
      actorUsername: "ada",
      actorEmail: null,
      action: "connection.update",
      resourceType: "connection",
      resourceId: "conn-1",
      outcome: "success",
      connectionId: "conn-1",
      requestId: "req-1",
      ip: null,
    });
  });

  it("carries the actor's email and IP address only when asked for them", () => {
    expect(auditLine(event, { pii: true })).toMatchObject({ actorId: "user-1", actorUsername: "ada", actorEmail: "ada@example.com", ip: "10.0.0.7" });
    expect(Object.keys(auditLine(event, { pii: true }))).toEqual(Object.keys(auditLine(event)));
  });

  it("prefers the connection id in details over the resource", () => {
    expect(auditLine({ ...event, resourceType: "query", resourceId: "q", details: { connectionId: "conn-9" } }).connectionId).toBe("conn-9");
    expect(auditLine({ ...event, resourceType: "query", resourceId: "q", details: {} }).connectionId).toBeNull();
  });
});

describe("emitAuditEvent", () => {
  const previous = process.env.AUDIT_LOG_STDOUT;
  const previousPii = process.env.AUDIT_LOG_STDOUT_PII;

  beforeEach(() => {
    delete process.env.AUDIT_LOG_STDOUT;
    delete process.env.AUDIT_LOG_STDOUT_PII;
  });

  afterEach(() => {
    setAuditLoggerForTests(null);
    if (previous === undefined) delete process.env.AUDIT_LOG_STDOUT;
    else process.env.AUDIT_LOG_STDOUT = previous;
    if (previousPii === undefined) delete process.env.AUDIT_LOG_STDOUT_PII;
    else process.env.AUDIT_LOG_STDOUT_PII = previousPii;
  });

  it("writes a statement without its literals, and no email or IP address, unless AUDIT_LOG_STDOUT_PII is on", () => {
    const { lines, log } = capture();
    setAuditLoggerForTests(log);
    process.env.AUDIT_LOG_STDOUT = "true";
    const ddl: AuditEvent = { ...event, action: "query.execute", details: { query: "CREATE USER bob IDENTIFIED BY 'hunter2'", connectionId: "conn-1" } };
    emitAuditEvent(ddl);
    expect(lines[0]).toContain("CREATE USER bob IDENTIFIED BY '?'");
    for (const leak of ["hunter2", "ada@example.com", "10.0.0.7"]) expect(lines[0]).not.toContain(leak);
    expect(JSON.parse(lines[0])).toMatchObject({ actorId: "user-1", actorUsername: "ada", actorEmail: null, ip: null });
    process.env.AUDIT_LOG_STDOUT_PII = "true";
    emitAuditEvent(ddl);
    expect(JSON.parse(lines[1])).toMatchObject({ actorEmail: "ada@example.com", ip: "10.0.0.7" });
    expect(lines[1]).not.toContain("hunter2");
  });

  it("writes nothing with the flag off", () => {
    const { lines, log } = capture();
    setAuditLoggerForTests(log);
    emitAuditEvent(event);
    process.env.AUDIT_LOG_STDOUT = "false";
    emitAuditEvent(event);
    expect(lines).toEqual([]);
  });

  it("writes exactly one JSON line per event at info, with the marker and no secret", () => {
    const { lines, log } = capture();
    setAuditLoggerForTests(log);
    process.env.AUDIT_LOG_STDOUT = "true";
    emitAuditEvent(event);
    expect(lines).toHaveLength(1);
    expect(lines[0].endsWith("\n")).toBe(true);
    expect(lines[0].trimEnd().includes("\n")).toBe(false);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.audit).toBe(true);
    expect(parsed.level).toBe(30);
    expect(parsed.action).toBe("connection.update");
    expect(lines[0]).not.toContain("hunter2");
    expect(lines[0]).not.toContain("sk-123");
    expect(lines[0]).toContain("pat-9");
  });

  it("does not throw when the logger does", () => {
    setAuditLoggerForTests({
      info: () => {
        throw new Error("stream closed");
      },
    });
    process.env.AUDIT_LOG_STDOUT = "true";
    expect(() => emitAuditEvent(event)).not.toThrow();
  });
});
