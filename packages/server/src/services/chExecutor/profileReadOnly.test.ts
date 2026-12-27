import { describe, expect, it } from "bun:test";
import { Readable } from "node:stream";

import { ClickHouseError, ResultSet, type DataFormat } from "@clickhouse/client";

import { AppError } from "../../types";
import { checkedForTests } from "./checked.test-util";
import { POOL_BASE_SETTINGS } from "./clientPool";
import { executorOverClient, type ClientLike } from "./executor";
import {
  bareSettings,
  forgetReadOnly,
  knownReadOnly,
  NOT_READ_ONLY_TTL_MS,
  probeSaysReadOnly,
  READ_ONLY_PROBE,
  READ_ONLY_TTL_MS,
  refusedSetting,
  rememberReadOnly,
  timeLimitMs,
} from "./profileReadOnly";
import { personActor, serviceActor } from "./types";

interface Sent {
  method: string;
  args: Record<string, unknown>;
}

function refusal(setting: string): Error {
  return Object.assign(new Error(`Cannot modify '${setting}' setting in readonly mode. `), { code: "164", type: "READONLY" });
}

const NOT_SETTINGS = new Set(["session_check", "session_timeout", "wait_end_of_query", "default_format", "readonly"]);

/**
 * A stand-in for a server whose profile holds `readonly`: at 1 it refuses a
 * request that carries any setting, as ClickHouse does, except `readonly=1`
 * itself; at 2 it refuses only a change of `readonly`.
 */
function serverWithProfile(readonly: 0 | 1 | 2, options: { hang?: (args: Record<string, unknown>) => boolean } = {}): { client: ClientLike; sent: Sent[] } {
  const sent: Sent[] = [];
  const handle = (method: string) => async (args: Record<string, unknown>) => {
    sent.push({ method, args });
    const settings = (args.clickhouse_settings ?? {}) as Record<string, unknown>;
    const carried = Object.entries(settings).filter(([, value]) => value !== undefined);
    if (readonly === 1) {
      const refused = carried.find(([name, value]) => !NOT_SETTINGS.has(name) || (name === "readonly" && String(value) !== "1"));
      if (refused) throw refusal(refused[0]);
    }
    if (readonly === 2 && settings.readonly !== undefined && String(settings.readonly) !== "2") throw refusal("readonly");
    if (options.hang?.(args)) {
      const signal = args.abort_signal as AbortSignal | undefined;
      await new Promise((_, reject) => {
        const stop = (): void => reject(new Error("The user aborted a request."));
        if (signal?.aborted) stop();
        else signal?.addEventListener("abort", stop);
      });
    }
    const rows = args.query === READ_ONLY_PROBE ? [{ readonly }] : [];
    return { query_id: String(args.query_id), response_headers: {}, json: async () => rows };
  };
  const client = { query: handle("query"), command: handle("command"), exec: handle("exec"), insert: handle("insert"), ping: async () => ({ success: true }) } as unknown as ClientLike;
  return { client, sent };
}

function carriedSettings(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries((args.clickhouse_settings ?? {}) as Record<string, unknown>).filter(([, value]) => value !== undefined));
}

describe("refusedSetting", () => {
  it("names the setting of a read-only refusal", () => {
    expect(refusedSetting(refusal("log_comment"))).toBe("log_comment");
    expect(refusedSetting(new Error("Code: 164. DB::Exception: Cannot modify 'max_threads' setting in readonly mode. (READONLY)"))).toBe("max_threads");
  });

  it("is null for a refused write and for any other error", () => {
    expect(refusedSetting(Object.assign(new Error("ro: Cannot execute query in readonly mode. "), { code: "164" }))).toBeNull();
    expect(refusedSetting(Object.assign(new Error("Cannot modify 'x' setting in readonly mode"), { code: "497" }))).toBeNull();
    expect(refusedSetting(null)).toBeNull();
  });
});

