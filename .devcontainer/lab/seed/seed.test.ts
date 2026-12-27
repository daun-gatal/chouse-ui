import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { ChouseApi, LAB_SERVERS, LabError, chooseAi, readConfig } from "./lib";
import type { FetchLike } from "./lib";
import { runSeed } from "./seed";
import { SCENARIO_STEPS, STUCK_MUTATIONS, alertSinkPassword, alertSinkUrl } from "./scenarios";
import { ALERT_CHANNEL, SAVED_QUERIES, SHOWCASE_STEPS, TEAM, shopDashboard } from "./showcase";
import { checkConnections, checkQueryThroughApi, checkScenarios, checkServerVersions, checkSlowQuery, runSmoke } from "./smoke";

const ENV = {
  LAB_ADMIN_PASSWORD: "Lab-0123abcd-Ch1!",
  CLICKHOUSE_PASSWORD: "chpw",
  LAB_CHOUSE_URL: "http://chouse:5521",
};

/** The version each fake server reports, by compose host. */
const SERVER_VERSIONS: Record<string, string> = {
  "clickhouse-26-5": "26.5.7.64",
  "clickhouse-26-3": "26.3.63.123",
  "clickhouse-25-8": "25.8.33.6",
  "clickhouse-23-8": "23.8.16.40",
};

interface Call {
  method: string;
  path: string;
  body?: unknown;
}

/** An in-memory stand-in for the CHouse API and ClickHouse's HTTP interface. */
class FakeLab {
  /** Rows per ClickHouse host, so each server is loaded on its own. */
  rowsByHost = new Map<string, Map<string, number>>();
  versions = new Map<string, string>(Object.entries(SERVER_VERSIONS));
  connections: Array<Record<string, unknown>> = [];
  providers: Array<Record<string, unknown>> = [];
  models: Array<Record<string, unknown>> = [];
  configs: Array<Record<string, unknown>> = [];
  bootstrapPending = true;
  requiresPasswordChange = false;
  loginStatus = 200;
  failBaseModel = false;
  slowQueries = 1;
  aiEnabled = false;
  networkFailures = 0;
  calls: Call[] = [];
  sql: string[] = [];
  /** Hosts that have received a sample-data insert, in order. */
  insertHosts: string[] = [];
  /** Tables, users and queued mutations created on each ClickHouse host, as "host/name". */
  created = new Set<string>();
  mutations: string[] = [];
  /** Parts in the fullest partition of shop.page_events, as the smoke check reads it. */
  pageEventParts = 95;
  clickhouseDown = false;
  /** Showcase collections, keyed by API path. */
  store = new Map<string, Array<Record<string, unknown>>>();
  rolePolicies = new Map<string, string[]>([["role-analyst", ["policy-system"]]]);
  curated = new Map<string, Record<string, unknown>>();
  tableMetrics = new Map<string, string[]>();
  showcaseDown = false;
  catalogPending = false;

  /** Row counts on the default server (the one the API and checks read). */
  get rows(): Map<string, number> {
    return this.rowsFor(LAB_SERVERS[0].host);
  }

  rowsFor(host: string): Map<string, number> {
    let rows = this.rowsByHost.get(host);
    if (!rows) {
      rows = new Map<string, number>([["shop.customers", 0], ["finance.payouts", 0], ["shop.orders_raw", 0]]);
      this.rowsByHost.set(host, rows);
    }
    return rows;
  }

  list(path: string): Array<Record<string, unknown>> {
    const items = this.store.get(path) ?? [];
    this.store.set(path, items);
    return items;
  }

  readonly fetch: FetchLike = async (input, init) => {
    if (this.networkFailures > 0) {
      this.networkFailures--;
      throw new TypeError("fetch failed");
    }
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    if (url.port === "8123") return this.clickhouse(body ?? "", url.hostname);
    const parsed: unknown = body ? JSON.parse(body) : undefined;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    this.calls.push({ method, path: `${url.pathname}${url.search}`, body: parsed });
    return this.api(method, url.pathname, parsed, headers["X-Connection-Id"]);
  };

