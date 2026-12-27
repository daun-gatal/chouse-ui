/**
 * Scheduled Queries runner — the single entry point the scheduler AND the manual
 * run route call. Composed of `enqueueRun` → execute (read-only push-down or
 * engine-generated materialize) + `evaluateCondition` → `finalizeRun` (+ outbox).
 * Exported phases let a future producer (Data Health) drive the lifecycle without
 * the HTTP layer. See ADR 0002 (D2, D3, D3a, D4, D5, D7).
 */

import { randomUUID } from "crypto";

import type { ChExecutor, CheckedStatement } from "../chExecutor";

import { logger } from "../../utils/logger";
import { checkedOf, validateQueryAccess } from "../../middleware/dataAccess";
import { getUserPermissions, getUserRoles } from "../../rbac/services/rbac";
import { SYSTEM_ROLES } from "../../rbac/schema/base";
import { AppError } from "../../types";
import { classifyClickHouseError, connectionConfig, executorForConnection, personActor, type Actor } from "../chExecutor";
import * as store from "./store";
import {
  buildExecutableQuery,
  toDateTime64Param,
  executableForAccessCheck,
  validateReadOnlySelect,
} from "./validation";
import { describeSelectSchema, diffSchema, executeMaterialize } from "./materialize";
import { currentDataHealthJob, processDataHealthError, processDataHealthSuccess, processUpstreamFailure } from "../dataHealth/execution";
import { listPromisesByUpstreamJobId } from "../dataHealth/store";
import type {
  ScheduledQueryRow,
  ScheduledQueryRunRow,
  SqStatus,
  SqTrigger,
} from "./types";

/** Stable per-process runner id (the K8s pod name when available). */
export const RUNNER_ID = process.env.HOSTNAME || `runner-${randomUUID().slice(0, 8)}`;

// Conservative resource caps applied to every scheduled SELECT (D3, D3a #5).
const MAX_MEMORY_USAGE = String(4 * 1024 * 1024 * 1024); // 4 GiB
const MAX_ROWS_TO_READ = String(5_000_000_000);
const LOW_PRIORITY = 10;

// --- client + window params -------------------------------------------------

export interface WindowParams {
  slotStartMs: number;
  slotEndMs: number;
  prevRunAtMs: number;
}

/** Build the `{{…}}` param values for a slot from the shared cadence (D3b). */
export async function resolveWindow(job: ScheduledQueryRow, slotAt: number): Promise<WindowParams> {
  const { previousFireMs } = await import("./cadence");
  const slotStartMs = previousFireMs(job, slotAt) ?? slotAt;
  const lastSuccess = await store.getLastSuccessSlot(job.id, slotAt);
  return {
    slotStartMs,
    slotEndMs: slotAt,
    prevRunAtMs: lastSuccess ?? slotStartMs,
  };
}

function buildParamValues(window: WindowParams): Record<string, string> {
  return {
    sq_slot_start: toDateTime64Param(window.slotStartMs),
    sq_slot_end: toDateTime64Param(window.slotEndMs),
    sq_prev_run_at: toDateTime64Param(window.prevRunAtMs),
  };
}

/**
 * The RBAC tag for a scheduled run — attributes every query the run issues (the
 * SELECT and any materialize writes) to the job's owner in ClickHouse query_log,
 * not the bare ClickHouse user. Applied at the client level via clientForConnection.
 */
/**
 * Who a job runs as: its owner. A job with no owner is refused (ADR 0033 §4);
 * it used to run with no access check at all.
 */
export function jobActor(job: Pick<ScheduledQueryRow, "ownerId">): Actor {
  if (!job.ownerId) throw new Error(NO_OWNER);
  return personActor(job.ownerId);
}

/** What a run of a job with no owner records. The API code for the same refusal is `JOB_HAS_NO_OWNER`. */
export const NO_OWNER = "This job has no owner, so it cannot run. Open it and choose Assign to me, or save a change to it.";

function clickhouseSettings(job: ScheduledQueryRow): Record<string, string | number> {
  const settings: Record<string, string | number> = {
    max_execution_time: job.timeoutSecs,
    max_result_rows: String(job.maxRows + 1),
    result_overflow_mode: "break",
    max_memory_usage: MAX_MEMORY_USAGE,
    max_rows_to_read: MAX_ROWS_TO_READ,
    priority: LOW_PRIORITY,
  };
  if (job.useFinal) settings.final = 1;
  if (job.seqConsistency) settings.select_sequential_consistency = 1;
  return settings;
}