describe("the remembered answer", () => {
  it("is kept per client and role, and expires", () => {
    const client = {};
    expect(knownReadOnly(client, "")).toBeUndefined();
    rememberReadOnly(client, "", true, 1000);
    rememberReadOnly(client, "r", false, 1000);
    expect(knownReadOnly(client, "", 1000 + READ_ONLY_TTL_MS - 1)).toBe(true);
    expect(knownReadOnly(client, "", 1000 + READ_ONLY_TTL_MS)).toBeUndefined();
    expect(knownReadOnly(client, "r", 1000 + NOT_READ_ONLY_TTL_MS - 1)).toBe(false);
    expect(knownReadOnly(client, "r", 1000 + NOT_READ_ONLY_TTL_MS)).toBeUndefined();
    expect(knownReadOnly({}, "", 1000)).toBeUndefined();
    forgetReadOnly(client, "");
    expect(knownReadOnly(client, "", 1000)).toBeUndefined();
  });
});

describe("how long an answer is trusted", () => {
  it("is a minute either way, so a profile changed from readonly 1 to 0 gets its limits back quickly", () => {
    expect(READ_ONLY_TTL_MS).toBe(60_000);
    expect(NOT_READ_ONLY_TTL_MS).toBe(60_000);
  });
});

describe("probeSaysReadOnly", () => {
  it("is true only for readonly = 1", () => {
    expect(probeSaysReadOnly([{ readonly: 1 }])).toBe(true);
    expect(probeSaysReadOnly([{ readonly: "1" }])).toBe(true);
    expect(probeSaysReadOnly([{ readonly: 2 }])).toBe(false);
    expect(probeSaysReadOnly([{ readonly: 0 }])).toBe(false);
    expect(probeSaysReadOnly([])).toBe(false);
    expect(probeSaysReadOnly({ data: [] })).toBe(false);
  });
});

describe("bareSettings", () => {
  it("drops every setting, switches the pool's defaults off, and keeps the HTTP parameters", () => {
    const bare = bareSettings({ log_comment: "{}", max_execution_time: 30, max_threads: 2, output_format_json_quote_64bit_integers: 0, session_check: 1, session_timeout: "60", wait_end_of_query: 1 });
    for (const name of Object.keys(POOL_BASE_SETTINGS)) {
      expect(name in bare).toBe(true);
      expect(bare[name]).toBeUndefined();
    }
    expect(carriedSettings({ clickhouse_settings: bare })).toEqual({ session_check: 1, session_timeout: "60", wait_end_of_query: 1 });
  });

  it("keeps default_format, which the HTTP interface reads itself: the access check reads EXPLAIN AST through it", () => {
    expect(carriedSettings({ clickhouse_settings: bareSettings({ default_format: "JSONEachRow", max_result_rows: "0", result_overflow_mode: "throw", max_execution_time: 5 }) })).toEqual({ default_format: "JSONEachRow" });
  });

  it("keeps a read as readonly = 1, whatever level was asked", () => {
    expect(bareSettings({ readonly: "2" }).readonly).toBe("1");
    expect(bareSettings({ readonly: "1" }).readonly).toBe("1");
    expect(bareSettings({ readonly: "0" }).readonly).toBeUndefined();
    expect(bareSettings({}).readonly).toBeUndefined();
  });
});

describe("timeLimitMs", () => {
  it("reads max_execution_time in seconds", () => {
    expect(timeLimitMs({ max_execution_time: 30 })).toBe(30_000);
    expect(timeLimitMs({ max_execution_time: 0 })).toBeNull();
    expect(timeLimitMs({})).toBeNull();
  });

  it("clamps huge max_execution_time values to MAX_TIMEOUT_MS so setTimeout cannot overflow", () => {
    expect(timeLimitMs({ max_execution_time: 1e9 })).toBe(2_147_483_647);
    expect(timeLimitMs({ max_execution_time: Number.MAX_SAFE_INTEGER })).toBe(2_147_483_647);
  });
});