  private clickhouse(sql: string, host: string): Response {
    this.sql.push(sql);
    if (this.clickhouseDown && /page_events|returns|lab_readonly|alert_sink/.test(sql)) return new Response("Code: 241. Memory limit exceeded", { status: 500 });
    const rows = this.rowsFor(host);
    const object = /^CREATE (?:TABLE|USER) IF NOT EXISTS (\S+)/.exec(sql);
    if (object) this.created.add(`${host}/${object[1]}`);
    const exists = /^SELECT count\(\) FROM system\.(?:tables WHERE database = '(\w+)' AND name = '(\w+)'|users WHERE name = '(\w+)')$/.exec(sql);
    if (exists) return new Response(`${this.created.has(`${host}/${exists[3] ?? `${exists[1]}.${exists[2]}`}`) ? 1 : 0}\n`);
    if (/^ALTER TABLE shop\.returns (UPDATE|DELETE)/.test(sql)) this.mutations.push(sql);
    if (sql.startsWith("SELECT count(), uniqExact(latest_failed_part)")) return new Response(`${this.mutations.length}\t1\n`);
    if (sql.startsWith("SELECT count() FROM system.mutations")) return new Response(`${this.mutations.length}\n`);
    if (sql.startsWith("SELECT max(parts)")) return new Response(`${this.pageEventParts}\n`);
    const count = /^SELECT count\(\) FROM (\S+)$/.exec(sql);
    if (count) return new Response(`${rows.get(count[1]) ?? 0}\n`);
    if (sql.includes("system.query_log")) return new Response(`${this.slowQueries}\n`);
    const insert = /^INSERT INTO (\S+) .* FROM numbers\((\d+)\)$/.exec(sql);
    if (insert) {
      rows.set(insert[1], Number(insert[2]));
      this.insertHosts.push(host);
    }
    return new Response("");
  }

