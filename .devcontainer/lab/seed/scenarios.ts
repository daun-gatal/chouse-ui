// Situations the lab keeps ready in ClickHouse, so the screens that explain
// them have something real to show: a table whose inserts are being delayed,
// three mutations stuck on one part, a read-only ClickHouse login, and a table
// that receives the lab's alert notifications.
//
// Everything here is plain ClickHouse state, written over HTTP as the lab
// admin. Each step is safe to run again and reports "already" when it found
// its work done. The steps are optional: a failure is reported, but the lab
// still starts.

import { LAB_DEFAULT_SERVER, LAB_SERVERS, clickhouseQuery, runStep } from "./lib.ts";
import type { FetchLike, LabConfig, LabServer, StepResult } from "./lib.ts";

/** The table the load loop writes tiny batches to (load.sh `tiny_batch_writer`). */
export const DELAYED_INSERTS_TABLE = "shop.page_events";
/** The ClickHouse user that writes them. It can insert into that one table and nothing else. */
export const TINY_BATCH_USER = "page_tracker";
/** Inserts into the table are delayed above this many parts in one partition, and rejected above the second. */
export const PARTS_TO_DELAY_INSERT = 40;
export const PARTS_TO_THROW_INSERT = 400;

/** The table with three mutations that can't finish. */
export const STUCK_MUTATIONS_TABLE = "shop.returns";
export const STUCK_MUTATIONS: readonly string[] = [
  // Fails forever on the one part that holds quantity_text = 'two'.
  "ALTER TABLE shop.returns UPDATE quantity = toUInt32(quantity_text) WHERE 1",
  // Valid, but queued behind the first one.
  "ALTER TABLE shop.returns UPDATE reason = lower(reason) WHERE 1",
  "ALTER TABLE shop.returns DELETE WHERE status = 'test'",
];

/** A ClickHouse login that can only read, on one server. */
export const READ_ONLY_USER = "lab_readonly";
export const READ_ONLY_SERVER: LabServer = LAB_SERVERS[1];
const READ_ONLY_GRANTS: readonly string[] = ["SELECT ON system.*", "SHOW ON *.*", "SELECT ON shop.*", "SELECT ON analytics.*"];

/** Where the lab's webhook channel delivers: a table on the default server. */
export const ALERT_SINK_TABLE = "lab.alert_sink";
export const ALERT_SINK_USER = "lab_alert_sink";

type Run = (sql: string) => Promise<string>;

function runner(cfg: LabConfig, server: LabServer, fetchImpl: FetchLike, retryMs?: number): Run {
  return (sql) => clickhouseQuery(cfg, sql, fetchImpl, retryMs, server);
}

/** A ClickHouse string literal. ClickHouse treats a backslash as an escape, so it is doubled too. */
function quote(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

async function count(run: Run, sql: string): Promise<number> {
  const value = Number((await run(sql)).trim());
  if (Number.isNaN(value)) throw new Error(`Could not read a count from: ${sql}`);
  return value;
}

function tableExists(run: Run, table: string): Promise<number> {
  const [database, name] = table.split(".");
  return count(run, `SELECT count() FROM system.tables WHERE database = ${quote(database)} AND name = ${quote(name)}`);
}

function userExists(run: Run, user: string): Promise<number> {
  return count(run, `SELECT count() FROM system.users WHERE name = ${quote(user)}`);
}

/**
 * The password of the alert sink's ClickHouse user. It appears in the webhook
 * channel's URL, where anyone who may view channels reads it, so it is derived
 * from the lab's ClickHouse password rather than being that password, and it
 * is different in every lab.
 *
 * The digest is unsalted, which is safe only because of what it hashes: the
 * lab has no default ClickHouse password. `up.sh` writes 16 random bytes
 * (128 bits) for each lab, `compose.yml` refuses to start without them and
 * `readConfig` refuses an empty value, so the digest cannot be guessed back
 * to the password. A lab started by hand with a short, chosen password loses
 * that: use `up.sh`.
 */
export async function alertSinkPassword(cfg: LabConfig): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`lab-alert-sink:${cfg.clickhousePassword}`));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

/** The URL a webhook channel posts to so that each notification becomes one row of the sink table. */
export async function alertSinkUrl(cfg: LabConfig): Promise<string> {
  const url = new URL(`http://${LAB_DEFAULT_SERVER.host}:8123/`);
  url.searchParams.set("user", ALERT_SINK_USER);
  url.searchParams.set("password", await alertSinkPassword(cfg));
  url.searchParams.set("query", `INSERT INTO ${ALERT_SINK_TABLE} (payload) FORMAT JSONAsString`);
  return url.toString();
}

/**
 * A table that delays inserts. It has its own, low thresholds, one partition
 * per minute and no background merges (nothing is small enough to merge), so
 * the parts of the newest full minute stay until the load loop merges them.
 * The loop's writer is the only one allowed to insert.
 */