interface SelectOutcome {
  rowCount: number;
  truncated: boolean;
  snapshot: Array<Record<string, unknown>>;
  columns: Array<{ name: string; type: string }>;
}

async function runSelect(
  client: ChExecutor,
  job: ScheduledQueryRow,
  statement: CheckedStatement,
  runId: string,
  signal: AbortSignal,
): Promise<SelectOutcome> {
  const rs = await client.queryChecked(statement, {
    format: "JSON",
    query_id: runId,
    abort_signal: signal,
    readOnlyFeature: 2,
    clickhouse_settings: clickhouseSettings(job) as never,
  });
  const json = (await rs.json()) as {
    data?: Array<Record<string, unknown>>;
    meta?: Array<{ name: string; type: string }>;
    rows?: number;
  };
  const data = json.data ?? [];
  // result_overflow_mode='break' caps at maxRows+1; >maxRows ⇒ truncated.
  const truncated = data.length > job.maxRows;
  const snapshot = truncated ? data.slice(0, job.maxRows) : data;

  // True result-row count from the summary header when available (counts the
  // pre-'break' result), else fall back to the returned-row count.
  let rowCount = data.length;
  const headers = (rs as { response_headers?: Record<string, unknown> }).response_headers;
  const rawSummary = headers?.["x-clickhouse-summary"];
  if (typeof rawSummary === "string") {
    try {
      const summary = JSON.parse(rawSummary) as { result_rows?: string | number };
      if (summary.result_rows != null) rowCount = Number(summary.result_rows);
    } catch {
      /* keep returned-row count */
    }
  }

  return { rowCount, truncated, snapshot, columns: json.meta ?? [] };
}

/**
 * Re-evaluate the job OWNER's CURRENT data-access policy at run time, so a job
 * keeps failing once the owner loses access to a table it reads — access isn't
 * frozen at create time. Admin/super-admin owners bypass (as interactively).
 * The check runs on the text and the parameter values this run sends, and
 * returns the checked statement to send (ADR 0033 §2), or the reason it was
 * refused.
 */
async function ownerAccess(job: ScheduledQueryRow, params: Record<string, string>): Promise<{ statement: CheckedStatement } | { denial: string }> {
  const ownerId = job.ownerId;
  if (!ownerId) return { denial: NO_OWNER };
  const [roles, permissions] = await Promise.all([
    getUserRoles(ownerId),
    getUserPermissions(ownerId),
  ]);
  const isAdmin = roles.includes(SYSTEM_ROLES.SUPER_ADMIN) || roles.includes(SYSTEM_ROLES.ADMIN);
  const { sql, params: names } = executableForAccessCheck(job.query);
  const bound = Object.fromEntries(Object.keys(names).map((name) => [name, params[name] ?? names[name]]));
  let result: Awaited<ReturnType<typeof validateQueryAccess>>;
  try {
    result = await validateQueryAccess({ userId: ownerId, isAdmin, permissions, sql, params: bound, connectionId: job.connectionId, asAccount: true });
  } catch (error) {
    // The owner has no usable ClickHouse identity on the connection (no role, no active link), or the connection refuses: the run is refused with that reason.
    if (error instanceof AppError && (error.code === "IDENTITY_UNAVAILABLE" || error.code === "CONNECTION_UNAVAILABLE")) return { denial: error.message };
    throw error;
  }
  return result.allowed ? { statement: checkedOf(result) } : { denial: result.reason ?? "data access denied for one or more tables" };
}

// --- run lifecycle phases ---------------------------------------------------

export interface ExecuteOptions {
  trigger: SqTrigger;
  slotAt: number;
  attempt: number;
  suppressNotifications?: boolean;
  /**
   * Evaluate over this window instead of deriving one from the job's own cadence.
   * Event-triggered Data Health runs pass the UPSTREAM run's window so the check
   * sees exactly the slice the pipeline just wrote (ADR 0006).
   */
  window?: WindowParams;
  /**
   * Clear & rerun (ADR 0007): set ONLY by the recovery routes, never on a live
   * path. Data Health replays replace the slot's samples, and a replay of a
   * non-newest slot never touches promise status, incidents, or notifications.
   * A failed replay records its run row without marking the promise unknown.
   */
  replay?: boolean;
  /**
   * Recovery opt-in (ADR 0007): after a successful suppressed (recovery) run of a
   * materializing job, replay its chained Data Health promises over this run's
   * window. Ignored on live runs — those chain through the ADR 0006 path.
   */
  chainReplay?: boolean;
}