  private api(method: string, path: string, body: unknown, connectionId?: string): Response {
    const json = (data: unknown, status = 200): Response => new Response(JSON.stringify({ success: status < 400, data }), { status });
    const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? { ...value } : {});
    if (path === "/api/rbac/auth/login") {
      if (this.loginStatus !== 200) return new Response(JSON.stringify({ error: "Too many requests" }), { status: this.loginStatus });
      return json({ user: {}, tokens: { accessToken: "jwt" } });
    }
    if (path === "/api/rbac/connections" && method === "GET") return json({ connections: this.connections, total: this.connections.length });
    if (path === "/api/rbac/connections" && method === "POST") {
      const created = { ...record(body), id: `conn-${this.connections.length + 1}`, isDefault: false };
      this.connections.push(created);
      return json(created, 201);
    }
    if (path.startsWith("/api/rbac/connections/") && method === "PATCH") {
      const connection = this.connections.find((c) => c.id === path.split("/").pop());
      if (connection) Object.assign(connection, record(body));
      return json(connection);
    }
    if (path === "/api/rbac/user-preferences/preferences/onboarding" && method === "GET") {
      return new Response(JSON.stringify({ progress: {}, bootstrapOnboardingPending: this.bootstrapPending, requiresPasswordChange: this.requiresPasswordChange }));
    }
    if (path === "/api/rbac/user-preferences/preferences/onboarding" && method === "PATCH") {
      this.bootstrapPending = false;
      return new Response(JSON.stringify({ progress: {}, bootstrapOnboardingPending: false, requiresPasswordChange: false }));
    }
    if (path === "/api/rbac/ai-providers" && method === "GET") return json(this.providers);
    if (path === "/api/rbac/ai-providers" && method === "POST") {
      const created = { ...record(body), id: `prov-${this.providers.length + 1}` };
      this.providers.push(created);
      return json(created, 201);
    }
    if (path.startsWith("/api/rbac/ai-providers/") && method === "DELETE") {
      this.providers = this.providers.filter((p) => p.id !== path.split("/").pop());
      return json({ deleted: true });
    }
    if (path === "/api/rbac/ai-base-models") {
      if (this.failBaseModel) return new Response(JSON.stringify({ success: false, error: { code: "INVALID_PARAMS", message: "bad model" } }), { status: 400 });
      const created = { ...record(body), id: `model-${this.models.length + 1}` };
      this.models.push(created);
      return json(created, 201);
    }
    if (path === "/api/rbac/ai-models") {
      const created = { ...record(body), id: `cfg-${this.configs.length + 1}` };
      this.configs.push(created);
      this.aiEnabled = true;
      return json(created, 201);
    }
    if (path === "/api/query/execute" && String(record(body).query).includes("version()")) {
      const host = String(this.connections.find((c) => c.id === connectionId)?.host ?? "");
      const version = this.versions.get(host) ?? "";
      return json({ meta: [], data: [{ version }], rows: 1 });
    }
    if (path === "/api/query/execute" && String(record(body).query).includes("finance.")) {
      return new Response(JSON.stringify({ success: false, error: { code: "FORBIDDEN", message: "Access denied" } }), { status: 403 });
    }
    if (path === "/api/query/execute") {
      return json({ meta: [], data: [{ orders: String(this.rows.get("shop.orders_raw") ?? 0) }], rows: 1 });
    }
    if (path === "/api/config") return json({ features: { aiOptimizer: this.aiEnabled, mcpEnabled: false } });
    if (this.showcaseDown) return new Response(JSON.stringify({ success: false, error: { message: "boom" } }), { status: 500 });
    if (path === "/api/rbac/roles") return json({ roles: [{ id: "role-analyst", name: "analyst" }, { id: "role-dev", name: "developer" }, { id: "role-viewer", name: "viewer" }] });
    if (path === "/api/rbac/users") {
      if (method === "GET") return json({ users: this.list(path) });
      this.list(path).push(record(body));
      return json(record(body), 201);
    }
    const rolePolicy = /^\/api\/rbac\/data-access-policies\/role\/(.+)$/.exec(path);
    if (rolePolicy) {
      if (method === "POST") this.rolePolicies.set(rolePolicy[1], (record(body).policyIds as string[]) ?? []);
      return json((this.rolePolicies.get(rolePolicy[1]) ?? []).map((id) => ({ id })));
    }
    const context = /^\/api\/context\/tables\/(\w+)\/(\w+)(\/metrics)?$/.exec(path);
    if (context) {
      const key = `${context[1]}.${context[2]}`;
      if (method === "GET" && this.catalogPending && !this.curated.has(key)) return new Response(JSON.stringify({ success: false, error: { message: "Table not found" } }), { status: 404 });
      if (method === "GET") return json({ curated: this.curated.get(key) ?? null, metrics: (this.tableMetrics.get(key) ?? []).map((name) => ({ name })) });
      if (context[3]) this.tableMetrics.set(key, [...(this.tableMetrics.get(key) ?? []), String(record(body).name)]);
      else this.curated.set(key, record(body));
      return json({});
    }
    const instantiate = /^\/api\/dashboards\/templates\/(.+)\/instantiate$/.exec(path);
    if (instantiate) {
      const titles: Record<string, string> = {
        "clickhouse-overview": "ClickHouse overview",
        "query-latency": "Query latency",
        "disk-and-tables": "Disk and tables",
        "merges-and-parts": "Merges and parts",
        replication: "Replication",
      };
      this.list("/api/dashboards").push({ title: titles[instantiate[1]], ...record(body) });
      return json({}, 201);
    }
    if (/^\/api\/scheduled-queries\/.+\/run$/.test(path)) return json({});
    const collections = ["/api/rbac/data-access-policies", "/api/saved-queries", "/api/dashboards", "/api/alerting/channels", "/api/alerting/rules", "/api/scheduled-queries", "/api/data-health"];
    if (collections.includes(path)) {
      if (method === "GET") {
        if (path === "/api/scheduled-queries") return json({ jobs: this.list(path) });
        if (path === "/api/data-health") return json({ promises: this.list(path) });
        return json(this.list(path));
      }
      const created = { ...record(body), id: `${path.split("/").pop()}-${this.list(path).length + 1}` };
      this.list(path).push(created);
      return json(created, 201);
    }
    return new Response(JSON.stringify({ success: false, error: { message: `no route ${method} ${path}` } }), { status: 404 });
  }

  count(method: string, path: string): number {
    return this.calls.filter((c) => c.method === method && c.path === path).length;
  }
}

