/**
 * 1.79.0: obs_usage_rollups gains cpu_seconds, the CPU time of the queries a
 * rollup row counts, so the per-CPU-hour cost rate has something to multiply.
 * Schema only, forward only and idempotent: the column is added only when it
 * is missing. Rows written before this migration keep the default 0; the
 * query_log they came from is not read again, so they carry no CPU cost.
 */

import { sql, type SQL } from 'drizzle-orm';

import { logger } from '../../utils/logger';
import { getDatabaseType, type PostgresDb, type RbacDb, type SqliteDb } from './index';
import { USAGE_CPU_COLUMN } from './observeSchema';
import type { Migration } from './migrations';

type Row = Record<string, unknown>;

async function rows(db: RbacDb, statement: SQL): Promise<Row[]> {
  if (getDatabaseType() === 'sqlite') return (db as SqliteDb).all(statement) as Row[];
  const result = (await (db as PostgresDb).execute(statement)) as unknown;
  if (Array.isArray(result)) return result as Row[];
  return (result as { rows?: Row[] }).rows ?? [];
}

async function exec(db: RbacDb, statement: SQL): Promise<void> {
  if (getDatabaseType() === 'sqlite') (db as SqliteDb).run(statement);
  else await (db as PostgresDb).execute(statement);
}

async function columnExists(db: RbacDb, table: string, column: string): Promise<boolean> {
  if (getDatabaseType() === 'sqlite') {
    const info = await rows(db, sql.raw(`PRAGMA table_info(${table})`));
    return info.some((r) => String(r.name) === column);
  }
  const found = await rows(db, sql`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = ${table} AND column_name = ${column}`);
  return found.length > 0;
}

export const USAGE_COST_MIGRATIONS: Migration[] = [
  {
    version: '1.79.0',
    name: 'observe_usage_cpu_seconds',
    description: 'obs_usage_rollups gains cpu_seconds (NOT NULL DEFAULT 0): the CPU time of the queries each rollup row counts, so usage cost can apply the per-CPU-hour rate. Existing rows keep 0.',
    up: async (db) => {
      const dialect = getDatabaseType() === 'sqlite' ? 'sqlite' : 'postgres';
      if (!(await columnExists(db, USAGE_CPU_COLUMN.table, USAGE_CPU_COLUMN.name))) {
        await exec(db, sql.raw(`ALTER TABLE ${USAGE_CPU_COLUMN.table} ADD COLUMN ${USAGE_CPU_COLUMN.name} ${USAGE_CPU_COLUMN.type(dialect)}`));
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.79.0] Added obs_usage_rollups.cpu_seconds (${dialect})`);
    },
    down: async () => { /* forward-only */ },
  },
];