/** Insert the `running` row and return the run id (the ClickHouse query_id). */
export async function enqueueRun(job: ScheduledQueryRow, opts: ExecuteOptions): Promise<string> {
  const runId = randomUUID();
  const startedAt = Date.now();
  await store.insertRun({
    id: runId,
    queryId: job.id,
    trigger: opts.trigger,
    slotAt: opts.slotAt,
    attempt: opts.attempt,
    runnerId: RUNNER_ID,
    deadline: startedAt + job.timeoutSecs * 2 * 1000,
    startedAt,
  });
  return runId;
}

function notificationText(job: ScheduledQueryRow, run: { status: SqStatus; message: string | null }, window: WindowParams): string {
  const win = `${new Date(window.slotStartMs).toISOString()} .. ${new Date(window.slotEndMs).toISOString()}`;
  const lines = [
    `[Scheduled Query] "${job.name}" — ${run.status.toUpperCase()}`,
    `Connection: ${job.connectionId}`,
    `Window: ${win}`,
    run.message ? `Error: ${run.message}` : undefined,
  ].filter((l): l is string => Boolean(l));
  return lines.join("\n");
}

/** What decides the wording of a ClickHouse refusal: the connection's kind and its stored login. */
export interface FailureContext {
  mode?: string;
  login?: string;
}

/**
 * What a failed run records and notifies: for a missing grant or a read-only
 * refusal, the same wording the editor gives (it names the grant ClickHouse
 * asked for and who can give it); any other failure keeps its own text.
 */
export function runFailureMessage(err: unknown, context: FailureContext = {}): string {
  const classified = classifyClickHouseError(err, context);
  if (classified) return classified.message;
  return err instanceof Error ? err.message : String(err);
}

/** Best-effort: a failure is still recorded, in the shared-login wording, when the connection cannot be read. */
async function failureContext(connectionId: string): Promise<FailureContext> {
  try {
    const config = await connectionConfig(connectionId);
    return { mode: config.identity?.mode, login: config.username };
  } catch {
    return {};
  }
}

/**
 * Execute one run end-to-end: record `running`, run the read-only SELECT (or the
 * engine-generated materialize write), finalize, and — on a success→failure or
 * failure→recovery transition — enqueue a notification into the outbox.
 * Alerting is purely failure-based: a run is `error` if it fails to execute,
 * else `success`. Re-execution is safe (read-only source + idempotent write).
 */