describe("readConfig", () => {
  it("names every missing secret", () => {
    expect(() => readConfig({})).toThrow(/LAB_ADMIN_PASSWORD, CLICKHOUSE_PASSWORD/);
  });

  it("defaults to the compose service name and trims trailing slashes", () => {
    const cfg = readConfig({ LAB_ADMIN_PASSWORD: "p", CLICKHOUSE_PASSWORD: "c", LAB_CHOUSE_URL: "http://x:1/" });
    expect(cfg.chouseUrl).toBe("http://x:1");
    expect(cfg.clickhouseUser).toBe("admin");
  });

  it("names four lab servers, one per version, with the 26.5 server as the default", () => {
    expect(LAB_SERVERS.map((s) => [s.version, s.host, s.connectionName])).toEqual([
      ["26.5", "clickhouse-26-5", "Lab ClickHouse 26.5"],
      ["26.3", "clickhouse-26-3", "Lab ClickHouse 26.3"],
      ["25.8", "clickhouse-25-8", "Lab ClickHouse 25.8"],
      ["23.8", "clickhouse-23-8", "Lab ClickHouse 23.8"],
    ]);
  });
});

describe("chooseAi", () => {
  it("is off without a key, including a blank one", () => {
    expect(chooseAi({})).toBeNull();
    expect(chooseAi({ OPENAI_API_KEY: "  " })).toBeNull();
  });

  it("prefers Anthropic when both keys are set and honours LAB_AI_MODEL", () => {
    expect(chooseAi({ OPENAI_API_KEY: "o", ANTHROPIC_API_KEY: "a" })?.providerType).toBe("anthropic");
    expect(chooseAi({ OPENAI_API_KEY: "o" })).toMatchObject({ providerType: "openai", modelId: "gpt-5-mini", apiKey: "o" });
    expect(chooseAi({ OPENAI_API_KEY: "o", LAB_AI_MODEL: "gpt-5" })?.modelId).toBe("gpt-5");
  });
});