describe("executor on a login whose profile is readonly = 1", () => {
  it("falls back on the first refusal: confirms with a bare probe, then resends without settings and with the same query id", async () => {
    const { client, sent } = serverWithProfile(1);
    const executor = executorOverClient(() => client, personActor("u1"), { context: { source: "test" }, defaults: { max_threads: 2 } });
    const result = await executor.query({ query: "SELECT 1", format: "JSON", query_id: "run-1", clickhouse_settings: { max_execution_time: 30 } });
    expect(result.query_id).toBe("chouse:p:u1:run-1");
    expect(sent.map((s) => s.args.query)).toEqual(["SELECT 1", READ_ONLY_PROBE, "SELECT 1"]);
    // The first try is the usual request.
    expect(carriedSettings(sent[0].args)).toMatchObject({ max_execution_time: 30, max_threads: 2 });
    expect(String((sent[0].args.clickhouse_settings as Record<string, unknown>).log_comment)).toContain("u1");
    // The probe is CHouse's own and carries nothing.
    expect(String(sent[1].args.query_id).startsWith("chouse:s:health-check:i-")).toBe(true);
    expect(carriedSettings(sent[1].args)).toEqual({});
    // The resend keeps who it is for in the id, and carries nothing else.
    expect(sent[2].args.query_id).toBe("chouse:p:u1:run-1");
    expect(carriedSettings(sent[2].args)).toEqual({});
    expect(sent[2].args.http_headers).toEqual({ "X-ClickHouse-Quota": "u1" });
  });

  it("remembers the answer for the client: later requests of every kind go out bare, with no probe", async () => {
    const { client, sent } = serverWithProfile(1);
    const executor = executorOverClient(() => client, serviceActor("collector"), { internal: true });
    await executor.query({ query: "SELECT 1" });
    sent.length = 0;
    await executor.query({ query: "SELECT 2" });
    await executor.command({ query: "SYSTEM FLUSH LOGS" });
    await executor.exec({ query: "EXPLAIN AST SELECT 1" });
    await executor.insert({ table: "t", values: [], format: "JSONEachRow" });
    await executorOverClient(() => client, personActor("u2")).query({ query: "SELECT 3" });
    expect(sent.map((s) => s.method)).toEqual(["query", "command", "exec", "insert", "query"]);
    for (const { args } of sent) expect(carriedSettings(args)).toEqual({});
    expect(String(sent[0].args.query_id).startsWith("chouse:s:collector:i-")).toBe(true);
    expect(String(sent[4].args.query_id).startsWith("chouse:p:u2:")).toBe(true);
  });

  it("tries settings again once the answer is too old", async () => {
    const { client, sent } = serverWithProfile(1);
    const executor = executorOverClient(() => client, personActor("u1"));
    rememberReadOnly(client, "", true, Date.now() - READ_ONLY_TTL_MS - 1);
    await executor.query({ query: "SELECT 1" });
    expect(sent.map((s) => s.args.query)).toEqual(["SELECT 1", READ_ONLY_PROBE, "SELECT 1"]);
  });

  it("sends a checked read as readonly = 1, which the profile takes", async () => {
    const { client, sent } = serverWithProfile(1);
    const executor = executorOverClient(() => client, personActor("u1"));
    await executor.queryChecked(checkedForTests({ sql: "SELECT 1", accountId: "u1", isRead: true, mayWrite: true }));
    expect(carriedSettings(sent[0].args).readonly).toBe("2");
    expect(carriedSettings(sent[2].args)).toEqual({ readonly: "1" });
    expect(sent[2].args.query).toBe("SELECT 1");
  });

  it("keeps a session's parameters and the role of a ceiling request", async () => {
    const { client, sent } = serverWithProfile(1);
    const executor = executorOverClient(() => client, serviceActor("health-check"), { roleOverride: "chouse_system" });
    await executor.query({ query: "SELECT 1", clickhouse_settings: { session_check: 1, max_execution_time: 5 } });
    expect(sent[1].args.role).toBe("chouse_system");
    expect(sent[2].args.role).toBe("chouse_system");
    expect(carriedSettings(sent[2].args)).toEqual({ session_check: 1 });
    // The answer is kept for that role only.
    expect(knownReadOnly(client, "chouse_system")).toBe(true);
    expect(knownReadOnly(client, "")).toBeUndefined();
  });

  it("does not send a streamed insert twice, and still learns from its refusal", async () => {
    const { client, sent } = serverWithProfile(1);
    const executor = executorOverClient(() => client, personActor("u1"));
    await expect(executor.insert({ table: "t", values: [], format: "JSONEachRow" })).rejects.toThrow("readonly mode");
    expect(sent.filter((s) => s.method === "insert")).toHaveLength(1);
    expect(knownReadOnly(client, "")).toBe(true);
  });

  it("keeps the time limit itself: stops waiting, asks the server to stop the statement, and says why", async () => {
    const { client, sent } = serverWithProfile(1, { hang: (args) => args.query === "SELECT sleep(3)" });
    rememberReadOnly(client, "", true);
    const executor = executorOverClient(() => client, personActor("u1"));
    const failure = await executor.query({ query: "SELECT sleep(3)", query_id: "slow", clickhouse_settings: { max_execution_time: 0.05 } }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AppError);
    expect((failure as AppError).code).toBe("QUERY_TIMEOUT");
    expect((failure as AppError).statusCode).toBe(408);
    expect((failure as AppError).message).toContain("readonly = 1");
    await Promise.resolve();
    const kill = sent.find((s) => s.method === "command");
    expect(kill?.args.query).toBe("KILL QUERY WHERE query_id = {qid:String}");
    expect(kill?.args.query_params).toEqual({ qid: "chouse:p:u1:slow" });
    expect(String(kill?.args.query_id).startsWith("chouse:s:stop-query:i-")).toBe(true);
    expect(carriedSettings(kill?.args ?? {})).toEqual({});
  });

  it("lets the caller's own abort through as it is", async () => {
    const { client } = serverWithProfile(1, { hang: () => true });
    rememberReadOnly(client, "", true);
    const executor = executorOverClient(() => client, personActor("u1"));
    const controller = new AbortController();
    const pending = executor.query({ query: "SELECT sleep(3)", abort_signal: controller.signal, clickhouse_settings: { max_execution_time: 60 } });
    controller.abort();
    await expect(pending).rejects.toThrow("The user aborted a request.");
  });

  it("forgets the answer when a bare request is refused a setting, so a changed profile is found again", async () => {
    const { client } = serverWithProfile(1);
    rememberReadOnly(client, "", true);
    const refusing = { ...client, query: async () => Promise.reject(refusal("max_threads")) } as unknown as ClientLike;
    rememberReadOnly(refusing, "", true);
    await expect(executorOverClient(() => refusing, personActor("u1")).query({ query: "SELECT 1 SETTINGS max_threads = 1" })).rejects.toThrow("max_threads");
    expect(knownReadOnly(refusing, "")).toBeUndefined();
  });
});

