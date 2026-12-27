/**
 * Tests for Query API
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
    detectQueryType,
    executeSelect,
    executeInsert,
    getIntellisenseData,
    exportQueryResult,
} from './query';
import { ApiError } from './client';

describe('Query API', () => {
    describe('detectQueryType', () => {
        it('should detect SELECT queries', () => {
            expect(detectQueryType('SELECT * FROM users')).toBe('select');
            expect(detectQueryType('  select id from users  ')).toBe('select');
        });

        it('should detect WITH clauses as SELECT', () => {
            expect(detectQueryType('WITH cte AS (SELECT 1) SELECT * FROM cte')).toBe('select');
        });

        it('should detect INSERT queries', () => {
            expect(detectQueryType('INSERT INTO users VALUES (1)')).toBe('insert');
        });

        it('should detect UPDATE queries', () => {
            expect(detectQueryType('UPDATE users SET name = "test"')).toBe('update');
        });

        it('should detect DELETE queries', () => {
            expect(detectQueryType('DELETE FROM users WHERE id = 1')).toBe('delete');
        });

        it('should detect CREATE queries', () => {
            expect(detectQueryType('CREATE TABLE users (id UInt64)')).toBe('create');
        });

        it('should detect DROP queries', () => {
            expect(detectQueryType('DROP TABLE users')).toBe('drop');
        });

        it('should detect SHOW queries', () => {
            expect(detectQueryType('SHOW DATABASES')).toBe('show');
        });

        it('should detect DESCRIBE as system query', () => {
            expect(detectQueryType('DESCRIBE users')).toBe('system');
            expect(detectQueryType('DESC users')).toBe('system');
        });
    });

    describe('executeSelect', () => {
        it('should execute SELECT query', async () => {
            const result = await executeSelect('SELECT * FROM users');

            expect(result).toBeDefined();
            expect(result.data).toBeDefined();
            expect(result.meta).toBeDefined();
        });
    });

    describe('executeInsert', () => {
        it('should execute INSERT query', async () => {
            const result = await executeInsert('INSERT INTO users VALUES (1, "test")');

            expect(result).toBeDefined();
            expect(result.rows).toBeGreaterThanOrEqual(0);
        });
    });

    describe('getIntellisenseData', () => {
        it('should fetch intellisense data', async () => {
            const data = await getIntellisenseData();

            expect(data).toBeDefined();
            expect(data.columns).toBeDefined();
            expect(data.functions).toBeDefined();
            expect(data.keywords).toBeDefined();
        });
    });
});

describe('exportQueryResult', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    /** A streamed response whose chunks split frames at awkward places. */
    function streamed(text: string, chunkSize = 7): Response {
        const bytes = new TextEncoder().encode(text);
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                for (let i = 0; i < bytes.length; i += chunkSize) controller.enqueue(bytes.slice(i, i + chunkSize));
                controller.close();
            },
        });
        return new Response(body, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
    }

    const frames = (...items: unknown[]): string => items.map((item) => JSON.stringify(item)).join('\n') + '\n';

    it('writes the file piece by piece and reports a complete download', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(streamed(frames(
            { t: 'd', s: '"id"\r\n"1"\r\n', rows: 1 },
            { t: 'd', s: '"2"\r\n', rows: 2 },
            { t: 'e', rows: 2, bytes: 16, truncated: null, maxRows: 1000000, maxBytes: 524288000 },
        )));
        const written: string[] = [];
        const progress: number[] = [];

        const outcome = await exportQueryResult('SELECT id FROM t', 'csv', async (text) => { written.push(text); }, undefined, (p) => progress.push(p.rows));

        expect(outcome).toEqual({ status: 'complete', rows: 2, bytes: 16 });
        expect(written.join('')).toBe('"id"\r\n"1"\r\n"2"\r\n');
        expect(progress).toEqual([1, 2]);
        const [url, init] = fetchSpy.mock.calls[0];
        expect(String(url)).toContain('/query/export');
        expect(String(url)).not.toContain('token');
        expect(JSON.parse(String(init?.body))).toEqual({ query: 'SELECT id FROM t', format: 'csv' });
    });

    it('reports which cap cut the file short', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(streamed(frames(
            { t: 'd', s: 'x\n', rows: 3 },
            { t: 'e', rows: 3, bytes: 2, truncated: 'rows', maxRows: 3, maxBytes: 100 },
        )));
        const outcome = await exportQueryResult('SELECT 1', 'jsonl', async () => undefined);
        expect(outcome).toEqual({ status: 'truncated', rows: 3, bytes: 2, reason: 'rows', maxRows: 3, maxBytes: 100 });
    });

    it('reports a query error that arrives after part of the file', async () => {
        const written: string[] = [];
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(streamed(frames(
            { t: 'd', s: 'a\n', rows: 1 },
            { t: 'err', message: 'Code: 241. Memory limit exceeded', rows: 1, bytes: 2 },
        )));
        const outcome = await exportQueryResult('SELECT 1', 'tsv', async (text) => { written.push(text); });
        expect(outcome).toEqual({ status: 'failed', rows: 1, bytes: 2, message: 'Code: 241. Memory limit exceeded' });
        expect(written).toEqual(['a\n']);
    });

    it('calls a stream that ends without a last frame a failure', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(streamed(frames({ t: 'd', s: 'a\n', rows: 1 })));
        const outcome = await exportQueryResult('SELECT 1', 'csv', async () => undefined);
        expect(outcome.status).toBe('failed');
        expect(outcome.rows).toBe(1);
    });

    it('throws the refusal when the server denies the statement', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
            JSON.stringify({ success: false, error: { code: 'TABLE_DENIED', message: 'Access denied to secret.t (requires read permission)' } }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
        ));
        const write = vi.fn(async () => undefined);
        const error = await exportQueryResult('SELECT * FROM secret.t', 'csv', write).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ApiError);
        expect(error).toMatchObject({ statusCode: 403, code: 'TABLE_DENIED', message: 'Access denied to secret.t (requires read permission)' });
        expect(write).not.toHaveBeenCalled();
    });

    it('rethrows an abort so the caller can discard the file', async () => {
        const controller = new AbortController();
        const body = new ReadableStream<Uint8Array>({
            start(c) {
                c.enqueue(new TextEncoder().encode(frames({ t: 'd', s: 'a\n', rows: 1 })));
                controller.signal.addEventListener('abort', () => c.error(new DOMException('Aborted', 'AbortError')));
            },
        });
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 200 }));
        const pending = exportQueryResult('SELECT 1', 'csv', async () => { controller.abort(); }, controller.signal);
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    });
});
