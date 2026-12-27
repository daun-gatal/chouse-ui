/**
 * Logins whose settings profile has `readonly = 1`. Such a login refuses every
 * setting sent with a request (code 164), including `log_comment` and the
 * limits the executor and the pool attach, so nothing would run on it. The
 * executor learns it from the first refusal, asks the server to confirm, and
 * from then on sends that login's requests without settings.
 *
 * Observed on ClickHouse 23.8 and 25.8: with `readonly = 1` in the profile the
 * query id, query parameters, the session parameters and the quota key are
 * accepted, `readonly=1` on the URL is accepted (the value does not change),
 * and any other setting is refused. With `readonly = 2` settings are accepted.
 */

import type { ClickHouseSettings } from "@clickhouse/client";

import { POOL_BASE_SETTINGS } from "./clientPool";
import { isReadOnlyError } from "./errors";

/**
 * URL parameters the HTTP interface reads itself. They are not settings, so a
 * read-only profile takes them. `default_format` is one (observed on 23.8 and
 * 25.8: accepted next to `readonly = 1`, where `output_format_*` is refused);
 * the access check reads `EXPLAIN AST` through it, since a trailing `FORMAT`
 * would become part of the statement being parsed.
 */
const HTTP_PARAMETERS: ReadonlySet<string> = new Set(["session_check", "session_timeout", "wait_end_of_query", "default_format"]);

/**
 * How long a confirmed read-only profile is trusted before the next request
 * tries settings again. Short, because until then a profile changed from
 * `readonly = 1` to 0 is still sent no limits.
 */
export const READ_ONLY_TTL_MS = 60_000;
/** How long "not read-only" is trusted, so typed text that provokes code 164 costs one confirmation a minute at most. */
export const NOT_READ_ONLY_TTL_MS = 60_000;

/** Asked with no settings, so a read-only profile answers it. `getSetting` needs no grant. */
export const READ_ONLY_PROBE = "SELECT getSetting('readonly') AS readonly";

interface Verdict {
  readOnly: boolean;
  at: number;
}

/** Per client (one login and lane), then per role named on the request: a role can carry its own settings. */
const verdicts = new WeakMap<object, Map<string, Verdict>>();

/** The setting a read-only login refused, or null when the error is not that refusal. */
export function refusedSetting(error: unknown): string | null {
  if (!isReadOnlyError(error)) return null;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /Cannot modify '([^']+)' setting in readonly mode/.exec(message)?.[1] ?? null;
}

/** What is remembered for a client and role: true, false, or undefined when unknown or too old. */
export function knownReadOnly(client: object, role: string, now: number = Date.now()): boolean | undefined {
  const verdict = verdicts.get(client)?.get(role);
  if (!verdict) return undefined;
  const ttl = verdict.readOnly ? READ_ONLY_TTL_MS : NOT_READ_ONLY_TTL_MS;
  return now - verdict.at < ttl ? verdict.readOnly : undefined;
}

export function rememberReadOnly(client: object, role: string, readOnly: boolean, now: number = Date.now()): void {
  const byRole = verdicts.get(client) ?? new Map<string, Verdict>();
  byRole.set(role, { readOnly, at: now });
  verdicts.set(client, byRole);
}

export function forgetReadOnly(client: object, role: string): void {
  verdicts.get(client)?.delete(role);
}

/** True when the probe's answer says the profile is `readonly = 1`. */
export function probeSaysReadOnly(rows: unknown): boolean {
  if (!Array.isArray(rows) || rows.length === 0) return false;
  const row: unknown = rows[0];
  if (typeof row !== "object" || row === null || !("readonly" in row)) return false;
  return String(row.readonly) === "1";
}

/**
 * The settings a request carries on a `readonly = 1` login: none, except the
 * HTTP parameters that are not settings. The pool's own defaults are set to
 * `undefined`, which the client leaves off the URL. A request that had to be
 * a read keeps that as `readonly = 1`: the profile already holds that value,
 * so the server takes it, and if the profile was changed since it was last
 * confirmed the request is still sent as a read.
 */
export function bareSettings(settings: ClickHouseSettings): ClickHouseSettings {
  const out: ClickHouseSettings = {};
  for (const name of Object.keys(POOL_BASE_SETTINGS)) out[name] = undefined;
  for (const [name, value] of Object.entries(settings)) {
    if (HTTP_PARAMETERS.has(name)) out[name] = value;
  }
  if (settings.readonly !== undefined && String(settings.readonly) !== "0") out.readonly = "1";
  return out;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

/** The `max_execution_time` a request asked for, in milliseconds; null when it asked for none. */
export function timeLimitMs(settings: ClickHouseSettings): number | null {
  const seconds = Number(settings.max_execution_time);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.min(Math.ceil(seconds * 1000), MAX_TIMEOUT_MS);
}