describe("runSeed", () => {
  it("loads data, registers the default connection and completes setup on a fresh lab", async () => {
    const lab = new FakeLab();
    const report = await runSeed(ENV, lab.fetch, 0);

    expect(report).toMatchObject({ ok: true, ai: "off" });
    expect(lab.rows.get("shop.orders_raw")).toBeGreaterThan(0);
    expect([...new Set(lab.insertHosts)].sort()).toEqual(["clickhouse-23-8", "clickhouse-25-8", "clickhouse-26-3", "clickhouse-26-5"]);
    expect(lab.connections).toHaveLength(4);
    expect(lab.connections).toEqual([
      expect.objectContaining({ name: "Lab ClickHouse 26.5", host: "clickhouse-26-5", port: 8123, username: "admin", password: "chpw", isDefault: true }),
      expect.objectContaining({ name: "Lab ClickHouse 26.3", host: "clickhouse-26-3", isDefault: false }),
      expect.objectContaining({ name: "Lab ClickHouse 25.8", host: "clickhouse-25-8", isDefault: false }),
      expect.objectContaining({ name: "Lab ClickHouse 23.8", host: "clickhouse-23-8", isDefault: false }),
    ]);
    expect(lab.bootstrapPending).toBe(false);
    expect(lab.calls[0]?.path).toBe("/api/rbac/auth/login");
  });

  it("changes nothing when run a second time", async () => {
    const lab = new FakeLab();
    await runSeed(ENV, lab.fetch, 0);
    const inserts = lab.sql.filter((s) => s.startsWith("INSERT")).length;
    lab.calls = [];

    const again = await runSeed(ENV, lab.fetch, 0);

    expect(again.ok).toBe(true);
    const details = again.steps.map((s) => s.detail);
    expect(details.filter((d) => d === "sample data already present")).toHaveLength(4);
    expect(details.filter((d) => /already registered$/.test(d))).toHaveLength(4);
    expect(details).toContain("setup already complete");
    expect(lab.sql.filter((s) => s.startsWith("INSERT")).length).toBe(inserts);
    expect(lab.connections).toHaveLength(4);
    expect(lab.calls.filter((c) => c.method !== "GET" && c.path !== "/api/rbac/auth/login")).toEqual([]);
  });

  it("stops after one rate-limited login instead of retrying", async () => {
    const lab = new FakeLab();
    lab.loginStatus = 429;
    const report = await runSeed(ENV, lab.fetch, 0);

    expect(report.ok).toBe(false);
    expect(report.steps.find((s) => s.step === "admin login")?.detail).toMatch(/429.*rate limited/);
    expect(lab.count("POST", "/api/rbac/auth/login")).toBe(1);
    expect(lab.calls).toHaveLength(1);
  });

  it("explains how to recover when the admin still has the default password", async () => {
    const lab = new FakeLab();
    lab.requiresPasswordChange = true;
    const report = await runSeed(ENV, lab.fetch, 0);

    expect(report.ok).toBe(false);
    expect(report.steps.find((s) => s.step === "setup")?.detail).toMatch(/down -v/);
  });

  it("retries while a service is still starting", async () => {
    const lab = new FakeLab();
    lab.networkFailures = 2;
    expect((await runSeed(ENV, lab.fetch, 0)).ok).toBe(true);
  });

  it("reports a missing secret without calling anything", async () => {
    const lab = new FakeLab();
    const report = await runSeed({}, lab.fetch, 0);
    expect(report).toMatchObject({ ok: false, steps: [{ step: "config", ok: false }] });
    expect(lab.calls).toHaveLength(0);
  });

  it("configures the visitor's AI provider once, as the default model", async () => {
    const lab = new FakeLab();
    const env = { ...ENV, ANTHROPIC_API_KEY: "sk-ant" };
    const report = await runSeed(env, lab.fetch, 0);

    expect(report).toMatchObject({ ok: true, ai: "on" });
    expect(lab.providers).toEqual([expect.objectContaining({ name: "Lab Anthropic", providerType: "anthropic", apiKey: "sk-ant" })]);
    expect(lab.models).toEqual([expect.objectContaining({ providerId: "prov-1", modelId: "claude-haiku-5-5", params: { contextWindow: 200_000 } })]);
    expect(lab.configs).toEqual([expect.objectContaining({ modelId: "model-1", isActive: true, isDefault: true })]);

    const again = await runSeed(env, lab.fetch, 0);
    expect(again.ai).toBe("on");
    expect(lab.providers).toHaveLength(1);
    expect(lab.configs).toHaveLength(1);
  });

  it("rolls the provider back when the model can't be added, without failing the lab", async () => {
    const lab = new FakeLab();
    lab.failBaseModel = true;
    const report = await runSeed({ ...ENV, OPENAI_API_KEY: "sk" }, lab.fetch, 0);

    expect(report).toMatchObject({ ok: true, ai: "failed" });
    expect(report.steps.find((s) => s.step === "ai")?.detail).toMatch(/bad model/);
    expect(lab.providers).toEqual([]);
  });
});