export async function ensureDelayedInserts(cfg: LabConfig, run: Run): Promise<string> {
  const existed = (await tableExists(run, DELAYED_INSERTS_TABLE)) > 0 && (await userExists(run, TINY_BATCH_USER)) > 0;
  await run(
    `CREATE TABLE IF NOT EXISTS ${DELAYED_INSERTS_TABLE} (event_time DateTime, session_id UInt64, page LowCardinality(String), country LowCardinality(String)) ENGINE = MergeTree PARTITION BY toStartOfMinute(event_time) ORDER BY (event_time, session_id) SETTINGS parts_to_delay_insert = ${PARTS_TO_DELAY_INSERT}, parts_to_throw_insert = ${PARTS_TO_THROW_INSERT}, max_bytes_to_merge_at_max_space_in_pool = 1`,
  );
  await run(`CREATE USER IF NOT EXISTS ${TINY_BATCH_USER} IDENTIFIED WITH sha256_password BY ${quote(cfg.clickhousePassword)}`);
  await run(`GRANT INSERT ON ${DELAYED_INSERTS_TABLE} TO ${TINY_BATCH_USER}`);
  return existed ? `${DELAYED_INSERTS_TABLE} and its writer already present` : `created ${DELAYED_INSERTS_TABLE} and its writer ${TINY_BATCH_USER}`;
}

/**
 * Three parts, one of which holds a value the first mutation can't convert,
 * and three mutations. Mutations are queued only when the table has none at
 * all, so a visitor who killed the first one is not handed it back.
 */
export async function ensureStuckMutations(run: Run): Promise<string> {
  await run(
    `CREATE TABLE IF NOT EXISTS ${STUCK_MUTATIONS_TABLE} (return_id UInt64, order_id UInt64, quantity_text String, quantity UInt32, reason String, status LowCardinality(String), returned_at Date) ENGINE = MergeTree PARTITION BY toYYYYMM(returned_at) ORDER BY return_id`,
  );
  if ((await count(run, `SELECT count() FROM ${STUCK_MUTATIONS_TABLE}`)) === 0) {
    // One insert, three months, so three parts. Row 1417 is the bad one.
    await run(
      `INSERT INTO ${STUCK_MUTATIONS_TABLE} SELECT number, number * 7, if(number = 1417, 'two', toString(number % 3 + 1)), 0, ['Damaged', 'Wrong Size', 'Late Delivery'][number % 3 + 1], if(number % 50 = 0, 'test', 'open'), toStartOfMonth(today()) - toIntervalMonth(3 - intDiv(number, 1000)) FROM numbers(3000)`,
    );
  }
  const queued = await count(run, "SELECT count() FROM system.mutations WHERE database = 'shop' AND table = 'returns'");
  if (queued > 0) return `mutations on ${STUCK_MUTATIONS_TABLE} already queued`;
  for (const mutation of STUCK_MUTATIONS) await run(mutation);
  return `queued ${STUCK_MUTATIONS.length} mutations on ${STUCK_MUTATIONS_TABLE}, stuck on one part`;
}

/** A login with read grants only, for trying a read-only connection. */
export async function ensureReadOnlyLogin(cfg: LabConfig, run: Run): Promise<string> {
  const existed = (await userExists(run, READ_ONLY_USER)) > 0;
  await run(`CREATE USER IF NOT EXISTS ${READ_ONLY_USER} IDENTIFIED WITH sha256_password BY ${quote(cfg.clickhousePassword)}`);
  for (const grant of READ_ONLY_GRANTS) await run(`GRANT ${grant} TO ${READ_ONLY_USER}`);
  const where = `ClickHouse ${READ_ONLY_SERVER.version}`;
  return existed ? `${READ_ONLY_USER} already present on ${where}` : `created ${READ_ONLY_USER} on ${where}`;
}

/** The table the lab's webhook channel writes to, and a user that can only insert into it. */
export async function ensureAlertSink(cfg: LabConfig, run: Run): Promise<string> {
  const existed = (await tableExists(run, ALERT_SINK_TABLE)) > 0 && (await userExists(run, ALERT_SINK_USER)) > 0;
  await run("CREATE DATABASE IF NOT EXISTS lab");
  await run(
    `CREATE TABLE IF NOT EXISTS ${ALERT_SINK_TABLE} (received_at DateTime DEFAULT now(), payload String) ENGINE = MergeTree ORDER BY received_at TTL received_at + INTERVAL 7 DAY`,
  );
  await run(`CREATE USER IF NOT EXISTS ${ALERT_SINK_USER} IDENTIFIED WITH sha256_password BY ${quote(await alertSinkPassword(cfg))}`);
  await run(`GRANT INSERT ON ${ALERT_SINK_TABLE} TO ${ALERT_SINK_USER}`);
  return existed ? `${ALERT_SINK_TABLE} already present` : `created ${ALERT_SINK_TABLE}`;
}

/** Names of the scenario steps, all optional in the loader's report. */
export const SCENARIO_STEPS = ["delayed inserts", "stuck mutations", "read-only login", "alert sink"] as const;

/** Prepares every scenario and returns one result per step. */
export async function runScenarios(cfg: LabConfig, fetchImpl: FetchLike, retryMs?: number): Promise<StepResult[]> {
  const onDefault = runner(cfg, LAB_DEFAULT_SERVER, fetchImpl, retryMs);
  const onReadOnly = runner(cfg, READ_ONLY_SERVER, fetchImpl, retryMs);
  return [
    await runStep("delayed inserts", () => ensureDelayedInserts(cfg, onDefault)),
    await runStep("stuck mutations", () => ensureStuckMutations(onDefault)),
    await runStep("read-only login", () => ensureReadOnlyLogin(cfg, onReadOnly)),
    await runStep("alert sink", () => ensureAlertSink(cfg, onDefault)),
  ];
}