/**
 * A `readonly = 1` server that answers a read with `count` rows of `n UInt64`
 * in the format it was asked for, quoting 64-bit integers as 23.8 does.
 */
function readOnlyServerWithRows(count: number): { client: ClientLike; sent: Sent[] } {
  const { client, sent } = serverWithProfile(1);
  const refusing = client as unknown as { query(args: Record<string, unknown>): Promise<unknown>; exec(args: Record<string, unknown>): Promise<unknown> };
  const body = (lines: string[]): Readable => Readable.from([Buffer.from(lines.map((line) => `${line}\n`).join(""))], { objectMode: false });
  const query = async (args: Record<string, unknown>): Promise<unknown> => {
    await refusing.query(args);
    if (args.query === READ_ONLY_PROBE) return { query_id: String(args.query_id), response_headers: {}, json: async () => [{ readonly: 1 }] };
    const format = String(args.format ?? "JSON") as DataFormat;
    const lines = format === "JSONCompactEachRowWithNamesAndTypes" ? ['["n"]', '["UInt64"]', ...Array.from({ length: count }, (_, i) => `["${i}"]`)] : Array.from({ length: count }, (_, i) => String(i));
    return new ResultSet(body(lines), format, String(args.query_id), () => undefined, {});
  };
  const exec = async (args: Record<string, unknown>): Promise<unknown> => {
    await refusing.exec(args);
    return { query_id: String(args.query_id), response_headers: {}, stream: body(Array.from({ length: count }, (_, i) => `{"explain":"line ${i}"}`)) };
  };
  return { client: { ...client, query, exec } as unknown as ClientLike, sent };
}