describe("scenarios", () => {
  it("prepares every scenario on a fresh lab, on the servers they belong to", async () => {
    const lab = new FakeLab();
    const report = await runSeed(ENV, lab.fetch, 0);

    expect(report.steps.filter((s) => SCENARIO_STEPS.some((name) => name === s.step)).map((s) => s.ok)).toEqual([true, true, true, true]);
    const sampleTable = /\/(shop\.(orders_raw|customers)|analytics\.orders_daily|finance\.payouts)$/;
    expect([...lab.created].filter((name) => !sampleTable.test(name)).sort()).toEqual([
      "clickhouse-26-3/lab_readonly",
      "clickhouse-26-5/lab.alert_sink",
      "clickhouse-26-5/lab_alert_sink",
      "clickhouse-26-5/page_tracker",
      "clickhouse-26-5/shop.page_events",
      "clickhouse-26-5/shop.returns",
    ]);
    expect(lab.mutations).toEqual([...STUCK_MUTATIONS]);
    expect(lab.rows.get("shop.returns")).toBe(3000);
    expect(lab.sql.filter((s) => s.startsWith("GRANT")).sort()).toEqual([
      "GRANT INSERT ON lab.alert_sink TO lab_alert_sink",
      "GRANT INSERT ON shop.page_events TO page_tracker",
      "GRANT SELECT ON analytics.* TO lab_readonly",
      "GRANT SELECT ON shop.* TO lab_readonly",
      "GRANT SELECT ON system.* TO lab_readonly",
      "GRANT SHOW ON *.* TO lab_readonly",
    ]);
  });

  it("reports every scenario as already present the second time and queues no mutation again", async () => {
    const lab = new FakeLab();
    await runSeed(ENV, lab.fetch, 0);

    const again = await runSeed(ENV, lab.fetch, 0);

    const scenarios = again.steps.filter((s) => SCENARIO_STEPS.some((name) => name === s.step));
    expect(scenarios.map((s) => s.ok && s.detail.includes("already"))).toEqual([true, true, true, true]);
    expect(lab.mutations).toHaveLength(STUCK_MUTATIONS.length);
  });

  it("does not queue the mutations again after the visitor resolved them", async () => {
    const lab = new FakeLab();
    await runSeed(ENV, lab.fetch, 0);
    // Killing the first mutation lets the other two finish; their rows stay in system.mutations.
    lab.mutations = lab.mutations.slice(1);

    await runSeed(ENV, lab.fetch, 0);

    expect(lab.mutations).toHaveLength(STUCK_MUTATIONS.length - 1);
  });

  it("warns but keeps the lab usable when a scenario can't be prepared", async () => {
    const lab = new FakeLab();
    lab.clickhouseDown = true;
    const report = await runSeed(ENV, lab.fetch, 0);

    expect(report.ok).toBe(true);
    expect(report.steps.filter((s) => !s.ok).map((s) => s.step)).toEqual([...SCENARIO_STEPS]);
  });

  it("gives the alert sink its own password, never the lab's ClickHouse password", async () => {
    const cfg = readConfig(ENV);
    const password = await alertSinkPassword(cfg);
    const url = new URL(await alertSinkUrl(cfg));

    expect(password).toMatch(/^[0-9a-f]{32}$/);
    expect(password).not.toContain(cfg.clickhousePassword);
    expect(await alertSinkPassword({ ...cfg, clickhousePassword: "another" })).not.toBe(password);
    expect(url.host).toBe("clickhouse-26-5:8123");
    expect(Object.fromEntries(url.searchParams)).toEqual({ user: "lab_alert_sink", password, query: "INSERT INTO lab.alert_sink (payload) FORMAT JSONAsString" });

    const lab = new FakeLab();
    await runSeed(ENV, lab.fetch, 0);
    expect(lab.sql).toContain(`CREATE USER IF NOT EXISTS lab_alert_sink IDENTIFIED WITH sha256_password BY '${password}'`);
  });

  it("derives it from a password that is never a default: up.sh writes 128 random bits and nothing starts without them", () => {
    // The digest in the webhook URL has no salt, which is safe only while this holds.
    const upSh = readFileSync(join(__dirname, "..", "up.sh"), "utf8");
    const compose = readFileSync(join(__dirname, "..", "compose.yml"), "utf8");
    expect(upSh).toContain('echo "CLICKHOUSE_PASSWORD=$(rand_hex 16)"');
    expect(upSh).toContain('head -c "$1" /dev/urandom');
    const declared = compose.split("\n").filter((line) => /^\s*CLICKHOUSE_PASSWORD:/.test(line));
    expect(declared.length).toBeGreaterThan(0);
    for (const line of declared) expect(line).toContain("${CLICKHOUSE_PASSWORD:?run up.sh to generate the lab secrets}");
    expect(() => readConfig({ LAB_ADMIN_PASSWORD: "p", CLICKHOUSE_PASSWORD: "" })).toThrow(/CLICKHOUSE_PASSWORD/);
  });
});