export async function execute(job: ScheduledQueryRow, opts: ExecuteOptions): Promise<ScheduledQueryRunRow | null> {
  const runId = await enqueueRun(job, opts);
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), job.timeoutSecs * 1000);

  let status: SqStatus = "success";
  let rowCount: number | null = null;
  let truncated = false;
  let writtenRows: number | null = null;
  let resultJson: string | null = null;
  let message: string | null = null;
  let conditionValue: string | null = null;
  let conditionMet: boolean | null = null;
  let notified = false;

  let client: ChExecutor | undefined;
  const window = opts.window ?? await resolveWindow(job, opts.slotAt);
  const params = buildParamValues(window);

  try {
    client = await executorForConnection(job.connectionId, jobActor(job), { context: { source: "scheduled_query", job_id: job.id } });
    const executionJob = job.kind === "data_health_check" ? await currentDataHealthJob(job, client) : job;
    // Re-validate read-only on the SOURCE every run (an edit can't smuggle a write).
    const validation = validateReadOnlySelect(executionJob.query);
    if (!validation.ok) throw new Error(validation.error ?? "Source query failed read-only validation");

    // Re-check the owner's CURRENT data access every run — revoking access to a
    // table mid-life must start failing the job, not keep running on stale grants.
    const access = await ownerAccess(executionJob, params);
    if ("denial" in access) throw new Error(`data access denied: ${access.denial}`);

    const { sql: execSql } = buildExecutableQuery(executionJob.query);
    if (executionJob.outputMode === "none") {
      const outcome = await runSelect(client, executionJob, access.statement, runId, controller.signal);
      rowCount = outcome.rowCount;
      truncated = outcome.truncated;
      resultJson = JSON.stringify({
        columns: outcome.columns,
        rows: outcome.snapshot,
        window: { slot_start: params.sq_slot_start, slot_end: params.sq_slot_end, prev_run_at: params.sq_prev_run_at },
      });
      if (job.kind === "data_health_check") {
        const evaluation = await processDataHealthSuccess(job, runId, opts.slotAt, outcome.snapshot[0] ?? {}, client, params, { replay: opts.replay });
        conditionValue = evaluation.conditionValue;
        conditionMet = evaluation.conditionMet;
        message = evaluation.message;
        notified = evaluation.notified;
      }
    } else {
      // Materialize: pin-diff the schema, then run the engine-generated write.
      const columns = await describeSelectSchema(client, execSql, params);
      const pinned = executionJob.outputConfig?.expectedSchema;
      if (pinned && pinned.length > 0) {
        const diff = diffSchema(pinned, columns);
        if (!diff.compatible) {
          const parts = [
            ...diff.missing.map((c) => `-${c.name}`),
            ...diff.additive.map((c) => `+${c.name}`),
            ...diff.retyped.map((c) => `~${c.name}(${c.from}→${c.to})`),
          ];
          throw new Error(`source schema changed since configuration: ${parts.join(", ")}`);
        }
      }
      writtenRows = await executeMaterialize({
        client, job: executionJob, selectSql: execSql, params, queryId: runId, slotAt: opts.slotAt, signal: controller.signal, columns,
      });
      rowCount = writtenRows;
      resultJson = JSON.stringify({
        mode: executionJob.outputMode,
        dest: `${executionJob.destDatabase}.${executionJob.destTable}`,
        writtenRows,
        window: { slot_start: params.sq_slot_start, slot_end: params.sq_slot_end },
      });
    }

    status = "success";
  } catch (err) {
    status = "error";
    const raw = err instanceof Error ? err.message : String(err);
    message = runFailureMessage(err, await failureContext(job.connectionId));
    // Best-effort real cancellation (the abort only drops the socket).
    if (client) {
      try {
        await client.onServiceLane().command({ query: `KILL QUERY WHERE query_id = {qid:String}`, query_params: { qid: client.queryIdFor(runId) } });
      } catch {
        /* best-effort */
      }
    }
    // The log keeps ClickHouse's own text; the run row and notifications get the reworded one.
    logger.warn({ module: "ScheduledQueries", jobId: job.id, runId, err: raw }, "Scheduled query run failed");
    // A failed REPLAY only records its run row — re-checking history must never
    // mark the promise unknown or open execution incidents (ADR 0007).
    if (job.kind === "data_health_check" && !opts.replay) {
      try {
        notified = await processDataHealthError(job, runId, message);
      } catch (healthError) {
        logger.warn({ module: "DataHealth", jobId: job.id, runId, err: healthError instanceof Error ? healthError.message : String(healthError) }, "Failed to mark Data Health promise unknown");
      }
    }
  } finally {
    clearTimeout(timer);
  }

  const finishedAt = Date.now();
  if (job.kind === "sql_query" && !opts.suppressNotifications) {
    notified = await maybeEnqueueDeliveries(job, runId, status, message, window);
  }

  await store.finalizeRun(runId, {
    status,
    rowCount,
    truncated,
    writtenRows,
    resultJson,
    conditionValue,
    conditionMet,
    durationMs: finishedAt - startedAt,
    message,
    notified,
    finishedAt,
  });

  const chained = chainActionFor(job, status, opts);
  if (chained === "live" || chained === "replay") {
    await runChainedDataHealth(job, opts.slotAt, window, { replay: chained === "replay" });
  } else if (chained === "upstream-failure") {
    try {
      await processUpstreamFailure(job, runId, message ?? "unknown error");
    } catch (err) {
      logger.warn(
        { module: "DataHealth", jobId: job.id, runId, err: err instanceof Error ? err.message : String(err) },
        "Failed to propagate upstream failure to chained Data Health promises",
      );
    }
  }

  return store.getRun(runId);
}

export type ChainAction = "live" | "replay" | "upstream-failure" | "none";

/**
 * Post-finalize Data Health chain decision. Only materializing SQL jobs can have
 * chained promises. Live runs chain per ADR 0006 (with upstream-failure
 * propagation); recovery backfills stay silent unless `chainReplay` explicitly
 * opts a successful slot into a replay chain (ADR 0007).
 */
