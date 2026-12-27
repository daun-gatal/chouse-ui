/**
 * MSW Request Handlers
 */

import { http, HttpResponse } from 'msw';

const API_BASE = '/api';

export const handlers = [
  // Config
  http.get(`${API_BASE}/config`, () => {
    return HttpResponse.json({
      success: true,
      data: {
        clickhouse: { defaultUrl: 'http://localhost:8123', defaultUser: 'default', presetUrls: ['http://localhost:8123'] },
        app: { name: 'CHouse UI', version: '2.7.5' },
        features: { aiOptimizer: true, mcpEnabled: true }
      }
    });
  }),

  // Auth
  http.post(`${API_BASE}/rbac/auth/login`, async ({ request }) => {
    const body = await request.json() as { username: string; password: string };
    if (body.username === 'testuser' && body.password === 'testpass') {
      return HttpResponse.json({
        success: true,
        data: {
          accessToken: 'test-access-token',
          refreshToken: 'test-refresh-token',
          expiresIn: 900,
          user: { id: 'user-123', username: 'testuser', email: 'test@example.com', roles: ['viewer'], permissions: ['DB_VIEW'] }
        }
      });
    }
    return HttpResponse.json({ success: false, error: { code: 'INVALID_CREDENTIALS', message: 'Invalid username or password', category: 'authentication' } }, { status: 401 });
  }),

  // Explorer
  http.get(`${API_BASE}/explorer/databases`, () => {
    return HttpResponse.json({ success: true, data: [{ name: 'default', type: 'database', children: [{ name: 'users', type: 'table' }, { name: 'orders', type: 'view' }] }] });
  }),

  http.get(`${API_BASE}/explorer/table/:database/:table`, () => {
    return HttpResponse.json({
      success: true,
      data: {
        database: 'default', table: 'users', engine: 'MergeTree', total_rows: '1000', total_bytes: '102400',
        columns: [{ name: 'id', type: 'UInt64', default_kind: '', default_expression: '', comment: '' }],
        create_table_query: 'CREATE TABLE default.users ...'
      }
    });
  }),

  http.post(`${API_BASE}/explorer/database`, () => {
    return HttpResponse.json({ success: true, data: { message: 'Database created successfully' } });
  }),

  http.delete(`${API_BASE}/explorer/database/:name`, () => {
    return HttpResponse.json({ success: true, data: { message: 'Database dropped successfully' } });
  }),

  // Saved queries
  http.get(`${API_BASE}/saved-queries`, () => {
    return HttpResponse.json({
      success: true,
      data: [{
        id: 'query-1', userId: 'user-123', connectionId: 'conn-1', connectionName: 'Production',
        name: 'User Stats', query: 'SELECT * FROM users', description: 'Get user statistics',
        isPublic: false, createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z'
      }]
    });
  }),

  http.get(`${API_BASE}/saved-queries/connections`, () => {
    return HttpResponse.json({ success: true, data: ['Production', 'Staging'] });
  }),

  http.get(`${API_BASE}/saved-queries/:id`, ({ params }) => {
    return HttpResponse.json({
      success: true,
      data: {
        id: params.id as string, userId: 'user-123', connectionId: 'conn-1', connectionName: 'Production',
        name: 'User Stats', query: 'SELECT * FROM users', description: 'Get user statistics',
        isPublic: false, createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z'
      }
    });
  }),

  http.post(`${API_BASE}/saved-queries`, async ({ request }) => {
    const body = await request.json() as any;
    return HttpResponse.json({ success: true, data: { id: 'new-query-id', userId: 'user-123', ...body, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } });
  }),

  http.put(`${API_BASE}/saved-queries/:id`, async ({ params, request }) => {
    const body = await request.json() as any;
    return HttpResponse.json({ success: true, data: { id: params.id as string, userId: 'user-123', ...body, updatedAt: new Date().toISOString() } });
  }),

  http.delete(`${API_BASE}/saved-queries/:id`, () => {
    return HttpResponse.json({ success: true, data: { message: 'Query deleted successfully' } });
  }),

  // Query history
  http.get(`${API_BASE}/query-history`, () => {
    return HttpResponse.json({ success: true, data: [{
      id: 'history-1', query: 'SELECT 1', connectionId: 'conn-1', connectionName: 'Production',
      executedAt: 1_700_000_000_000, durationMs: 12, rows: 1, status: 'success'
    }] });
  }),

  http.post(`${API_BASE}/query-history`, async ({ request }) => {
    return HttpResponse.json({ success: true, data: await request.json() }, { status: 201 });
  }),

  http.delete(`${API_BASE}/query-history`, () => {
    return HttpResponse.json({ success: true, data: { deleted: true } });
  }),

  http.delete(`${API_BASE}/query-history/:id`, () => {
    return HttpResponse.json({ success: true, data: { deleted: true } });
  }),

  // Query
  http.post(`${API_BASE}/query/table/select`, () => {
    return HttpResponse.json({
      success: true,
      data: { meta: [{ name: 'id', type: 'UInt64' }], data: [{ id: 1 }], statistics: { elapsed: 0.001, rows_read: 1, bytes_read: 100 }, rows: 1 }
    });
  }),

  http.post(`${API_BASE}/query/table/insert`, () => {
    return HttpResponse.json({ success: true, data: { meta: [], data: [], statistics: { elapsed: 0.002, rows_read: 0, bytes_read: 0 }, rows: 1 } });
  }),

  http.get(`${API_BASE}/query/intellisense`, () => {
    return HttpResponse.json({ success: true, data: { columns: [], functions: ['count', 'sum'], keywords: ['SELECT', 'FROM'] } });
  }),

  // Metrics
  http.get(`${API_BASE}/metrics/stats`, () => {
    return HttpResponse.json({
      success: true,
      data: {
        version: '23.8.1', uptime: 86400, databaseCount: 5, tableCount: 20, totalRows: '1000000', totalSize: '10GB',
        memoryUsage: '2GB', cpuLoad: 0.5, activeConnections: 10, activeQueries: 2
      }
    });
  }),

  http.get(`${API_BASE}/metrics/recent-queries`, () => {
    return HttpResponse.json({ success: true, data: [{ query: 'SELECT * FROM users', duration: 0.5, status: 'Success', time: '2024-01-01T00:00:00Z' }] });
  }),

  http.get(`${API_BASE}/metrics/disks`, () => {
    return HttpResponse.json({ success: true, data: [{ name: 'default', path: '/var/lib/clickhouse', free_space: 100000000, total_space: 500000000, used_space: 400000000, used_percent: 80 }] });
  }),

  http.get(`${API_BASE}/metrics/top-tables`, ({ request }) => {
    const url = new URL(request.url);
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '10', 10), 50);
    const data = Array.from({ length: limit }, (_, i) => ({
      database: 'default',
      table: `table_${i + 1}`,
      rows: 1000 * (i + 1),
      bytes_on_disk: 4096 * (i + 1),
      compressed_size: `${4.1 * (i + 1)} KiB`,
      parts_count: 0,
    }));
    return HttpResponse.json({ success: true, data });
  }),

  // Thresholds are the ClickHouse defaults: inserts are delayed from 1,000
  // parts in a partition and rejected from 3,000.
  http.get(`${API_BASE}/metrics/parts-pressure`, () => {
    return HttpResponse.json({
      success: true,
      data: [
        {
          database: 'default',
          table: 'events',
          active_parts: 2500,
          max_parts_in_partition: 2400,
          rows: 1_000_000,
          bytes: 5_000_000,
          merges_running: 1,
          insert_parts_per_min: 12,
          merge_parts_per_min: 5,
          merges_per_min: 1,
          parts_threshold: 3000,
          parts_to_delay_insert: 1000,
          max_avg_part_size_for_too_many_parts: 1_073_741_824,
          avg_part_bytes: 2083,
          state: 'delaying',
          net_parts_per_min: 8,
          eta_minutes: 75,
        },
        {
          database: 'default',
          table: 'calm',
          active_parts: 10,
          max_parts_in_partition: 5,
          rows: 100,
          bytes: 200,
          merges_running: 0,
          insert_parts_per_min: 1,
          merge_parts_per_min: 4,
          merges_per_min: 1,
          parts_threshold: 3000,
          parts_to_delay_insert: 1000,
          max_avg_part_size_for_too_many_parts: 1_073_741_824,
          avg_part_bytes: 20,
          state: 'ok',
          net_parts_per_min: -2,
          eta_minutes: -1,
        },
      ],
    });
  }),

  http.get(`${API_BASE}/metrics/parts-pressure/insert-sizes`, () => {
    return HttpResponse.json({
      success: true,
      data: {
        available: true,
        reason: null,
        hours: 24,
        inserts: 120,
        small: 100,
        medium: 15,
        large: 5,
        median_rows: 40,
        truncated: false,
      },
    });
  }),

  // A single node: views that name the node they read render nothing.
  http.get(`${API_BASE}/metrics/node`, () => {
    return HttpResponse.json({ success: true, data: { host: 'localhost', nodes: 1, cluster: null } });
  }),

  // Fleet: nothing needs attention by default.
  http.get(`${API_BASE}/fleet/briefing`, () => {
    return HttpResponse.json({
      success: true,
      data: { generatedAt: 0, general: [], connections: [], ai: { changedToday: 0, undoable: 0 }, unavailable: [] },
    });
  }),

  http.post(`${API_BASE}/metrics/ddl/simulate`, async ({ request }) => {
    const body = (await request.json().catch(() => ({}))) as { statement?: string };
    const statement = body?.statement ?? '';
    if (!/^\s*ALTER\s+TABLE/i.test(statement)) {
      return HttpResponse.json(
        { success: false, error: 'Only ALTER TABLE … UPDATE/DELETE statements can be simulated.' },
        { status: 400 },
      );
    }
    return HttpResponse.json({
      success: true,
      data: {
        database: 'demo',
        table: 'events',
        kind: 'update',
        where: 'id < 5',
        affected_rows: 159,
        total_rows: 1000,
        parts_to_rewrite: 300,
        bytes_to_rewrite: 5_000_000,
        est_duration_seconds: 1,
        disk_free_bytes: 9_000_000_000,
        disk_sufficient: true,
      },
    });
  }),

  // Live Queries
  http.get(`${API_BASE}/live-queries`, () => {
    return HttpResponse.json({
      success: true,
      data: {
        queries: [
          {
            query_id: 'live-query-1',
            user: 'default',
            query: 'SELECT * FROM system.tables',
            elapsed_seconds: 2,
            read_rows: 10,
            read_bytes: 1024,
            memory_usage: 4096,
            is_initial_query: 1,
            client_name: 'client',
          },
        ],
        connectionId: 'conn1',
        total: 1,
      },
    });
  }),

  http.post(`${API_BASE}/live-queries/kill`, async ({ request }) => {
    const body = await request.json() as { queryId?: string };
    const queryId = body?.queryId ?? 'unknown';
    return HttpResponse.json({
      success: true,
      data: {
        message: 'Query killed successfully.',
        queryId,
      },
    });
  }),

  // AI Chat
  http.get(`${API_BASE}/ai-chat/status`, () => {
    return HttpResponse.json({ success: true, data: { enabled: true } });
  }),

  http.get(`${API_BASE}/ai-chat/threads`, ({ request }) => {
    const url = new URL(request.url);
    const connectionId = url.searchParams.get('connectionId');

    let threads = [
      { id: 'thread-1', userId: 'user-123', title: 'Thread 1', connectionId: 'conn-1', createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z' },
      { id: 'thread-2', userId: 'user-123', title: 'Thread 2', connectionId: 'conn-2', createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z' },
    ];

    if (connectionId) {
      threads = threads.filter(t => t.connectionId === connectionId);
    }

    return HttpResponse.json({ success: true, data: threads });
  }),

  http.post(`${API_BASE}/ai-chat/threads`, async ({ request }) => {
    const body = await request.json() as any;
    return HttpResponse.json({
      success: true,
      data: {
        id: 'new-thread-id',
        userId: 'user-123',
        title: body.title || 'New Thread',
        connectionId: body.connectionId || null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }
    });
  }),

  http.get(`${API_BASE}/ai-chat/threads/:id`, ({ params }) => {
    return HttpResponse.json({
      success: true,
      data: {
        id: params.id as string, userId: 'user-123', title: 'Thread 1', connectionId: 'conn-1',
        createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z',
        messages: [
          { id: 'msg-1', threadId: params.id as string, role: 'user', content: 'Hello', createdAt: '2024-01-01T00:00:00Z' },
          { id: 'msg-2', threadId: params.id as string, role: 'assistant', content: 'Hi there', createdAt: '2024-01-01T00:00:01Z' }
        ]
      }
    });
  }),

  http.patch(`${API_BASE}/ai-chat/threads/:id`, async ({ request, params }) => {
    const body = await request.json() as { title: string };
    return HttpResponse.json({ success: true, data: { id: params.id, title: body.title } });
  }),

  http.delete(`${API_BASE}/ai-chat/threads/:id`, () => {
    return HttpResponse.json({ success: true, data: { message: 'Thread deleted successfully' } });
  }),

  http.get(`${API_BASE}/ai-chat/models`, () => {
    return HttpResponse.json({
      success: true,
      data: [
        { id: 'model-1', name: 'GPT-4', provider: 'openai', isDefault: true },
        { id: 'model-2', name: 'Claude', provider: 'anthropic', isDefault: false },
      ],
    });
  }),

  http.get(`${API_BASE}/ai/models`, () => {
    return HttpResponse.json({
      success: true,
      data: [
        { id: 'model-1', label: 'GPT-4', model: 'gpt-4o', provider: 'OpenAI', isDefault: true },
        { id: 'model-2', label: 'Claude', model: 'claude-sonnet', provider: 'Anthropic', isDefault: false },
      ],
    });
  }),

  http.post(`${API_BASE}/ai-chat/invoke`, async ({ request }) => {
    const body = await request.json() as { threadId: string; message: string };
    if (!body.threadId || !body.message) {
      return HttpResponse.json({ success: false, error: { message: 'threadId and message required' } }, { status: 400 });
    }
    return HttpResponse.json({
      success: true,
      data: {
        content: 'Hello world',
        toolCalls: [{ name: 'list_databases', args: {}, result: ['default'] }],
        chartSpecs: [],
      },
    });
  }),

  // Scheduled Queries (DataOps)
  http.get(`${API_BASE}/scheduled-queries`, () => {
    return HttpResponse.json({
      success: true,
      data: {
        jobs: [
          {
            id: 'sq-1',
            name: 'errors_last_hour',
            connectionId: 'conn-1',
            query: 'SELECT count() FROM errors',
            enabled: true,
            frequency: 'daily',
            outputMode: 'none',
            channelIds: ['ch-1'],
            lastRun: { id: 'run-1', status: 'success', startedAt: 1700000000000 },
          },
        ],
      },
    });
  }),
  http.get(`${API_BASE}/scheduled-queries/overview`, () => {
    return HttpResponse.json({
      success: true,
      data: {
        kpis: {
          totalJobs: 2, enabledJobs: 1, disabledJobs: 1, failing: 0, healthy: 1, neverRun: 1,
          runsLast24h: 3, runsWindow: 3, successRateWindow: 100, avgDurationMs: 1200, materializeJobs: 0, alertingJobs: 1,
        },
        byCadence: { daily: 1, weekly: 0, monthly: 0, cron: 0, manual: 1 },
        byOutputMode: { none: 2, append: 0, replace: 0, upsert: 0 },
        byLastStatus: { success: 1, failing: 0, running: 0, never: 1 },
        upcoming: [{ id: 'sq-1', name: 'errors_last_hour', nextRunAt: 1700000600000 }],
        topFailing: [],
      },
    });
  }),
  http.post(`${API_BASE}/scheduled-queries/preview`, async ({ request }) => {
    const body = (await request.json()) as { query?: string };
    const valid = Boolean(body.query && /select/i.test(body.query));
    return HttpResponse.json({
      success: true,
      data: { readOnly: { ok: valid, error: valid ? undefined : 'not a select', tokens: [] }, nextFireTimes: [1700000000000] },
    });
  }),
  http.post(`${API_BASE}/scheduled-queries/:id/run`, () => {
    return HttpResponse.json({ success: true, data: { run: { id: 'run-2', status: 'success', startedAt: 1700000100000 } } });
  }),
  http.post(`${API_BASE}/scheduled-queries/:id/recovery`, async ({ request }) => {
    const body = await request.json() as { execute?: boolean; rerunChainedHealth?: boolean };
    return HttpResponse.json({
      success: true,
      data: {
        plan: [{ slotAt: 1700000000000, alreadySucceeded: false }],
        runnable: 1,
        warnings: [],
        chainedPromises: [{ id: 'dh-1', name: 'Orders ready', enabled: true }],
        runs: body.execute ? [{ id: 'recovery-1', status: 'success', trigger: 'manual', message: body.rerunChainedHealth ? 'chained' : null }] : undefined,
      },
    });
  }),
  http.post(`${API_BASE}/scheduled-queries/runs/:runId/rerun`, ({ params }) => {
    return HttpResponse.json({ success: true, data: { run: { id: 'rerun-1', status: 'success', trigger: 'manual', slotAt: 1700000000000, message: `rerun of ${params.runId as string}` } } });
  }),
  http.get(`${API_BASE}/scheduled-queries/:id/runs`, () => {
    return HttpResponse.json({
      success: true,
      data: { runs: [{ id: 'run-1', queryId: 'sq-1', status: 'success', trigger: 'scheduled', startedAt: 1700000000000 }] },
    });
  }),
  http.post(`${API_BASE}/scheduled-queries`, async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    return HttpResponse.json({ success: true, data: { id: 'sq-new', ...body, channelIds: body.channelIds ?? [] } }, { status: 201 });
  }),
  http.delete(`${API_BASE}/scheduled-queries/:id`, () => {
    return HttpResponse.json({ success: true, data: { success: true } });
  }),
  http.get(`${API_BASE}/scheduled-queries/:id/lineage`, ({ params }) => {
    return HttpResponse.json({
      success: true,
      data: {
        focusJobId: params.id,
        connectionId: 'conn-1',
        windowDays: 14,
        observedAt: 1700000000000,
        nodes: [
          { id: `job:${params.id}`, kind: 'job', label: 'job', jobId: params.id, outputMode: 'append', focus: true, runCount: 3, lastSeen: 1700000000000 },
          { id: 'table:db.src', kind: 'table', label: 'db.src', database: 'db', table: 'src', columns: ['a', 'b'], produced: false },
          { id: 'table:db.out', kind: 'table', label: 'db.out', database: 'db', table: 'out', columns: ['a'], produced: true },
        ],
        edges: [
          { id: 'read:db.src->x', from: 'table:db.src', to: `job:${params.id}`, kind: 'read', columns: ['a', 'b'] },
          { id: 'write:x->db.out', from: `job:${params.id}`, to: 'table:db.out', kind: 'write', columns: ['a'] },
        ],
      },
    });
  }),

  // Data Health (DataOps)
  http.get(`${API_BASE}/data-health`, () => HttpResponse.json({ success: true, data: { promises: [{
    id: 'dh-1', scheduledQueryId: 'sq-health-1', name: 'Orders ready', description: null, connectionId: 'conn-1',
    sourceType: 'table', databaseName: 'analytics', tableName: 'orders', sourceQuery: null, eventTimeColumn: 'created_at',
    eventTimeType: 'DateTime', eventTimeEncoding: 'native', eventTimeTimezone: null, eventTimeFormat: 'best_effort', rowFilter: null,
    ownerId: 'user-1', criticality: 'critical', timezone: 'Asia/Jakarta', runbookUrl: null, enabled: true, status: 'healthy',
    graceSecs: 900, breachAfter: 1, recoverAfter: 2, retentionDays: 90, schemaSnapshot: null, lastEvaluatedAt: 1700000000000,
    lastHealthyAt: 1700000000000, createdBy: 'user-1', createdAt: 1690000000000, updatedAt: 1700000000000,
    checks: [{ checkKey: 'row_count', name: 'Row volume', type: 'row_count', severity: 'critical', enabled: true, config: { min: 1 } }],
    schedule: { frequency: 'daily', hour: 8, dayOfWeek: 1, dayOfMonth: 1, cronExpr: null, timeoutSecs: 60 }, channelIds: [],
  }] } })),
  http.get(`${API_BASE}/data-health/overview`, () => HttpResponse.json({ success: true, data: { totalPromises: 1, byStatus: { healthy: 1, degraded: 0, unhealthy: 0, unknown: 0, paused: 0 }, openIncidents: 0, unownedCritical: 0, needsAttention: [], coverageGaps: [] } })),
  http.post(`${API_BASE}/data-health/preview`, () => HttpResponse.json({ success: true, data: { compiledSql: 'SELECT count()', metricCheckKeys: ['row_count'], schemaCheckKeys: [], nextFireTimes: [1700000000000], eventTimePreview: null } })),
  http.post(`${API_BASE}/data-health`, async ({ request }) => {
    const body = await request.json() as Record<string, unknown>;
    return HttpResponse.json({ success: true, data: { promise: { id: 'dh-new', status: 'unknown', checks: body.checks, ...body }, initialRun: null } }, { status: 201 });
  }),
  http.patch(`${API_BASE}/data-health/:id`, async ({ params, request }) => {
    const body = await request.json() as Record<string, unknown>;
    return HttpResponse.json({ success: true, data: { id: params.id, status: 'unknown', ...body } });
  }),
  http.delete(`${API_BASE}/data-health/:id`, () => HttpResponse.json({ success: true, data: { success: true } })),
  http.post(`${API_BASE}/data-health/:id/run`, () => HttpResponse.json({ success: true, data: { run: { id: 'dh-run-1', status: 'success', conditionValue: 'healthy', startedAt: 1700000000000 } } })),
  http.post(`${API_BASE}/data-health/:id/backtest`, () => HttpResponse.json({ success: true, data: { slots: [{ slotAt: 1700000000000, state: 'healthy', checks: [] }], summary: { evaluated: 1, healthy: 1, breached: 0, unknown: 0, errors: 0 } } })),
  http.post(`${API_BASE}/data-health/:id/runs/:runId/rerun`, ({ params }) => {
    return HttpResponse.json({ success: true, data: { run: { id: 'dh-rerun-1', status: 'success', conditionValue: 'healthy', slotAt: 1700000000000, message: `rerun of ${params.runId as string}` } } });
  }),
  http.post(`${API_BASE}/data-health/:id/recovery`, async ({ request }) => {
    const body = await request.json() as { execute?: boolean };
    return HttpResponse.json({
      success: true,
      data: {
        plan: [{ slotAt: 1700000000000, hasSamples: true }],
        runnable: 1,
        warnings: [],
        runs: body.execute ? [{ id: 'dh-recovery-1', status: 'success', conditionValue: 'healthy', startedAt: 1700000000000 }] : undefined,
      },
    });
  }),
  http.post(`${API_BASE}/data-health/:id/diagnostics`, () => HttpResponse.json({ success: true, data: { supported: true, rows: [{ id: 1 }], columns: [{ name: 'id', type: 'UInt64' }], slotStart: 1699990000000, slotEnd: 1700000000000 } })),
  http.get(`${API_BASE}/data-health/:id/timeline`, () => HttpResponse.json({ success: true, data: { samples: [], incidents: [], events: [], runs: [] } })),
  http.get(`${API_BASE}/data-health/incidents`, () => HttpResponse.json({ success: true, data: { incidents: [{ id: 'incident-1', promiseId: 'dh-1', status: 'open', severity: 'critical', kind: 'data', summary: 'Rows too low', openedAt: 1700000000000, lastEventAt: 1700000000000 }] } })),
  http.post(`${API_BASE}/data-health/incidents/:id/acknowledge`, ({ params }) => HttpResponse.json({ success: true, data: { incident: { id: params.id, status: 'acknowledged' } } })),
  http.post(`${API_BASE}/data-health/incidents/:id/snooze`, async ({ params, request }) => {
    const body = await request.json() as { until: number };
    return HttpResponse.json({ success: true, data: { incident: { id: params.id, status: 'snoozed', snoozedUntil: body.until } } });
  }),

  // Onboarding
  http.get(`${API_BASE}/rbac/user-preferences/preferences/onboarding`, () => HttpResponse.json({
    progress: {
      formatRevision: 1,
      welcomeSeen: true,
      completedChapterIds: [],
      dismissedChapterIds: [],
      lastStepIndex: 0,
    },
    bootstrapOnboardingPending: false,
    requiresPasswordChange: false,
  })),
  http.patch(`${API_BASE}/rbac/user-preferences/preferences/onboarding`, async ({ request }) => {
    const patch = await request.json() as Record<string, unknown>;
    return HttpResponse.json({
      progress: {
        formatRevision: 1,
        welcomeSeen: typeof patch.welcomeSeen === 'boolean' ? patch.welcomeSeen : true,
        completedChapterIds: Array.isArray(patch.completedChapterIds) ? patch.completedChapterIds : [],
        dismissedChapterIds: Array.isArray(patch.dismissedChapterIds) ? patch.dismissedChapterIds : [],
        lastChapterId: typeof patch.lastChapterId === 'string' ? patch.lastChapterId : undefined,
        lastStepId: typeof patch.lastStepId === 'string' ? patch.lastStepId : undefined,
        lastStepIndex: typeof patch.lastStepIndex === 'number' ? patch.lastStepIndex : 0,
      },
      bootstrapOnboardingPending: false,
      requiresPasswordChange: false,
    });
  }),

  // Default 404
  http.all('*', ({ request }) => {
    console.warn(`Unhandled: ${request.method} ${request.url}`);
    return HttpResponse.json({ success: false, error: { code: 'NOT_FOUND', message: 'Endpoint not found', category: 'unknown' } }, { status: 404 });
  }),
];
