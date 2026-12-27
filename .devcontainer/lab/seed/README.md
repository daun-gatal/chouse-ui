# .devcontainer/lab/seed

## Overview

The lab's loader, its scenarios and the smoke check. Both run on the Bun inside the CHouse UI
image (`docker compose run --rm seed`), so the lab pulls no extra image, and
under Vitest for unit tests. They talk to CHouse UI only through its public
HTTP API and to ClickHouse over HTTP, and import nothing from the app.

## Interface

- `[lib.ts:LAB_SERVERS]` - the four ClickHouse servers (version, compose host, connection name); the first, `[lib.ts:LAB_DEFAULT_SERVER]`, is the default connection and holds the showcase.
- `[lib.ts:readConfig]` - lab settings from the environment; fails fast naming any missing secret.
- `[lib.ts:chooseAi]` - the visitor's AI provider from `ANTHROPIC_API_KEY` (preferred) or `OPENAI_API_KEY`; `LAB_AI_MODEL` overrides the model; no key means AI off.
- `[lib.ts:ChouseApi]` - minimal API client (sends `X-Requested-With`, bearer token after `login`).
- `[lib.ts:clickhouseQuery]` (on the default server unless one is given), `[lib.ts:runStep]`, `[lib.ts:LabError]`, field readers `stringField`, `booleanField`, `arrayField`, `objectField`, `isRecord`.
- `[seed.ts:runSeed]` - the loader: sample data on every server (`SAMPLE_SCHEMA`, `SAMPLE_DATA`), admin login, one connection per server with the first as default (`ensureConnection`), first-run setup (`completeSetup`), the scenarios, the visitor's AI provider (`ensureAi`), then the showcase. Prints a JSON report on stdout.
- `[scenarios.ts:runScenarios]` - ClickHouse state for the lab's scenarios, one step each (`SCENARIO_STEPS`), described in [the lab's README](../README.md#scenarios): the delayed-inserts table and its writer (`ensureDelayedInserts`), three mutations stuck on one part (`ensureStuckMutations`), a read-only login on `READ_ONLY_SERVER` (`ensureReadOnlyLogin`) and the alert sink table (`ensureAlertSink`). `[scenarios.ts:alertSinkUrl]` is the webhook URL that writes into it.
- `[showcase.ts:runShowcase]` - example content for every area, one step each (`SHOWCASE_STEPS`): teammates (`TEAM`), an analyst data access policy, saved queries, dashboards (five templates, `DASHBOARD_TEMPLATES`, and *Shop sales*), a webhook alert channel (`ensureAlertChannel`), a fleet alert rule, a scheduled report, two data-health promises (one breaks on purpose), and table context.
- `[smoke.ts:runSmoke]` - the CI smoke check: login without a password change, setup complete, exactly one connection per server (`checkConnections`), each connection reaching a server on its version (`checkServerVersions`), a query through the API, the analyst boundary (`checkAnalystBoundary`), the AI flag, the showcase content, the planted slow query in `system.query_log`, and the scenarios (`checkScenarios`: three unfinished mutations on one failed part, the read-only login, and `shop.page_events` above its delay threshold and below its reject threshold).

## Invariants

- Every step checks what exists (by name) before creating, so re-runs change nothing `[seed.ts:ensureConnection]`, `[showcase.ts:ensureDashboards]`.
- Only the default server's connection is made the default; the showcase is attached to it alone `[seed.ts:runSeed]`.
- Table context the visitor has written is never overwritten `[showcase.ts:ensureTableContext]`.
- Setting a role's data access policies replaces the list, so the analyst role keeps its existing policies `[showcase.ts:ensureAnalystPolicy]`.
- Login runs once per run and a 429 is reported, never retried; only requests that got no HTTP response are retried `[lib.ts:fetchWithRetry]`.
- Mutations are queued only while `system.mutations` has no row for `shop.returns` `[scenarios.ts:ensureStuckMutations]`.
- The alert sink's ClickHouse password is derived from the lab's, never equal to it, because the webhook URL shows it `[scenarios.ts:alertSinkPassword]`.
- A failed AI, scenario or showcase step is reported as `WARN` and does not fail the run; sample data, login, connection and setup are required `[seed.ts:OPTIONAL_STEPS]`.
- If adding the AI model fails, the new provider is deleted so the next run starts clean `[seed.ts:ensureAi]`.

## Side Effects

- ClickHouse: on each of the four servers, creates the `shop`, `analytics` and `finance` databases and fills empty tables (2 million orders).
- ClickHouse, default server: `shop.page_events` and user `page_tracker`; `shop.returns` (3,000 rows) with three mutations; database `lab`, `lab.alert_sink` and user `lab_alert_sink`. On the 26.3 server: user `lab_readonly`.
- CHouse UI (RBAC database): four connections, users, policy, saved queries, dashboards, alert channel and rule, scheduled query (run once), data-health promises (run once), table context, and an AI provider when a key is given. Each write is audited by the app as the lab admin.

## Verification

- Run: `bunx vitest run .devcontainer/lab/seed`
- Type-check: `bunx tsc -p .devcontainer/lab/seed/tsconfig.json`