describe("reading a result on a login whose profile is readonly = 1", () => {
  it("keeps the pool's ceilings itself: the result is cut there and the statement stopped", async () => {
    const { client, sent } = readOnlyServerWithRows(25_000);
    const executor = executorOverClient(() => client, personActor("u1"), { baseSettings: POOL_BASE_SETTINGS });
    const result = await executor.query({ query: "SELECT number AS n FROM numbers(25000)", format: "JSON", query_id: "big" });
    // The server is asked for a row a line, which can be cut between rows.
    expect(sent[2].args.format).toBe("JSONCompactEachRowWithNamesAndTypes");
    expect(carriedSettings(sent[2].args)).toEqual({});
    const json = (await result.json()) as unknown as { meta: unknown; data: unknown[]; rows: number };
    expect(json.meta).toEqual([{ name: "n", type: "UInt64" }]);
    expect(json.data).toHaveLength(Number(POOL_BASE_SETTINGS.max_result_rows));
    expect(json.rows).toBe(Number(POOL_BASE_SETTINGS.max_result_rows));
    await Promise.resolve();
    const kill = sent.find((s) => s.method === "command");
    expect(kill?.args.query).toBe("KILL QUERY WHERE query_id = {qid:String}");
    expect(kill?.args.query_params).toEqual({ qid: "chouse:p:u1:big" });
  });

  it("keeps a request's own ceiling and overflow mode, for typed text too", async () => {
    const { client, sent } = readOnlyServerWithRows(500);
    rememberReadOnly(client, "", true);
    const executor = executorOverClient(() => client, personActor("u1"), { baseSettings: POOL_BASE_SETTINGS });
    const statement = checkedForTests({ sql: "SELECT number AS n FROM numbers(500)", accountId: "u1", isRead: true, mayWrite: false });
    const result = await executor.queryChecked(statement, { format: "JSON", clickhouse_settings: { max_result_rows: "100", result_overflow_mode: "throw" } });
    const failure = await result.json().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ClickHouseError);
    expect((failure as ClickHouseError).type).toBe("TOO_MANY_ROWS_OR_BYTES");
    expect(sent.some((s) => s.method === "command" && s.args.query === "KILL QUERY WHERE query_id = {qid:String}")).toBe(true);
  });

  it("returns a result under the ceilings whole and stops nothing", async () => {
    const { client, sent } = readOnlyServerWithRows(3);
    rememberReadOnly(client, "", true);
    const executor = executorOverClient(() => client, serviceActor("collector"), { baseSettings: POOL_BASE_SETTINGS });
    const result = await executor.query({ query: "SELECT 1", format: "JSONEachRow" });
    expect(await result.json()).toEqual([{ n: "0" }, { n: "1" }, { n: "2" }]);
    expect(sent.some((s) => s.method === "command")).toBe(false);
  });

  it("gives numbers for 64-bit integers to a reader that asked for them unquoted, which the server cannot be told", async () => {
    const { client, sent } = readOnlyServerWithRows(2);
    rememberReadOnly(client, "", true);
    const executor = executorOverClient(() => client, serviceActor("collector"), { baseSettings: POOL_BASE_SETTINGS });
    const result = await executor.query({ query: "SELECT 1", format: "JSONEachRow", clickhouse_settings: { readonly: "1", output_format_json_quote_64bit_integers: 0 } });
    expect(carriedSettings(sent[0].args)).toEqual({ readonly: "1" });
    expect(await result.json()).toEqual([{ n: 0 }, { n: 1 }]);
  });

  it("reads a session's rows under the same ceilings", async () => {
    const { client } = readOnlyServerWithRows(25_000);
    rememberReadOnly(client, "", true);
    const rows = await executorOverClient(() => client, serviceActor("collector"), { baseSettings: POOL_BASE_SETTINGS }).session().rows("SELECT 1");
    expect(rows).toHaveLength(Number(POOL_BASE_SETTINGS.max_result_rows));
  });

  it("sends the parse's default_format and keeps a raw body's size ceiling", async () => {
    const { client, sent } = readOnlyServerWithRows(1000);
    rememberReadOnly(client, "", true);
    const executor = executorOverClient(() => client, serviceActor("access-parse"), { baseSettings: POOL_BASE_SETTINGS });
    const read = async (stream: AsyncIterable<unknown>): Promise<string> => {
      let text = "";
      for await (const chunk of stream) text += String(chunk);
      return text;
    };
    const whole = await executor.exec({ query: "EXPLAIN AST SELECT 1", clickhouse_settings: { default_format: "JSONEachRow", max_result_rows: "0", max_result_bytes: "0", result_overflow_mode: "throw" } });
    expect(carriedSettings(sent[0].args)).toEqual({ default_format: "JSONEachRow" });
    expect((await read(whole.stream)).split("\n").filter(Boolean)).toHaveLength(1000);
    const cut = await executor.exec({ query: "EXPLAIN AST SELECT 1", clickhouse_settings: { default_format: "JSONEachRow", max_result_bytes: "100", result_overflow_mode: "break" } });
    expect(await read(cut.stream)).toHaveLength(100);
  });
});