describe("smoke checks", () => {
  async function seeded(): Promise<{ lab: FakeLab; api: ChouseApi }> {
    const lab = new FakeLab();
    await runSeed(ENV, lab.fetch, 0);
    const api = new ChouseApi("http://chouse:5521", lab.fetch, 0);
    await api.login("admin", "x");
    return { lab, api };
  }

  it("passes on a seeded lab", async () => {
    const { lab } = await seeded();
    const report = await runSmoke(ENV, lab.fetch);
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("fails when a connection was registered twice", async () => {
    const { lab, api } = await seeded();
    lab.connections.push({ ...lab.connections[0], id: "conn-5" });
    await expect(checkConnections(api)).rejects.toThrow(/expected 1 .*Lab ClickHouse 26.5.* found 2/);
  });

  it("fails when a connection reaches a server on another version", async () => {
    const { lab, api } = await seeded();
    lab.versions.set("clickhouse-23-8", "26.5.7.64");
    const ids = await checkConnections(api);
    await expect(checkServerVersions(api, ids)).rejects.toThrow(/Lab ClickHouse 23.8" answered 26.5.7.64/);
  });

  it("reports the version each connection's server runs", async () => {
    const { api, lab } = await seeded();
    const ids = await checkConnections(api);
    expect(await checkServerVersions(api, ids)).toBe("26.5.7.64, 26.3.63.123, 25.8.33.6, 23.8.16.40");
    expect(lab.calls.filter((c) => c.path === "/api/query/execute").length).toBe(4);
  });

  it("fails when the API sees fewer rows than were loaded", async () => {
    const { lab, api } = await seeded();
    lab.rows.set("shop.orders_raw", 10);
    await expect(checkQueryThroughApi(api, "conn-1")).rejects.toThrow(/expected at least/);
  });

  it("fails when the analyst can read the finance table", async () => {
    const { lab } = await seeded();
    const leaky: FetchLike = async (input, init) => {
      if (input.endsWith("/api/query/execute")) return new Response(JSON.stringify({ success: true, data: { data: [{ orders: "1" }] } }));
      return lab.fetch(input, init);
    };
    const report = await runSmoke(ENV, leaky);
    expect(report.checks.find((c) => c.step === "analyst boundary")).toMatchObject({ ok: false, detail: expect.stringMatching(/maya could read/) });
  });

  it("fails when the mutations are not stuck on one part", async () => {
    const { lab } = await seeded();
    lab.mutations = [];
    await expect(checkScenarios(readConfig(ENV), lab.fetch, 0, 0)).rejects.toThrow(/expected 3 unfinished mutations/);
  });

  it("fails when the tiny-batch table is not being delayed, or is being rejected", async () => {
    const { lab } = await seeded();
    lab.pageEventParts = 12;
    await expect(checkScenarios(readConfig(ENV), lab.fetch, 0, 0)).rejects.toThrow(/stayed at 12 parts/);
    lab.pageEventParts = 400;
    await expect(checkScenarios(readConfig(ENV), lab.fetch, 0, 0)).rejects.toThrow(/inserts are being rejected/);
  });

  it("gives up waiting for the slow query after the deadline", async () => {
    const lab = new FakeLab();
    lab.slowQueries = 0;
    await expect(checkSlowQuery(readConfig(ENV), lab.fetch, 0, 0)).rejects.toThrow(/load service/);
  });

  it("fails when AI is on but no key was supplied", async () => {
    const { lab } = await seeded();
    lab.aiEnabled = true;
    const report = await runSmoke(ENV, lab.fetch);
    expect(report.checks.find((c) => c.step === "ai flag")).toMatchObject({ ok: false });
  });

  it("surfaces API errors with their status and code", async () => {
    const lab = new FakeLab();
    const api = new ChouseApi("http://chouse:5521", lab.fetch, 0);
    const error = await api.request("GET", "/api/nope").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LabError);
    expect(error).toMatchObject({ status: 404 });
  });
});

describe("showcase", () => {
  it("fills every area on a fresh lab", async () => {
    const lab = new FakeLab();
    const report = await runSeed(ENV, lab.fetch, 0);

    expect(report.steps.filter((s) => !s.ok)).toEqual([]);
    expect(report.steps.map((s) => s.step)).toEqual(expect.arrayContaining([...SHOWCASE_STEPS]));
    expect(lab.list("/api/rbac/users").map((u) => u.username)).toEqual(TEAM.map((m) => m.username));
    expect(lab.list("/api/rbac/users")[0]).toMatchObject({ password: ENV.LAB_ADMIN_PASSWORD, roleIds: ["role-analyst"] });
    expect(lab.list("/api/saved-queries")).toHaveLength(SAVED_QUERIES.length);
    expect(lab.list("/api/saved-queries")[0]).toMatchObject({ connectionId: "conn-1", isPublic: true });
    expect(lab.list("/api/dashboards").map((d) => d.title)).toEqual(["ClickHouse overview", "Query latency", "Disk and tables", "Merges and parts", "Replication", "Shop sales"]);
    expect(lab.list("/api/alerting/channels")).toEqual([expect.objectContaining({ name: ALERT_CHANNEL, type: "webhook", config: { url: await alertSinkUrl(readConfig(ENV)) } })]);
    expect(lab.list("/api/alerting/rules")).toEqual([expect.objectContaining({ sourceType: "fleet_threshold", enabled: true, channelIds: ["channels-1"] })]);
    expect(lab.list("/api/scheduled-queries")).toHaveLength(1);
    expect(lab.list("/api/data-health").map((p) => p.name)).toEqual(["Orders keep arriving", "Shop orders are in EUR"]);
    expect([...lab.curated.keys()]).toEqual(["shop.orders_raw", "shop.customers", "analytics.orders_daily"]);
    expect(lab.tableMetrics.get("shop.orders_raw")).toEqual(["revenue"]);
  });

  it("adds the analyst policy without dropping the role's existing policies", async () => {
    const lab = new FakeLab();
    await runSeed(ENV, lab.fetch, 0);
    expect(lab.rolePolicies.get("role-analyst")).toEqual(["policy-system", "data-access-policies-1"]);
  });

  it("creates nothing the second time and never overwrites table context the visitor edited", async () => {
    const lab = new FakeLab();
    await runSeed(ENV, lab.fetch, 0);
    lab.curated.set("shop.customers", { description: "edited by the visitor" });
    lab.calls = [];

    const again = await runSeed(ENV, lab.fetch, 0);

    expect(again.steps.filter((s) => !s.ok)).toEqual([]);
    expect(lab.calls.filter((c) => c.method !== "GET" && c.path !== "/api/rbac/auth/login")).toEqual([]);
    expect(lab.curated.get("shop.customers")).toEqual({ description: "edited by the visitor" });
  });

  it("writes table context before CHouse UI's catalog has seen the tables", async () => {
    const lab = new FakeLab();
    lab.catalogPending = true;
    const report = await runSeed(ENV, lab.fetch, 0);
    expect(report.steps.find((s) => s.step === "table context")).toMatchObject({ ok: true });
    expect(lab.curated.size).toBe(3);
  });

  it("warns but keeps the lab usable when the showcase API fails", async () => {
    const lab = new FakeLab();
    lab.showcaseDown = true;
    const report = await runSeed(ENV, lab.fetch, 0);

    expect(report.ok).toBe(true);
    expect(report.steps.filter((s) => !s.ok).map((s) => s.step)).toEqual([...SHOWCASE_STEPS]);
  });

  it("scopes the shop dashboard to the lab connection with a unique id per panel", () => {
    const dashboard = shopDashboard("conn-9");
    expect(dashboard.connectionScope).toEqual({ kind: "only", connectionIds: ["conn-9"] });
    const panels = Array.isArray(dashboard.panels) ? dashboard.panels : [];
    const ids = panels.map((p: unknown) => (typeof p === "object" && p !== null && "id" in p ? p.id : null));
    expect(new Set(ids).size).toBe(panels.length);
  });
});