export function chainActionFor(
  job: Pick<ScheduledQueryRow, "kind" | "outputMode">,
  status: SqStatus,
  opts: Pick<ExecuteOptions, "suppressNotifications" | "chainReplay">,
): ChainAction {
  if (job.kind !== "sql_query" || job.outputMode === "none") return "none";
  if (status === "success") {
    if (!opts.suppressNotifications) return "live";
    return opts.chainReplay ? "replay" : "none";
  }
  return opts.suppressNotifications ? "none" : "upstream-failure";
}

/**
 * Run every enabled promise chained to a just-succeeded materializing job, over
 * the SAME window that run wrote (ADR 0006). `claimSlot` on the health job at the
 * upstream `slotAt` makes a re-fired upstream slot at-most-once, and health jobs
 * are `outputMode: "none"` by construction so chains cannot recurse. A failed
 * chained run records on the promise (inside `execute`) and never affects the
 * upstream run, which is already finalized.
 */
async function runChainedDataHealth(upstream: ScheduledQueryRow, slotAt: number, window: WindowParams, chainOpts: { replay?: boolean } = {}): Promise<void> {
  let promises: Awaited<ReturnType<typeof listPromisesByUpstreamJobId>>;
  try {
    promises = await listPromisesByUpstreamJobId(upstream.id);
  } catch (err) {
    logger.error(
      { module: "DataHealth", jobId: upstream.id, err: err instanceof Error ? err.message : String(err) },
      "Failed to list chained Data Health promises",
    );
    return;
  }
  for (const promise of promises) {
    if (!promise.enabled) continue;
    try {
      const healthJob = await store.getJob(promise.scheduledQueryId);
      if (!healthJob || healthJob.kind !== "data_health_check" || !healthJob.enabled) continue;
      if (chainOpts.replay) {
        // A user-confirmed replay re-runs an already-claimed slot: skip the
        // at-most-once claim (and never touch last_run_at) — the sample upsert
        // makes double-execution benign (ADR 0007 D2/D3).
        const attempt = (await store.countRunsForSlot(healthJob.id, slotAt)) + 1;
        await execute(healthJob, { trigger: "manual", slotAt, attempt, window, replay: true, suppressNotifications: true });
        continue;
      }
      const won = await store.claimSlot(healthJob.id, slotAt, Date.now(), RUNNER_ID);
      if (!won) continue; // this upstream slot already triggered the promise
      const attempt = (await store.countRunsForSlot(healthJob.id, slotAt)) + 1;
      await execute(healthJob, { trigger: "event", slotAt, attempt, window });
    } catch (err) {
      logger.error(
        { module: "DataHealth", promiseId: promise.id, upstreamJobId: upstream.id, err: err instanceof Error ? err.message : String(err) },
        "Chained Data Health run failed",
      );
    }
  }
}

/**
 * Failure-based, transition alerting. Notify linked channels only when a job
 * flips success → failure (and once more on recovery), so sustained failures
 * stay quiet. Returns whether a failure alert was enqueued (the `notified` flag).
 */
async function maybeEnqueueDeliveries(
  job: ScheduledQueryRow,
  runId: string,
  status: SqStatus,
  message: string | null,
  window: WindowParams,
): Promise<boolean> {
  const channelIds = await store.getJobChannelIds(job.id);
  if (channelIds.length === 0) return false;
  const isBad = status === "failed" || status === "error";

  // Transition: compare to the previous terminal run for this job.
  const prev = await store.getPreviousTerminalRun(job.id, Date.now());
  const prevBad = prev ? prev.status === "failed" || prev.status === "error" : false;

  const text = notificationText(job, { status, message }, window);

  if (isBad && !prevBad) {
    await store.enqueueOutbox({
      runId,
      queryId: job.id,
      kind: "alert",
      dedupKey: `${runId}:alert`,
      payload: JSON.stringify({ title: `🔴 Scheduled Query failed — ${job.name}`, text, channelIds }),
    });
    return true;
  }
  if (!isBad && prevBad) {
    await store.enqueueOutbox({
      runId,
      queryId: job.id,
      kind: "recovery",
      dedupKey: `${runId}:recovery`,
      payload: JSON.stringify({ title: `🟢 Scheduled Query recovered — ${job.name}`, text, channelIds }),
    });
  }
  return false;
}