describe("executor on a login that takes settings", () => {
  it("sends one request, exactly as before, and never probes", async () => {
    for (const level of [0, 2] as const) {
      const { client, sent } = serverWithProfile(level);
      const executor = executorOverClient(() => client, personActor("u1"), { defaults: { max_execution_time: 10 } });
      await executor.query({ query: "SELECT 1" });
      await executor.command({ query: "SELECT 2" });
      expect(sent).toHaveLength(2);
      for (const { args } of sent) {
        expect(carriedSettings(args)).toMatchObject({ max_execution_time: 10 });
        expect(String((args.clickhouse_settings as Record<string, unknown>).log_comment)).toContain("u1");
      }
      expect(knownReadOnly(client, "")).toBeUndefined();
    }
  });

  it("returns the refusal that typed text provoked, after one confirmation that is then remembered", async () => {
    const { client, sent } = serverWithProfile(0);
    const typed = { ...client, query: async (args: Record<string, unknown>) => (args.query === READ_ONLY_PROBE ? client.query(args as never) : Promise.reject(refusal("max_threads"))) } as unknown as ClientLike;
    const executor = executorOverClient(() => typed, personActor("u1"));
    const statement = checkedForTests({ sql: "SELECT 1 SETTINGS max_threads = 1", accountId: "u1", isRead: true, mayWrite: false });
    await expect(executor.queryChecked(statement, { readOnlyFeature: 1 })).rejects.toThrow("Cannot modify 'max_threads'");
    expect(sent.map((s) => s.args.query)).toEqual([READ_ONLY_PROBE]);
    expect(knownReadOnly(typed, "")).toBe(false);
    await expect(executor.queryChecked(statement, { readOnlyFeature: 1 })).rejects.toThrow("Cannot modify 'max_threads'");
    expect(sent).toHaveLength(1);
  });

  it("returns the refusal when the confirmation itself fails, and remembers nothing", async () => {
    const failing = { query: async () => Promise.reject(refusal("log_comment")), command: async () => undefined, exec: async () => undefined, insert: async () => undefined, ping: async () => ({ success: true }) } as unknown as ClientLike;
    await expect(executorOverClient(() => failing, personActor("u1")).query({ query: "SELECT 1" })).rejects.toThrow("log_comment");
    expect(knownReadOnly(failing, "")).toBeUndefined();
  });
});
