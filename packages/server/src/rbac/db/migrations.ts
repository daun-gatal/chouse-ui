/**
 * RBAC Migration Manager
 * 
 * Handles database schema migrations with version tracking.
 * Supports:
 * - Fresh installation (runs all migrations + seed)
 * - Version upgrades (runs only new migrations)
 */

import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { getDatabase, getDatabaseType, getPostgresClient, isSqlite, getSchema, type RbacDb, type SqliteDb, type PostgresDb } from './index';
import { SYSTEM_ROLES } from '../schema/base';
import { hashPassword } from '../services/password';
import { logger } from '../../utils/logger';
import { OBSERVE_MIGRATIONS } from './observeMigrations';
import { COLLECTOR_LOAD_MIGRATIONS } from './collectorLoadMigrations';
import { AI_REGISTRY_MIGRATIONS } from './aiRegistryMigrations';
import { AI_PLATFORM_MIGRATIONS } from './aiPlatformMigrations';
import { AI_ASSISTANT_MIGRATIONS } from './aiAssistantMigrations';
import { NOTIFY_MIGRATIONS } from './notifyMigrations';
import { MCP_OAUTH_MIGRATIONS } from './mcpOAuthMigrations';
import { CONNECTION_IDENTITY_MIGRATIONS } from './connectionIdentityMigrations';
import { USAGE_COST_MIGRATIONS } from './usageCostMigrations';
import { AI_USAGE_MIGRATIONS } from './aiUsageMigrations';
import { DASHBOARDS_MIGRATIONS } from './dashboardsMigrations';
import { DASHBOARDS_V2_MIGRATIONS } from './dashboardsV2Migrations';
import { AI_GUARDRAILS_MIGRATIONS } from './aiGuardrailsMigrations';

// ============================================
// Types
// ============================================

export interface Migration {
  version: string;
  name: string;
  description: string;
  up: (db: RbacDb) => Promise<void>;
  down?: (db: RbacDb) => Promise<void>;
}

export interface MigrationStatus {
  version: string;
  name: string;
  appliedAt: Date;
}

export interface MigrationResult {
  isFirstRun: boolean;
  migrationsApplied: string[];
  currentVersion: string;
  previousVersion: string | null;
}

// ============================================
// Current App Version
// ============================================

export const APP_VERSION = '1.79.0';

// ============================================
// Error Helpers
// Drizzle ORM wraps underlying DB errors inside a DrizzleError where
// the original message is in error.cause.message, not error.message.
// These helpers check both levels so migrations can reliably detect
// duplicate column and unique constraint violations.
// ============================================

function isDuplicateColumnError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { message?: string; cause?: { message?: string } };
  const msg = err.message ?? '';
  const causeMsg = err.cause?.message ?? '';
  return msg.includes('duplicate column') || causeMsg.includes('duplicate column');
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { message?: string; cause?: { message?: string } };
  const msg = err.message ?? '';
  const causeMsg = err.cause?.message ?? '';
  const check = (m: string) => m.includes('UNIQUE') || m.includes('unique');
  return check(msg) || check(causeMsg);
}

/**
 * Rebuild rbac_sso_providers so that client_id / client_secret_encrypted / scopes
 * are nullable. SQLite cannot DROP NOT NULL in place, so we recreate the table once.
 * Idempotent: skips the rebuild if client_id is already nullable. The six SAML
 * columns must already exist on the old table (added by the ADD COLUMN loop) before
 * this runs, because the INSERT ... SELECT copies them across.
 */
async function rebuildSsoProvidersNullable(db: SqliteDb): Promise<void> {
  const info = db.all(sql`SELECT name, "notnull" FROM pragma_table_info('rbac_sso_providers')`) as Array<{ name: string; notnull: number }>;
  const clientId = info.find((c) => c.name === 'client_id');
  if (!clientId || clientId.notnull === 0) return; // already nullable
  db.run(sql`PRAGMA foreign_keys=OFF`);
  db.run(sql`CREATE TABLE rbac_sso_providers__new (
    id TEXT PRIMARY KEY NOT NULL, type TEXT NOT NULL, display_name TEXT NOT NULL,
    issuer TEXT, authorization_endpoint TEXT, token_endpoint TEXT, userinfo_endpoint TEXT,
    client_id TEXT, client_secret_encrypted TEXT, scopes TEXT,
    claim_mapping TEXT, role_mapping_claim TEXT, role_mapping TEXT, auth_params TEXT,
    saml_idp_entity_id TEXT, saml_idp_sso_url TEXT, saml_idp_certificate TEXT,
    saml_sp_entity_id TEXT, saml_nameid_format TEXT, saml_allow_idp_initiated INTEGER,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()), created_by TEXT
  )`);
  db.run(sql`INSERT INTO rbac_sso_providers__new SELECT
    id, type, display_name, issuer, authorization_endpoint, token_endpoint, userinfo_endpoint,
    client_id, client_secret_encrypted, scopes, claim_mapping, role_mapping_claim, role_mapping, auth_params,
    saml_idp_entity_id, saml_idp_sso_url, saml_idp_certificate, saml_sp_entity_id, saml_nameid_format, saml_allow_idp_initiated,
    enabled, created_at, updated_at, created_by FROM rbac_sso_providers`);
  db.run(sql`DROP TABLE rbac_sso_providers`);
  db.run(sql`ALTER TABLE rbac_sso_providers__new RENAME TO rbac_sso_providers`);
  db.run(sql`PRAGMA foreign_keys=ON`);
}

/**
 * Read a legacy on-disk JSON config file for one-time import into the DB during
 * a migration. Returns the raw file contents, or "{}" if the file is missing or
 * unreadable (fresh installs, test runs, containers without the old volume).
 * Never throws — a missing legacy file is the normal case, not an error.
 */
function readLegacyJsonFile(path: string): string {
  try {
    const raw = readFileSync(path, 'utf8');
    JSON.parse(raw); // validate — store "{}" rather than a corrupt blob
    return raw;
  } catch {
    return '{}';
  }
}

// ============================================
// Migration Registry
// ============================================

export const MIGRATIONS: Migration[] = [
  {
    version: '1.0.0',
    name: 'init',
    description: 'Initial RBAC schema - users, roles, permissions, audit logs',
    up: async (db) => {
      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.0.0] Initial schema applied via Drizzle');
    },
  },
  {
    version: '1.1.0',
    name: 'data_access_rules',
    description: 'Add data access rules table for database/table permissions (supports both role and user level rules)',
    up: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_data_access_rules (
            id TEXT PRIMARY KEY,
            role_id TEXT REFERENCES rbac_roles(id) ON DELETE CASCADE,
            user_id TEXT REFERENCES rbac_users(id) ON DELETE CASCADE,
            connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE CASCADE,
            database_pattern TEXT NOT NULL DEFAULT '*',
            table_pattern TEXT NOT NULL DEFAULT '*',
            access_type TEXT NOT NULL DEFAULT 'read',
            is_allowed INTEGER NOT NULL DEFAULT 1,
            priority INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
            created_by TEXT REFERENCES rbac_users(id) ON DELETE SET NULL,
            description TEXT
          )
        `);

        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS data_access_role_idx ON rbac_data_access_rules(role_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS data_access_user_idx ON rbac_data_access_rules(user_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS data_access_conn_idx ON rbac_data_access_rules(connection_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS data_access_pattern_idx ON rbac_data_access_rules(database_pattern, table_pattern)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS data_access_role_conn_idx ON rbac_data_access_rules(role_id, connection_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS data_access_user_conn_idx ON rbac_data_access_rules(user_id, connection_id)`);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_data_access_rules (
            id TEXT PRIMARY KEY,
            role_id TEXT REFERENCES rbac_roles(id) ON DELETE CASCADE,
            user_id TEXT REFERENCES rbac_users(id) ON DELETE CASCADE,
            connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE CASCADE,
            database_pattern VARCHAR(255) NOT NULL DEFAULT '*',
            table_pattern VARCHAR(255) NOT NULL DEFAULT '*',
            access_type VARCHAR(20) NOT NULL DEFAULT 'read',
            is_allowed BOOLEAN NOT NULL DEFAULT true,
            priority INTEGER NOT NULL DEFAULT 0,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            created_by TEXT REFERENCES rbac_users(id) ON DELETE SET NULL,
            description TEXT
          )
        `);

        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS data_access_role_idx ON rbac_data_access_rules(role_id)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS data_access_user_idx ON rbac_data_access_rules(user_id)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS data_access_conn_idx ON rbac_data_access_rules(connection_id)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS data_access_pattern_idx ON rbac_data_access_rules(database_pattern, table_pattern)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS data_access_role_conn_idx ON rbac_data_access_rules(role_id, connection_id)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS data_access_user_conn_idx ON rbac_data_access_rules(user_id, connection_id)`);
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.1.0] Data access rules table created');
    },
    down: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_data_access_rules`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_data_access_rules`);
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.1.0] Data access rules table dropped');
    },
  },
  {
    version: '1.2.0',
    name: 'clickhouse_users_metadata',
    description: 'Add ClickHouse users metadata table to store user configuration (role, cluster, allowed databases/tables)',
    up: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_clickhouse_users_metadata (
            id TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            connection_id TEXT NOT NULL REFERENCES rbac_clickhouse_connections(id) ON DELETE CASCADE,
            role TEXT NOT NULL,
            cluster TEXT,
            host_ip TEXT,
            host_names TEXT,
            allowed_databases TEXT NOT NULL DEFAULT '[]',
            allowed_tables TEXT NOT NULL DEFAULT '[]',
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
            created_by TEXT REFERENCES rbac_users(id) ON DELETE SET NULL,
            UNIQUE(username, connection_id)
          )
        `);

        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS ch_users_meta_username_idx ON rbac_clickhouse_users_metadata(username)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS ch_users_meta_connection_idx ON rbac_clickhouse_users_metadata(connection_id)`);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_clickhouse_users_metadata (
            id TEXT PRIMARY KEY,
            username VARCHAR(255) NOT NULL,
            connection_id TEXT NOT NULL REFERENCES rbac_clickhouse_connections(id) ON DELETE CASCADE,
            role VARCHAR(20) NOT NULL,
            cluster VARCHAR(255),
            host_ip VARCHAR(255),
            host_names VARCHAR(255),
            allowed_databases JSONB NOT NULL DEFAULT '[]',
            allowed_tables JSONB NOT NULL DEFAULT '[]',
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            created_by TEXT REFERENCES rbac_users(id) ON DELETE SET NULL,
            UNIQUE(username, connection_id)
          )
        `);

        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS ch_users_meta_username_idx ON rbac_clickhouse_users_metadata(username)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS ch_users_meta_connection_idx ON rbac_clickhouse_users_metadata(connection_id)`);
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.0] ClickHouse users metadata table created');
    },
    down: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_clickhouse_users_metadata`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_clickhouse_users_metadata`);
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.0] ClickHouse users metadata table dropped');
    },
  },
  {
    version: '1.2.1',
    name: 'add_auth_type_to_metadata',
    description: 'Add auth_type column to ClickHouse users metadata table',
    up: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        // SQLite doesn't support ALTER TABLE ADD COLUMN IF NOT EXISTS, so we check first
        try {
          (db as SqliteDb).run(sql`
            ALTER TABLE rbac_clickhouse_users_metadata 
            ADD COLUMN auth_type TEXT
          `);
          logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.1] Added auth_type column to SQLite metadata table');
        } catch (error: unknown) {
          // Column might already exist, which is fine
          // (Drizzle wraps the underlying error in error.cause, so check both)
          if (isDuplicateColumnError(error)) {
            logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.1] auth_type column already exists, skipping');
          } else {
            throw error;
          }
        }
      } else {
        await (db as PostgresDb).execute(sql`
          ALTER TABLE rbac_clickhouse_users_metadata 
          ADD COLUMN IF NOT EXISTS auth_type VARCHAR(50)
        `);
        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.1] Added auth_type column to PostgreSQL metadata table');
      }
    },
    down: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        // SQLite doesn't support DROP COLUMN easily, would need to recreate table
        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.1] SQLite does not support DROP COLUMN, manual intervention required');
      } else {
        await (db as PostgresDb).execute(sql`
          ALTER TABLE rbac_clickhouse_users_metadata 
          DROP COLUMN IF EXISTS auth_type
        `);
        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.1] Removed auth_type column from PostgreSQL metadata table');
      }
    },
  },
  {
    version: '1.2.2',
    name: 'add_guest_role',
    description: 'Add Guest role with read-only access to all tabs and system tables',
    up: async (db) => {
      // Use the existing seed function which is idempotent
      // It will check if the role exists and only create it if it doesn't
      const { seedRoles, seedPermissions } = await import('../services/seed');

      // First ensure all permissions exist
      const permissionIdMap = await seedPermissions();

      // Then seed roles (which includes GUEST)
      const roleIdMap = await seedRoles(permissionIdMap);

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.2] Ensured Guest role exists with permissions');

      // Create data access rule for GUEST role to allow read access to system tables
      // This ensures guest users can query system tables for metrics and logs.
      // NOTE: written with raw SQL against rbac_data_access_rules (the table created
      // in 1.1.0) rather than the data-access service, so this historical migration
      // keeps replaying correctly even after the service moves to data access policies.
      const guestRoleId = roleIdMap.get(SYSTEM_ROLES.GUEST);
      if (guestRoleId) {
        const dbType = getDatabaseType();
        try {
          if (dbType === 'sqlite') {
            const existing = (db as SqliteDb).all(sql`
              SELECT id FROM rbac_data_access_rules
              WHERE role_id = ${guestRoleId} AND database_pattern = 'system'
                AND table_pattern = '*' AND is_allowed = 1
              LIMIT 1
            `) as Array<{ id: string }>;
            if (existing.length === 0) {
              (db as SqliteDb).run(sql`
                INSERT INTO rbac_data_access_rules
                  (id, role_id, connection_id, database_pattern, table_pattern, access_type, is_allowed, priority, created_at, updated_at, description)
                VALUES
                  (${randomUUID()}, ${guestRoleId}, NULL, 'system', '*', 'read', 1, 100, unixepoch(), unixepoch(), 'Allow GUEST role to read system tables for metrics and logs')
              `);
              logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.2] Created data access rule for system tables');
            } else {
              logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.2] System table access rule already exists');
            }
          } else {
            const res = await (db as PostgresDb).execute(sql`
              SELECT id FROM rbac_data_access_rules
              WHERE role_id = ${guestRoleId} AND database_pattern = 'system'
                AND table_pattern = '*' AND is_allowed = true
              LIMIT 1
            `);
            const rows = Array.isArray(res) ? res : (res as { rows?: unknown[] }).rows ?? [];
            if (rows.length === 0) {
              await (db as PostgresDb).execute(sql`
                INSERT INTO rbac_data_access_rules
                  (id, role_id, connection_id, database_pattern, table_pattern, access_type, is_allowed, priority, created_at, updated_at, description)
                VALUES
                  (${randomUUID()}, ${guestRoleId}, NULL, 'system', '*', 'read', true, 100, NOW(), NOW(), 'Allow GUEST role to read system tables for metrics and logs')
              `);
              logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.2] Created data access rule for system tables');
            } else {
              logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.2] System table access rule already exists');
            }
          }
        } catch (error: unknown) {
          if (isUniqueConstraintError(error)) {
            logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.2] System table access rule already exists');
          } else {
            logger.warn({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.2] Could not create system table access rule:', error);
            // Don't throw - migration should continue even if rule creation fails
          }
        }
      }
    },
    down: async (db) => {
      const dbType = getDatabaseType();
      const roleName = SYSTEM_ROLES.GUEST;

      if (dbType === 'sqlite') {
        // Get role ID
        const roleResult = (db as SqliteDb).all(sql`
          SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
        `) as Array<{ id: string }>;

        if (roleResult.length > 0) {
          const roleId = roleResult[0].id;

          // Remove data access rules for this role
          (db as SqliteDb).run(sql`
            DELETE FROM rbac_data_access_rules WHERE role_id = ${roleId}
          `);

          // Remove role permissions
          (db as SqliteDb).run(sql`
            DELETE FROM rbac_role_permissions WHERE role_id = ${roleId}
          `);

          // Remove the role
          (db as SqliteDb).run(sql`
            DELETE FROM rbac_roles WHERE id = ${roleId}
          `);

          logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.2] Removed Guest role and associated rules');
        }
      } else {
        // PostgreSQL
        const roleResult = await (db as PostgresDb).execute(sql`
          SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
        `) as Array<{ id: string }>;

        if (roleResult.length > 0) {
          const roleId = roleResult[0].id;

          // Remove data access rules for this role
          await (db as PostgresDb).execute(sql`
            DELETE FROM rbac_data_access_rules WHERE role_id = ${roleId}
          `);

          // Remove role permissions
          await (db as PostgresDb).execute(sql`
            DELETE FROM rbac_role_permissions WHERE role_id = ${roleId}
          `);

          // Remove the role
          await (db as PostgresDb).execute(sql`
            DELETE FROM rbac_roles WHERE id = ${roleId}
          `);

          logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.2.2] Removed Guest role and associated rules');
        }
      }
    },
  },
  {
    version: '1.3.0',
    name: 'user_preferences_tables',
    description: 'Add user preferences tables for favorites, recent items, and UI preferences',
    up: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        // User Favorites table
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_user_favorites (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            database TEXT NOT NULL,
            "table" TEXT,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            UNIQUE(user_id, database, "table")
          )
        `);

        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS user_favorites_user_id_idx ON rbac_user_favorites(user_id)`);

        // User Recent Items table
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_user_recent_items (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            database TEXT NOT NULL,
            "table" TEXT,
            accessed_at INTEGER NOT NULL DEFAULT (unixepoch()),
            UNIQUE(user_id, database, "table")
          )
        `);

        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS user_recent_user_id_idx ON rbac_user_recent_items(user_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS user_recent_accessed_at_idx ON rbac_user_recent_items(accessed_at)`);

        // User Preferences table
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_user_preferences (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL UNIQUE REFERENCES rbac_users(id) ON DELETE CASCADE,
            explorer_sort_by TEXT,
            explorer_view_mode TEXT,
            explorer_show_favorites_only INTEGER DEFAULT 0,
            workspace_preferences TEXT,
            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
          )
        `);

        (db as SqliteDb).run(sql`CREATE UNIQUE INDEX IF NOT EXISTS user_preferences_user_id_idx ON rbac_user_preferences(user_id)`);
      } else {
        // User Favorites table
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_user_favorites (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            database VARCHAR(255) NOT NULL,
            "table" VARCHAR(255),
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            UNIQUE(user_id, database, "table")
          )
        `);

        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS user_favorites_user_id_idx ON rbac_user_favorites(user_id)`);

        // User Recent Items table
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_user_recent_items (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            database VARCHAR(255) NOT NULL,
            "table" VARCHAR(255),
            accessed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            UNIQUE(user_id, database, "table")
          )
        `);

        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS user_recent_user_id_idx ON rbac_user_recent_items(user_id)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS user_recent_accessed_at_idx ON rbac_user_recent_items(accessed_at)`);

        // User Preferences table
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_user_preferences (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL UNIQUE REFERENCES rbac_users(id) ON DELETE CASCADE,
            explorer_sort_by VARCHAR(50),
            explorer_view_mode VARCHAR(50),
            explorer_show_favorites_only BOOLEAN DEFAULT false,
            workspace_preferences JSONB,
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          )
        `);

        await (db as PostgresDb).execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS user_preferences_user_id_idx ON rbac_user_preferences(user_id)`);
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.3.0] User preferences tables created');
    },
    down: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_user_preferences`);
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_user_recent_items`);
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_user_favorites`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_user_preferences`);
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_user_recent_items`);
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_user_favorites`);
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.3.0] User preferences tables dropped');
    },
  },
  {
    version: '1.4.0',
    name: 'saved_queries_table',
    description: 'Add saved queries table to store user queries scoped by user and connection (replaces ClickHouse-based storage)',
    up: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_saved_queries (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            connection_id TEXT NOT NULL REFERENCES rbac_clickhouse_connections(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            query TEXT NOT NULL,
            description TEXT,
            is_public INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
          )
        `);

        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS saved_queries_user_idx ON rbac_saved_queries(user_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS saved_queries_conn_idx ON rbac_saved_queries(connection_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS saved_queries_user_conn_idx ON rbac_saved_queries(user_id, connection_id)`);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_saved_queries (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            connection_id TEXT NOT NULL REFERENCES rbac_clickhouse_connections(id) ON DELETE CASCADE,
            name VARCHAR(255) NOT NULL,
            query TEXT NOT NULL,
            description TEXT,
            is_public BOOLEAN NOT NULL DEFAULT false,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          )
        `);

        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS saved_queries_user_idx ON rbac_saved_queries(user_id)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS saved_queries_conn_idx ON rbac_saved_queries(connection_id)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS saved_queries_user_conn_idx ON rbac_saved_queries(user_id, connection_id)`);
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.4.0] Saved queries table created');
    },
    down: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_saved_queries`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_saved_queries`);
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.4.0] Saved queries table dropped');
    },
  },
  {
    version: '1.5.0',
    name: 'saved_queries_shared',
    description: 'Make saved queries shareable across connections - connectionId becomes optional, add connectionName for display',
    up: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        // SQLite doesn't support ALTER COLUMN, so we need to recreate the table
        // First, create a new table with the updated schema
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_saved_queries_new (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE SET NULL,
            connection_name TEXT,
            name TEXT NOT NULL,
            query TEXT NOT NULL,
            description TEXT,
            is_public INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
          )
        `);

        // Copy data from old table to new, joining to get connection names
        (db as SqliteDb).run(sql`
          INSERT INTO rbac_saved_queries_new (id, user_id, connection_id, connection_name, name, query, description, is_public, created_at, updated_at)
          SELECT sq.id, sq.user_id, sq.connection_id, cc.name, sq.name, sq.query, sq.description, sq.is_public, sq.created_at, sq.updated_at
          FROM rbac_saved_queries sq
          LEFT JOIN rbac_clickhouse_connections cc ON sq.connection_id = cc.id
        `);

        // Drop old table
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_saved_queries`);

        // Rename new table
        (db as SqliteDb).run(sql`ALTER TABLE rbac_saved_queries_new RENAME TO rbac_saved_queries`);

        // Recreate indexes
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS saved_queries_user_idx ON rbac_saved_queries(user_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS saved_queries_conn_idx ON rbac_saved_queries(connection_id)`);
      } else {
        // PostgreSQL supports ALTER COLUMN
        // Make connection_id nullable
        await (db as PostgresDb).execute(sql`
          ALTER TABLE rbac_saved_queries 
          ALTER COLUMN connection_id DROP NOT NULL
        `);

        // Add connection_name column
        await (db as PostgresDb).execute(sql`
          ALTER TABLE rbac_saved_queries 
          ADD COLUMN IF NOT EXISTS connection_name VARCHAR(255)
        `);

        // Populate connection_name from existing connections
        await (db as PostgresDb).execute(sql`
          UPDATE rbac_saved_queries sq
          SET connection_name = cc.name
          FROM rbac_clickhouse_connections cc
          WHERE sq.connection_id = cc.id AND sq.connection_name IS NULL
        `);

        // Drop the old composite index
        await (db as PostgresDb).execute(sql`DROP INDEX IF EXISTS saved_queries_user_conn_idx`);
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.5.0] Saved queries table updated to support shared queries across connections');
    },
    down: async (db) => {
      // This migration is not easily reversible as it changes data
      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.5.0] Down migration not supported - connectionId is now optional');
    },
  },
  {
    version: '1.6.0',
    name: 'favorites_recent_connection',
    description: 'Add connection association to favorites and recent items for filtering by connection',
    up: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        // SQLite: Recreate tables with new columns

        // Favorites table
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_user_favorites_new (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE SET NULL,
            connection_name TEXT,
            database TEXT NOT NULL,
            "table" TEXT,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            UNIQUE(user_id, database, "table", connection_id)
          )
        `);

        // Copy data from old favorites table, joining to get connection info
        (db as SqliteDb).run(sql`
          INSERT INTO rbac_user_favorites_new (id, user_id, connection_id, connection_name, database, "table", created_at)
          SELECT id, user_id, NULL, NULL, database, "table", created_at
          FROM rbac_user_favorites
        `);

        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_user_favorites`);
        (db as SqliteDb).run(sql`ALTER TABLE rbac_user_favorites_new RENAME TO rbac_user_favorites`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS user_favorites_user_id_idx ON rbac_user_favorites(user_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS user_favorites_conn_id_idx ON rbac_user_favorites(connection_id)`);

        // Recent items table
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_user_recent_items_new (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE SET NULL,
            connection_name TEXT,
            database TEXT NOT NULL,
            "table" TEXT,
            accessed_at INTEGER NOT NULL DEFAULT (unixepoch()),
            UNIQUE(user_id, database, "table", connection_id)
          )
        `);

        // Copy data from old recent items table
        (db as SqliteDb).run(sql`
          INSERT INTO rbac_user_recent_items_new (id, user_id, connection_id, connection_name, database, "table", accessed_at)
          SELECT id, user_id, NULL, NULL, database, "table", accessed_at
          FROM rbac_user_recent_items
        `);

        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_user_recent_items`);
        (db as SqliteDb).run(sql`ALTER TABLE rbac_user_recent_items_new RENAME TO rbac_user_recent_items`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS user_recent_user_id_idx ON rbac_user_recent_items(user_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS user_recent_conn_id_idx ON rbac_user_recent_items(connection_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS user_recent_accessed_at_idx ON rbac_user_recent_items(accessed_at)`);
      } else {
        // PostgreSQL: Add columns to existing tables

        // Favorites table
        await (db as PostgresDb).execute(sql`
          ALTER TABLE rbac_user_favorites 
          ADD COLUMN IF NOT EXISTS connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE SET NULL
        `);
        await (db as PostgresDb).execute(sql`
          ALTER TABLE rbac_user_favorites 
          ADD COLUMN IF NOT EXISTS connection_name VARCHAR(255)
        `);
        await (db as PostgresDb).execute(sql`
          DROP INDEX IF EXISTS user_favorites_user_db_table_idx
        `);
        await (db as PostgresDb).execute(sql`
          CREATE UNIQUE INDEX IF NOT EXISTS user_favorites_user_db_table_conn_idx 
          ON rbac_user_favorites(user_id, database, "table", connection_id)
        `);
        await (db as PostgresDb).execute(sql`
          CREATE INDEX IF NOT EXISTS user_favorites_conn_id_idx ON rbac_user_favorites(connection_id)
        `);

        // Recent items table
        await (db as PostgresDb).execute(sql`
          ALTER TABLE rbac_user_recent_items 
          ADD COLUMN IF NOT EXISTS connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE SET NULL
        `);
        await (db as PostgresDb).execute(sql`
          ALTER TABLE rbac_user_recent_items 
          ADD COLUMN IF NOT EXISTS connection_name VARCHAR(255)
        `);
        await (db as PostgresDb).execute(sql`
          DROP INDEX IF EXISTS user_recent_user_db_table_idx
        `);
        await (db as PostgresDb).execute(sql`
          CREATE UNIQUE INDEX IF NOT EXISTS user_recent_user_db_table_conn_idx 
          ON rbac_user_recent_items(user_id, database, "table", connection_id)
        `);
        await (db as PostgresDb).execute(sql`
          CREATE INDEX IF NOT EXISTS user_recent_conn_id_idx ON rbac_user_recent_items(connection_id)
        `);
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.6.0] Favorites and recent items tables updated to support connection filtering');
    },
    down: async (db) => {
      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.6.0] Down migration not supported');
    },
  },
  {
    version: '1.7.0',
    name: 'live_query_management_permissions',
    description: 'Add live query management permissions for viewing and killing running queries',
    up: async (db) => {
      // Use the existing seed function which is idempotent
      // It will check if permissions exist and only create them if they don't
      const { seedPermissions, seedRoles } = await import('../services/seed');

      // First ensure all permissions exist (including new ones)
      const permissionIdMap = await seedPermissions();

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.7.0] Live query management permissions created');

      // Get LIVE_QUERIES_VIEW and LIVE_QUERIES_KILL permission IDs
      const liveQueriesViewId = permissionIdMap.get('live_queries:view');
      const liveQueriesKillId = permissionIdMap.get('live_queries:kill');

      if (!liveQueriesViewId || !liveQueriesKillId) {
        logger.error({ module: 'RBAC', phase: 'migration' }, '[Migration 1.7.0] Failed to get live query permission IDs');
        return;
      }

      // Import database functions (use raw SQL to avoid schema/db dialect union type issues)
      const { getDatabaseType } = await import('./index');
      const { SYSTEM_ROLES } = await import('../schema/base');
      const { sql } = await import('drizzle-orm');
      const { randomUUID } = await import('crypto');

      const dbType = getDatabaseType();

      // Get super_admin role ID (live queries permissions are only granted to super_admin by default)
      const rolesToUpdate = [SYSTEM_ROLES.SUPER_ADMIN];

      for (const roleName of rolesToUpdate) {
        let roleResult: Array<{ id: string }>;

        if (dbType === 'sqlite') {
          roleResult = (db as SqliteDb).all(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `) as Array<{ id: string }>;
        } else {
          const rows = await (db as PostgresDb).execute(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `);
          const raw = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
          roleResult = raw as Array<{ id: string }>;
        }

        if (roleResult.length > 0) {
          const roleId = roleResult[0].id;

          for (const permId of [liveQueriesViewId, liveQueriesKillId]) {
            let existing: Array<unknown>;

            if (dbType === 'sqlite') {
              existing = (db as SqliteDb).all(sql`
                SELECT 1 FROM rbac_role_permissions
                WHERE role_id = ${roleId} AND permission_id = ${permId} LIMIT 1
              `);
            } else {
              const rows = await (db as PostgresDb).execute(sql`
                SELECT 1 FROM rbac_role_permissions
                WHERE role_id = ${roleId} AND permission_id = ${permId} LIMIT 1
              `);
              existing = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
            }

            if (existing.length === 0) {
              const id = randomUUID();
              const createdAt = new Date();

              if (dbType === 'sqlite') {
                (db as SqliteDb).run(sql`
                  INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                  VALUES (${id}, ${roleId}, ${permId}, ${Math.floor(createdAt.getTime() / 1000)})
                `);
              } else {
                // Postgres driver expects string/Buffer for bind params, not Date
                await (db as PostgresDb).execute(sql`
                  INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                  VALUES (${id}, ${roleId}, ${permId}, ${createdAt.toISOString()})
                `);
              }
              logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.7.0] Assigned permission ${permId} to role ${roleName}`);
            } else {
              logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.7.0] Permission ${permId} already assigned to role ${roleName}`);
            }
          }
        }
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.7.0] Live query management permissions assigned to super_admin role');
    },
    down: async (db) => {
      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.7.0] Down migration: Removing live query permissions');
      // Permissions will be removed by cascade on role deletion, but we can clean up manually if needed
    },
  },
  {
    version: '1.8.0',
    name: 'connection_management_permissions',
    description: 'Add connection management permissions (connections:view, connections:edit, connections:delete)',
    up: async (db) => {
      // Use the existing seed function which is idempotent
      // It will check if permissions exist and only create them if they don't
      const { seedPermissions } = await import('../services/seed');

      // First ensure all permissions exist (including new ones)
      const permissionIdMap = await seedPermissions();

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.8.0] Connection management permissions created');

      // Get permission IDs
      const connViewId = permissionIdMap.get('connections:view');
      const connEditId = permissionIdMap.get('connections:edit');
      const connDeleteId = permissionIdMap.get('connections:delete');

      if (!connViewId || !connEditId || !connDeleteId) {
        logger.error({ module: 'RBAC', phase: 'migration' }, '[Migration 1.8.0] Failed to get connection permission IDs');
        return;
      }

      // Import database functions (use raw SQL to avoid schema/db dialect union type issues)
      const { getDatabaseType } = await import('./index');
      const { SYSTEM_ROLES } = await import('../schema/base');
      const { sql } = await import('drizzle-orm');
      const { randomUUID } = await import('crypto');

      const dbType = getDatabaseType();

      // Get super_admin role ID (only grant to super_admin by default)
      const rolesToUpdate = [SYSTEM_ROLES.SUPER_ADMIN];

      for (const roleName of rolesToUpdate) {
        let roleResult: Array<{ id: string }>;

        if (dbType === 'sqlite') {
          roleResult = (db as SqliteDb).all(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `) as Array<{ id: string }>;
        } else {
          const rows = await (db as PostgresDb).execute(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `);
          const raw = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
          roleResult = raw as Array<{ id: string }>;
        }

        if (roleResult.length > 0) {
          const roleId = roleResult[0].id;

          for (const permId of [connViewId, connEditId, connDeleteId]) {
            let existing: Array<unknown>;

            if (dbType === 'sqlite') {
              existing = (db as SqliteDb).all(sql`
                SELECT 1 FROM rbac_role_permissions
                WHERE role_id = ${roleId} AND permission_id = ${permId} LIMIT 1
              `);
            } else {
              const rows = await (db as PostgresDb).execute(sql`
                SELECT 1 FROM rbac_role_permissions
                WHERE role_id = ${roleId} AND permission_id = ${permId} LIMIT 1
              `);
              existing = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
            }

            if (existing.length === 0) {
              const id = randomUUID();
              const createdAt = new Date();

              if (dbType === 'sqlite') {
                (db as SqliteDb).run(sql`
                  INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                  VALUES (${id}, ${roleId}, ${permId}, ${Math.floor(createdAt.getTime() / 1000)})
                `);
              } else {
                // Postgres driver expects string/Buffer for bind params, not Date
                await (db as PostgresDb).execute(sql`
                  INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                  VALUES (${id}, ${roleId}, ${permId}, ${createdAt.toISOString()})
                `);
              }
              logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.8.0] Assigned permission ${permId} to role ${roleName}`);
            } else {
              logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.8.0] Permission ${permId} already assigned to role ${roleName}`);
            }
          }
        }
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.8.0] Connection management permissions assigned to super_admin role');
    },
    down: async (db) => {
      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.8.0] Down migration: Connection management permissions will remain (idempotent seed)');
    },
  },
  {
    version: '1.9.0',
    name: 'audit_log_deletion_permission',
    description: 'Add audit log deletion permission (audit:delete)',
    up: async (db) => {
      // Use the existing seed function which is idempotent
      // It will check if permissions exist and only create them if they don't
      const { seedPermissions } = await import('../services/seed');

      // First ensure all permissions exist (including new ones)
      const permissionIdMap = await seedPermissions();

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.9.0] Audit log deletion permission created');

      // Get permission ID
      const auditDeleteId = permissionIdMap.get('audit:delete');

      if (!auditDeleteId) {
        logger.error({ module: 'RBAC', phase: 'migration' }, '[Migration 1.9.0] Failed to get audit delete permission ID');
        return;
      }

      // Import database functions (use raw SQL to avoid schema/db dialect union type issues)
      const { getDatabaseType } = await import('./index');
      const { SYSTEM_ROLES } = await import('../schema/base');
      const { sql } = await import('drizzle-orm');
      const { randomUUID } = await import('crypto');

      const dbType = getDatabaseType();

      // Get super_admin role ID (only grant to super_admin by default)
      const rolesToUpdate = [SYSTEM_ROLES.SUPER_ADMIN];

      for (const roleName of rolesToUpdate) {
        let roleResult: Array<{ id: string }>;

        if (dbType === 'sqlite') {
          roleResult = (db as SqliteDb).all(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `) as Array<{ id: string }>;
        } else {
          const rows = await (db as PostgresDb).execute(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `);
          const raw = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
          roleResult = raw as Array<{ id: string }>;
        }

        if (roleResult.length > 0) {
          const roleId = roleResult[0].id;

          let existing: Array<unknown>;

          if (dbType === 'sqlite') {
            existing = (db as SqliteDb).all(sql`
              SELECT 1 FROM rbac_role_permissions
              WHERE role_id = ${roleId} AND permission_id = ${auditDeleteId} LIMIT 1
            `);
          } else {
            const rows = await (db as PostgresDb).execute(sql`
              SELECT 1 FROM rbac_role_permissions
              WHERE role_id = ${roleId} AND permission_id = ${auditDeleteId} LIMIT 1
            `);
            existing = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
          }

          if (existing.length === 0) {
            const id = randomUUID();
            const createdAt = new Date();

            if (dbType === 'sqlite') {
              (db as SqliteDb).run(sql`
                INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                VALUES (${id}, ${roleId}, ${auditDeleteId}, ${Math.floor(createdAt.getTime() / 1000)})
              `);
            } else {
              // Postgres driver expects string/Buffer for bind params, not Date
              await (db as PostgresDb).execute(sql`
                INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                VALUES (${id}, ${roleId}, ${auditDeleteId}, ${createdAt.toISOString()})
              `);
            }
            logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.9.0] Assigned permission ${auditDeleteId} to role ${roleName}`);
          } else {
            logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.9.0] Permission ${auditDeleteId} already assigned to role ${roleName}`);
          }
        }
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.9.0] Audit log deletion permission assigned to super_admin role');
    },
    down: async (db) => {
      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.9.0] Down migration: Audit log deletion permission will remain (idempotent seed)');
    },
  },
  {
    version: '1.10.0',
    name: 'query_execute_misc_permission',
    description: 'Add query:execute:misc permission for non-DQL/DML/DDL queries (SHOW, DESCRIBE, etc.)',
    up: async (db) => {
      // Use the existing seed function which is idempotent
      const { seedPermissions } = await import('../services/seed');

      // First ensure all permissions exist (including new ones)
      const permissionIdMap = await seedPermissions();

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.10.0] Query execute misc permission created');

      // Get permission ID
      const queryMiscId = permissionIdMap.get('query:execute:misc');

      if (!queryMiscId) {
        logger.error({ module: 'RBAC', phase: 'migration' }, '[Migration 1.10.0] Failed to get query:execute:misc permission ID');
        return;
      }

      // Import database functions
      const { getDatabaseType } = await import('./index');
      const { SYSTEM_ROLES } = await import('../schema/base');
      const { sql } = await import('drizzle-orm');
      const { randomUUID } = await import('crypto');

      const dbType = getDatabaseType();

      // Grant to Super Admin, Admin, Developer, and Analyst (as defined in base.ts)
      const rolesToUpdate = [
        SYSTEM_ROLES.SUPER_ADMIN,
        SYSTEM_ROLES.ADMIN,
        SYSTEM_ROLES.DEVELOPER,
        SYSTEM_ROLES.ANALYST
      ];

      for (const roleName of rolesToUpdate) {
        let roleResult: Array<{ id: string }>;

        if (dbType === 'sqlite') {
          roleResult = (db as SqliteDb).all(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `) as Array<{ id: string }>;
        } else {
          const rows = await (db as PostgresDb).execute(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `);
          const raw = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
          roleResult = raw as Array<{ id: string }>;
        }

        if (roleResult.length > 0) {
          const roleId = roleResult[0].id;

          let existing: Array<unknown>;

          if (dbType === 'sqlite') {
            existing = (db as SqliteDb).all(sql`
              SELECT 1 FROM rbac_role_permissions
              WHERE role_id = ${roleId} AND permission_id = ${queryMiscId} LIMIT 1
            `);
          } else {
            const rows = await (db as PostgresDb).execute(sql`
              SELECT 1 FROM rbac_role_permissions
              WHERE role_id = ${roleId} AND permission_id = ${queryMiscId} LIMIT 1
            `);
            existing = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
          }

          if (existing.length === 0) {
            const id = randomUUID();
            const createdAt = new Date();

            if (dbType === 'sqlite') {
              (db as SqliteDb).run(sql`
                INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                VALUES (${id}, ${roleId}, ${queryMiscId}, ${Math.floor(createdAt.getTime() / 1000)})
              `);
            } else {
              // Postgres driver expects string/Buffer for bind params, not Date
              await (db as PostgresDb).execute(sql`
                INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                VALUES (${id}, ${roleId}, ${queryMiscId}, ${createdAt.toISOString()})
              `);
            }
            logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.10.0] Assigned permission ${queryMiscId} to role ${roleName}`);
          } else {
            logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.10.0] Permission ${queryMiscId} already assigned to role ${roleName}`);
          }
        }
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.10.0] Query execute misc permission assigned to relevant roles');
    },
    down: async (db) => {
      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.10.0] Down migration: Query execute misc permission will remain (idempotent seed)');
    },
  },
  {
    version: '1.10.1',
    name: 'fix_query_execute_misc_permission',
    description: 'Retry assignment of query:execute:misc permission (fix for 1.10.0)',
    up: async (db) => {
      // Use the existing seed function which is idempotent
      const { seedPermissions } = await import('../services/seed');

      // First ensure all permissions exist (including new ones)
      const permissionIdMap = await seedPermissions();

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.10.1] Ensuring query execute misc permission exists');

      // Get permission ID
      const queryMiscId = permissionIdMap.get('query:execute:misc');

      if (!queryMiscId) {
        logger.error({ module: 'RBAC', phase: 'migration' }, '[Migration 1.10.1] Failed to get query:execute:misc permission ID');
        return;
      }

      // Import database functions
      const { getDatabaseType } = await import('./index');
      const { SYSTEM_ROLES } = await import('../schema/base');
      const { sql } = await import('drizzle-orm');
      const { randomUUID } = await import('crypto');

      const dbType = getDatabaseType();

      // Grant to Super Admin, Admin, Developer, and Analyst
      const rolesToUpdate = [
        SYSTEM_ROLES.SUPER_ADMIN,
        SYSTEM_ROLES.ADMIN,
        SYSTEM_ROLES.DEVELOPER,
        SYSTEM_ROLES.ANALYST
      ];

      for (const roleName of rolesToUpdate) {
        let roleResult: Array<{ id: string }>;

        if (dbType === 'sqlite') {
          roleResult = (db as SqliteDb).all(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `) as Array<{ id: string }>;
        } else {
          const rows = await (db as PostgresDb).execute(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `);
          const raw = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
          roleResult = raw as Array<{ id: string }>;
        }

        if (roleResult.length > 0) {
          const roleId = roleResult[0].id;

          let existing: Array<unknown>;

          if (dbType === 'sqlite') {
            existing = (db as SqliteDb).all(sql`
              SELECT 1 FROM rbac_role_permissions
              WHERE role_id = ${roleId} AND permission_id = ${queryMiscId} LIMIT 1
            `);
          } else {
            const rows = await (db as PostgresDb).execute(sql`
              SELECT 1 FROM rbac_role_permissions
              WHERE role_id = ${roleId} AND permission_id = ${queryMiscId} LIMIT 1
            `);
            existing = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
          }

          if (existing.length === 0) {
            const id = randomUUID();
            const createdAt = new Date();

            if (dbType === 'sqlite') {
              (db as SqliteDb).run(sql`
                INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                VALUES (${id}, ${roleId}, ${queryMiscId}, ${Math.floor(createdAt.getTime() / 1000)})
              `);
            } else {
              // Postgres driver expects string/Buffer for bind params, not Date
              await (db as PostgresDb).execute(sql`
                INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                VALUES (${id}, ${roleId}, ${queryMiscId}, ${createdAt.toISOString()})
              `);
            }
            logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.10.1] Assigned permission ${queryMiscId} to role ${roleName}`);
          } else {
            logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.10.1] Permission ${queryMiscId} already assigned to role ${roleName}`);
          }
        }
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.10.1] Query execute misc permission check completed');
    },
    down: async (db) => {
      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.10.1] Down migration: No action needed');
    },
  },
  {
    version: '1.11.0',
    name: 'audit_log_snapshots',
    description: 'Add user snapshot columns to audit logs table',
    up: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        const columns = [
          'username_snapshot',
          'email_snapshot',
          'display_name_snapshot'
        ];

        for (const col of columns) {
          try {
            (db as SqliteDb).run(sql.raw(`
              ALTER TABLE rbac_audit_logs 
              ADD COLUMN ${col} TEXT
            `));
            logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.11.0] Added ${col} column to SQLite audit logs table`);
          } catch (error: unknown) {
            // (Drizzle wraps the underlying error in error.cause, so check both)
            if (isDuplicateColumnError(error)) {
              logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.11.0] ${col} column already exists, skipping`);
            } else {
              throw error;
            }
          }
        }
      } else {
        await (db as PostgresDb).execute(sql`
          ALTER TABLE rbac_audit_logs 
          ADD COLUMN IF NOT EXISTS username_snapshot VARCHAR(100),
          ADD COLUMN IF NOT EXISTS email_snapshot VARCHAR(255),
          ADD COLUMN IF NOT EXISTS display_name_snapshot VARCHAR(255)
        `);
        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.11.0] Added snapshot columns to PostgreSQL audit logs table');
      }
    },
    down: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.11.0] SQLite does not support DROP COLUMN, manual intervention required');
      } else {
        await (db as PostgresDb).execute(sql`
          ALTER TABLE rbac_audit_logs 
          DROP COLUMN IF EXISTS username_snapshot,
          DROP COLUMN IF EXISTS email_snapshot,
          DROP COLUMN IF EXISTS display_name_snapshot
        `);
        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.11.0] Removed snapshot columns from PostgreSQL audit logs table');
      }
    },
  },
  {
    version: '1.12.0',
    name: 'ai_optimize_permission',
    description: 'Add ai:optimize permission and assign to default roles (Admin, Developer, Analyst)',
    up: async (db) => {
      // Use the existing seed function which is idempotent
      const { seedPermissions } = await import('../services/seed');

      // First ensure all permissions exist (including the new ai:optimize)
      const permissionIdMap = await seedPermissions();

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.12.0] AI optimize permission created/updated');

      // Get permission ID
      const aiOptimizeId = permissionIdMap.get('ai:optimize');

      if (!aiOptimizeId) {
        logger.error({ module: 'RBAC', phase: 'migration' }, '[Migration 1.12.0] Failed to get ai:optimize permission ID');
        return;
      }

      // Import database functions
      const { getDatabaseType } = await import('./index');
      const { SYSTEM_ROLES } = await import('../schema/base');
      const { sql } = await import('drizzle-orm');
      const { randomUUID } = await import('crypto');

      const dbType = getDatabaseType();

      // Grant to Super Admin, Admin, Developer, and Analyst
      const rolesToUpdate = [
        SYSTEM_ROLES.SUPER_ADMIN,
        SYSTEM_ROLES.ADMIN,
        SYSTEM_ROLES.DEVELOPER,
        SYSTEM_ROLES.ANALYST
      ];

      for (const roleName of rolesToUpdate) {
        let roleResult: Array<{ id: string }>;

        if (dbType === 'sqlite') {
          roleResult = (db as SqliteDb).all(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `) as Array<{ id: string }>;
        } else {
          const rows = await (db as PostgresDb).execute(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `);
          const raw = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
          roleResult = raw as Array<{ id: string }>;
        }

        if (roleResult.length > 0) {
          const roleId = roleResult[0].id;

          let existing: Array<unknown>;

          if (dbType === 'sqlite') {
            existing = (db as SqliteDb).all(sql`
              SELECT 1 FROM rbac_role_permissions
              WHERE role_id = ${roleId} AND permission_id = ${aiOptimizeId} LIMIT 1
            `);
          } else {
            const rows = await (db as PostgresDb).execute(sql`
              SELECT 1 FROM rbac_role_permissions
              WHERE role_id = ${roleId} AND permission_id = ${aiOptimizeId} LIMIT 1
            `);
            existing = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
          }

          if (existing.length === 0) {
            const id = randomUUID();
            const createdAt = new Date();

            if (dbType === 'sqlite') {
              (db as SqliteDb).run(sql`
                INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                VALUES (${id}, ${roleId}, ${aiOptimizeId}, ${Math.floor(createdAt.getTime() / 1000)})
              `);
            } else {
              // Postgres driver expects string/Buffer for bind params, not Date
              await (db as PostgresDb).execute(sql`
                INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                VALUES (${id}, ${roleId}, ${aiOptimizeId}, ${createdAt.toISOString()})
              `);
            }
            logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.12.0] Assigned permission ${aiOptimizeId} to role ${roleName}`);
          } else {
            logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.12.0] Permission ${aiOptimizeId} already assigned to role ${roleName}`);
          }
        }
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.12.0] AI optimize permission sync completed');
    },
    down: async (db) => {
      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.12.0] Down migration: AI optimization permission will remain (idempotent seed)');
    },
  },
  {
    version: '1.13.0',
    name: 'live_queries_kill_all_permission',
    description: 'Add live_queries:kill_all permission for admin-level kill access. Existing live_queries:kill now means kill own queries only. Fixes privilege escalation where non-admin users could see and kill admin queries.',
    up: async (db) => {
      const { seedPermissions } = await import('../services/seed');

      // Seed all permissions (including new live_queries:kill_all)
      const permissionIdMap = await seedPermissions();

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.13.0] live_queries:kill_all permission created');

      const killAllId = permissionIdMap.get('live_queries:kill_all');

      if (!killAllId) {
        logger.error({ module: 'RBAC', phase: 'migration' }, '[Migration 1.13.0] Failed to get live_queries:kill_all permission ID');
        return;
      }

      const { getDatabaseType } = await import('./index');
      const { SYSTEM_ROLES } = await import('../schema/base');
      const { sql } = await import('drizzle-orm');
      const { randomUUID } = await import('crypto');

      const dbType = getDatabaseType();

      // Grant to Super Admin and Admin (backward compatible — they previously had unrestricted kill)
      const rolesToUpdate = [
        SYSTEM_ROLES.SUPER_ADMIN,
        SYSTEM_ROLES.ADMIN,
      ];

      for (const roleName of rolesToUpdate) {
        let roleResult: Array<{ id: string }>;

        if (dbType === 'sqlite') {
          roleResult = (db as SqliteDb).all(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `) as Array<{ id: string }>;
        } else {
          const rows = await (db as PostgresDb).execute(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `);
          const raw = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
          roleResult = raw as Array<{ id: string }>;
        }

        if (roleResult.length > 0) {
          const roleId = roleResult[0].id;

          let existing: Array<unknown>;

          if (dbType === 'sqlite') {
            existing = (db as SqliteDb).all(sql`
              SELECT 1 FROM rbac_role_permissions
              WHERE role_id = ${roleId} AND permission_id = ${killAllId} LIMIT 1
            `);
          } else {
            const rows = await (db as PostgresDb).execute(sql`
              SELECT 1 FROM rbac_role_permissions
              WHERE role_id = ${roleId} AND permission_id = ${killAllId} LIMIT 1
            `);
            existing = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
          }

          if (existing.length === 0) {
            const id = randomUUID();
            const createdAt = new Date();

            if (dbType === 'sqlite') {
              (db as SqliteDb).run(sql`
                INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                VALUES (${id}, ${roleId}, ${killAllId}, ${Math.floor(createdAt.getTime() / 1000)})
              `);
            } else {
              await (db as PostgresDb).execute(sql`
                INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                VALUES (${id}, ${roleId}, ${killAllId}, ${createdAt.toISOString()})
              `);
            }
            logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.13.0] Assigned permission ${killAllId} to role ${roleName}`);
          } else {
            logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.13.0] Permission ${killAllId} already assigned to role ${roleName}`);
          }
        }
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.13.0] live_queries:kill_all permission assigned to super_admin and admin roles');
    },
    down: async (db) => {
      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.13.0] Down migration: live_queries:kill_all permission will remain (idempotent seed)');
    },
  },
  {
    version: '1.14.0',
    name: 'ai_chat_tables_and_permission',
    description: 'Add AI chat tables (threads, messages) and ai:chat permission for the AI assistant feature',
    up: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');

      const dbType = getDatabaseType();

      // Create AI chat threads table
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_ai_chat_threads (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            title TEXT,
            connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE SET NULL,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS ai_chat_threads_user_id_idx ON rbac_ai_chat_threads(user_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS ai_chat_threads_conn_id_idx ON rbac_ai_chat_threads(connection_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS ai_chat_threads_updated_at_idx ON rbac_ai_chat_threads(updated_at)`);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_ai_chat_threads (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            title TEXT,
            connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS ai_chat_threads_user_id_idx ON rbac_ai_chat_threads(user_id)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS ai_chat_threads_conn_id_idx ON rbac_ai_chat_threads(connection_id)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS ai_chat_threads_updated_at_idx ON rbac_ai_chat_threads(updated_at)`);
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.14.0] Created rbac_ai_chat_threads table');

      // Create AI chat messages table
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_ai_chat_messages (
            id TEXT PRIMARY KEY NOT NULL,
            thread_id TEXT NOT NULL REFERENCES rbac_ai_chat_threads(id) ON DELETE CASCADE,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            tool_calls TEXT,
            created_at INTEGER NOT NULL DEFAULT (unixepoch())
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS ai_chat_messages_thread_id_idx ON rbac_ai_chat_messages(thread_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS ai_chat_messages_created_at_idx ON rbac_ai_chat_messages(created_at)`);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_ai_chat_messages (
            id TEXT PRIMARY KEY NOT NULL,
            thread_id TEXT NOT NULL REFERENCES rbac_ai_chat_threads(id) ON DELETE CASCADE,
            role VARCHAR(20) NOT NULL,
            content TEXT NOT NULL,
            tool_calls JSONB,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS ai_chat_messages_thread_id_idx ON rbac_ai_chat_messages(thread_id)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS ai_chat_messages_created_at_idx ON rbac_ai_chat_messages(created_at)`);
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.14.0] Created rbac_ai_chat_messages table');

      // Seed ai:chat permission and assign to roles
      const { seedPermissions } = await import('../services/seed');
      const permissionIdMap = await seedPermissions();

      const aiChatId = permissionIdMap.get('ai:chat');

      if (!aiChatId) {
        logger.error({ module: 'RBAC', phase: 'migration' }, '[Migration 1.14.0] Failed to get ai:chat permission ID');
        return;
      }

      const { SYSTEM_ROLES } = await import('../schema/base');
      const { randomUUID } = await import('crypto');

      const rolesToUpdate = [
        SYSTEM_ROLES.SUPER_ADMIN,
        SYSTEM_ROLES.ADMIN,
        SYSTEM_ROLES.DEVELOPER,
        SYSTEM_ROLES.ANALYST
      ];

      for (const roleName of rolesToUpdate) {
        let roleResult: Array<{ id: string }>;

        if (dbType === 'sqlite') {
          roleResult = (db as SqliteDb).all(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `) as Array<{ id: string }>;
        } else {
          const rows = await (db as PostgresDb).execute(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `);
          const raw = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
          roleResult = raw as Array<{ id: string }>;
        }

        if (roleResult.length > 0) {
          const roleId = roleResult[0].id;

          let existing: Array<unknown>;

          if (dbType === 'sqlite') {
            existing = (db as SqliteDb).all(sql`
              SELECT 1 FROM rbac_role_permissions
              WHERE role_id = ${roleId} AND permission_id = ${aiChatId} LIMIT 1
            `);
          } else {
            const rows = await (db as PostgresDb).execute(sql`
              SELECT 1 FROM rbac_role_permissions
              WHERE role_id = ${roleId} AND permission_id = ${aiChatId} LIMIT 1
            `);
            existing = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
          }

          if (existing.length === 0) {
            const id = randomUUID();
            const createdAt = new Date();

            if (dbType === 'sqlite') {
              (db as SqliteDb).run(sql`
                INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                VALUES (${id}, ${roleId}, ${aiChatId}, ${Math.floor(createdAt.getTime() / 1000)})
              `);
            } else {
              await (db as PostgresDb).execute(sql`
                INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                VALUES (${id}, ${roleId}, ${aiChatId}, ${createdAt.toISOString()})
              `);
            }
            logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.14.0] Assigned ai:chat permission to role ${roleName}`);
          } else {
            logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.14.0] ai:chat permission already assigned to role ${roleName}`);
          }
        }
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.14.0] AI chat tables and permission setup completed');
    },
    down: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_ai_chat_messages`);
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_ai_chat_threads`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_ai_chat_messages`);
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_ai_chat_threads`);
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.14.0] Dropped AI chat tables');
    },
  },
  {
    version: '1.15.0',
    name: 'add_chart_spec_to_messages',
    description: 'Add chart_spec column to AI chat messages to persist chart metadata',
    up: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        try {
          (db as SqliteDb).run(sql`
            ALTER TABLE rbac_ai_chat_messages ADD COLUMN chart_spec TEXT
          `);
          logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.15.0] Added chart_spec column to SQLite rbac_ai_chat_messages table');
        } catch (error: unknown) {
          // (Drizzle wraps the underlying error in error.cause, so check both)
          if (!isDuplicateColumnError(error)) throw error;
          logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.15.0] chart_spec column already exists, skipping');
        }
      } else {
        await (db as PostgresDb).execute(sql`
          ALTER TABLE rbac_ai_chat_messages ADD COLUMN IF NOT EXISTS chart_spec JSONB
        `);
        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.15.0] Added chart_spec column to PostgreSQL rbac_ai_chat_messages table');
      }
    },
    down: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.15.0] SQLite does not support DROP COLUMN easily, manual intervention required');
      } else {
        await (db as PostgresDb).execute(sql`
          ALTER TABLE rbac_ai_chat_messages DROP COLUMN IF EXISTS chart_spec
        `);
        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.15.0] Dropped chart_spec column from PostgreSQL rbac_ai_chat_messages table');
      }
    },
  },
  {
    version: '1.16.0',
    name: 'ai_models_tables',
    description: 'Add AI Models normalized tables to store providers, models, and configurations',
    up: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        // AI Providers
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_ai_providers (
            id TEXT PRIMARY KEY NOT NULL,
            name TEXT NOT NULL,
            provider_type TEXT NOT NULL,
            base_url TEXT,
            api_key_encrypted TEXT,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
          )
        `);
        // AI Models
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_ai_models (
            id TEXT PRIMARY KEY NOT NULL,
            provider_id TEXT NOT NULL REFERENCES rbac_ai_providers(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            model_id TEXT NOT NULL,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS ai_models_provider_id_idx ON rbac_ai_models(provider_id)`);
        // AI Configs
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_ai_configs (
            id TEXT PRIMARY KEY NOT NULL,
            model_id TEXT NOT NULL REFERENCES rbac_ai_models(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            is_active INTEGER NOT NULL DEFAULT 1,
            is_default INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
            created_by TEXT REFERENCES rbac_users(id) ON DELETE SET NULL
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS ai_configs_model_id_idx ON rbac_ai_configs(model_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS ai_configs_is_active_idx ON rbac_ai_configs(is_active)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS ai_configs_is_default_idx ON rbac_ai_configs(is_default)`);
      } else {
        // AI Providers
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_ai_providers (
            id TEXT PRIMARY KEY NOT NULL,
            name VARCHAR(255) NOT NULL,
            provider_type VARCHAR(255) NOT NULL,
            base_url TEXT,
            api_key_encrypted TEXT,
            is_active BOOLEAN NOT NULL DEFAULT true,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          )
        `);
        // AI Models
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_ai_models (
            id TEXT PRIMARY KEY NOT NULL,
            provider_id TEXT NOT NULL REFERENCES rbac_ai_providers(id) ON DELETE CASCADE,
            name VARCHAR(255) NOT NULL,
            model_id VARCHAR(255) NOT NULL,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS ai_models_provider_id_idx ON rbac_ai_models(provider_id)`);
        // AI Configs
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_ai_configs (
            id TEXT PRIMARY KEY NOT NULL,
            model_id TEXT NOT NULL REFERENCES rbac_ai_models(id) ON DELETE CASCADE,
            name VARCHAR(255) NOT NULL,
            is_active BOOLEAN NOT NULL DEFAULT true,
            is_default BOOLEAN NOT NULL DEFAULT false,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            created_by TEXT REFERENCES rbac_users(id) ON DELETE SET NULL
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS ai_configs_model_id_idx ON rbac_ai_configs(model_id)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS ai_configs_is_active_idx ON rbac_ai_configs(is_active)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS ai_configs_is_default_idx ON rbac_ai_configs(is_default)`);
      }

      const { seedPermissions, seedRoles } = await import('../services/seed');
      const permissionIdMap = await seedPermissions();
      await seedRoles(permissionIdMap);

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.16.0] Added ai models normalized tables and permissions');
    },
    down: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_ai_configs`);
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_ai_models`);
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_ai_providers`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_ai_configs`);
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_ai_models`);
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_ai_providers`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.16.0] Dropped ai models normalized tables');
    },
  },
  {
    version: '1.16.1',
    name: 'ai_models_admin_permissions',
    description: 'Seed AI Models permissions and assign to Admin roles',
    up: async (db) => {
      const { seedPermissions } = await import('../services/seed');

      const permissionIdMap = await seedPermissions();

      const aiViewId = permissionIdMap.get('ai_models:view');
      const aiCreateId = permissionIdMap.get('ai_models:create');
      const aiUpdateId = permissionIdMap.get('ai_models:update');
      const aiDeleteId = permissionIdMap.get('ai_models:delete');

      if (!aiViewId || !aiCreateId || !aiUpdateId || !aiDeleteId) {
        logger.error({ module: 'RBAC', phase: 'migration' }, '[Migration 1.16.1] Failed to get AI Models permission IDs');
        return;
      }

      const { getDatabaseType } = await import('./index');
      const { SYSTEM_ROLES } = await import('../schema/base');
      const { sql } = await import('drizzle-orm');
      const { randomUUID } = await import('crypto');

      const dbType = getDatabaseType();

      // Grant to both super_admin and admin
      const rolesToUpdate = [SYSTEM_ROLES.SUPER_ADMIN, SYSTEM_ROLES.ADMIN];

      for (const roleName of rolesToUpdate) {
        let roleResult: Array<{ id: string }>;

        if (dbType === 'sqlite') {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          roleResult = (db as any).all(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `) as Array<{ id: string }>;
        } else {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const rows = await (db as any).execute(sql`
            SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1
          `);
          const raw = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
          roleResult = raw as Array<{ id: string }>;
        }

        if (roleResult.length > 0) {
          const roleId = roleResult[0].id;

          for (const permId of [aiViewId, aiCreateId, aiUpdateId, aiDeleteId]) {
            let existing: Array<unknown>;

            if (dbType === 'sqlite') {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              existing = (db as any).all(sql`
                SELECT 1 FROM rbac_role_permissions
                WHERE role_id = ${roleId} AND permission_id = ${permId} LIMIT 1
              `);
            } else {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const rows = await (db as any).execute(sql`
                SELECT 1 FROM rbac_role_permissions
                WHERE role_id = ${roleId} AND permission_id = ${permId} LIMIT 1
              `);
              existing = Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? [];
            }

            if (existing.length === 0) {
              const id = randomUUID();
              const createdAt = new Date();

              if (dbType === 'sqlite') {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                (db as any).run(sql`
                  INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                  VALUES (${id}, ${roleId}, ${permId}, ${Math.floor(createdAt.getTime() / 1000)})
                `);
              } else {
                // Postgres driver expects string/Buffer for bind params, not Date
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                await (db as any).execute(sql`
                  INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                  VALUES (${id}, ${roleId}, ${permId}, ${createdAt.toISOString()})
                `);
              }
              logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.16.1] Assigned permission ${permId} to role ${roleName}`);
            }
          }
        }
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.16.1] Seeded AI Models permissions to Admin roles');
    },
    down: async (db) => {
      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.16.1] Down migration: AI Models permissions will remain (idempotent seed)');
    },
  },
  {
    version: '1.16.2',
    name: 'add_provider_type_column',
    description: 'Add provider_type column to rbac_ai_providers table to separate provider type from display name',
    up: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const { PROVIDER_TYPES, isValidProviderType } = await import('../constants/aiProviders');

      const dbType = getDatabaseType();

      try {
        // Step 1: Check if provider_type column already exists
        let columnExists = false;
        let isNotNull = false;

        if (dbType === 'sqlite') {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const tableInfo = (db as any).all(sql`
            PRAGMA table_info(rbac_ai_providers)
          `) as Array<{ name: string; notnull: number }>;
          const providerTypeCol = tableInfo.find(col => col.name === 'provider_type');
          columnExists = !!providerTypeCol;
          isNotNull = providerTypeCol?.notnull === 1;
        } else {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const result = await (db as any).execute(sql`
            SELECT column_name, is_nullable 
            FROM information_schema.columns 
            WHERE table_name = 'rbac_ai_providers' AND column_name = 'provider_type'
          `);
          const rows = Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? [];
          columnExists = rows.length > 0;
          if (rows.length > 0) {
            const row = rows[0] as { is_nullable: string };
            isNotNull = row.is_nullable === 'NO';
          }
        }

        // Step 2: Add provider_type column as nullable (only if it doesn't exist)
        if (!columnExists) {
          if (dbType === 'sqlite') {
            // SQLite doesn't support ALTER TABLE ADD COLUMN with NOT NULL directly
            // We'll add it as nullable first, then update, then make it NOT NULL via table recreation
            (db as SqliteDb).run(sql`
              ALTER TABLE rbac_ai_providers ADD COLUMN provider_type TEXT
            `);
          } else {
            await (db as PostgresDb).execute(sql`
              ALTER TABLE rbac_ai_providers ADD COLUMN provider_type VARCHAR(255)
            `);
          }
          logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.16.2] Added provider_type column (nullable)');
        } else {
          logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.16.2] provider_type column already exists, skipping add');
        }

        // Step 2: Copy name values to provider_type for all existing records
        if (dbType === 'sqlite') {
          (db as SqliteDb).run(sql`
            UPDATE rbac_ai_providers SET provider_type = name WHERE provider_type IS NULL
          `);
        } else {
          await (db as PostgresDb).execute(sql`
            UPDATE rbac_ai_providers SET provider_type = name WHERE provider_type IS NULL
          `);
        }

        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.16.2] Copied name values to provider_type');

        // Step 3: Validate all provider_type values are valid (skip if column was just created and table is empty)
        let invalidProviders: Array<{ id: string; name: string; provider_type: string }> = [];

        if (dbType === 'sqlite') {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const rows = (db as any).all(sql`
            SELECT id, name, provider_type FROM rbac_ai_providers WHERE provider_type IS NOT NULL
          `) as Array<{ id: string; name: string; provider_type: string }>;
          invalidProviders = rows.filter(row => !isValidProviderType(row.provider_type));
        } else {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const result = await (db as any).execute(sql`
            SELECT id, name, provider_type FROM rbac_ai_providers WHERE provider_type IS NOT NULL
          `);
          const rows = Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? [];
          invalidProviders = (rows as Array<{ id: string; name: string; provider_type: string }>).filter(
            row => !isValidProviderType(row.provider_type)
          );
        }

        if (invalidProviders.length > 0) {
          const invalidList = invalidProviders.map(p => `id=${p.id}, name=${p.name}, provider_type=${p.provider_type}`).join('; ');
          throw new Error(
            `[Migration 1.16.2] Found ${invalidProviders.length} providers with invalid provider_type values: ${invalidList}. ` +
            `Valid types are: ${PROVIDER_TYPES.join(', ')}`
          );
        }

        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.16.2] Validated all provider_type values');

        // Step 4: Make provider_type NOT NULL (only if it's currently nullable)
        if (!isNotNull) {
          // For SQLite, we need to recreate the table since it doesn't support ALTER COLUMN
          if (dbType === 'sqlite') {
            // Create new table with NOT NULL constraint
            (db as SqliteDb).run(sql`
              CREATE TABLE rbac_ai_providers_new (
                id TEXT PRIMARY KEY NOT NULL,
                name TEXT NOT NULL,
                provider_type TEXT NOT NULL,
                base_url TEXT,
                api_key_encrypted TEXT,
                is_active INTEGER NOT NULL DEFAULT 1,
                created_at INTEGER NOT NULL DEFAULT (unixepoch()),
                updated_at INTEGER NOT NULL DEFAULT (unixepoch())
              )
            `);

            // Copy data
            (db as SqliteDb).run(sql`
              INSERT INTO rbac_ai_providers_new 
              SELECT id, name, provider_type, base_url, api_key_encrypted, is_active, created_at, updated_at
              FROM rbac_ai_providers
            `);

            // Drop old table
            (db as SqliteDb).run(sql`DROP TABLE rbac_ai_providers`);

            // Rename new table
            (db as SqliteDb).run(sql`ALTER TABLE rbac_ai_providers_new RENAME TO rbac_ai_providers`);
          } else {
            // PostgreSQL supports ALTER COLUMN SET NOT NULL directly
            await (db as PostgresDb).execute(sql`
              ALTER TABLE rbac_ai_providers ALTER COLUMN provider_type SET NOT NULL
            `);
          }
          logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.16.2] Made provider_type NOT NULL');
        } else {
          logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.16.2] provider_type column already has NOT NULL constraint, skipping');
        }
        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.16.2] Successfully added provider_type column');
      } catch (error) {
        logger.error({ module: 'RBAC', phase: 'migration', err: error instanceof Error ? error.message : String(error) }, '[Migration 1.16.2] Error during migration');
        throw error;
      }
    },
    down: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');

      const dbType = getDatabaseType();

      try {
        if (dbType === 'sqlite') {
          // SQLite doesn't support DROP COLUMN directly, need to recreate table
          (db as SqliteDb).run(sql`
            CREATE TABLE rbac_ai_providers_new (
              id TEXT PRIMARY KEY NOT NULL,
              name TEXT NOT NULL,
              base_url TEXT,
              api_key_encrypted TEXT,
              is_active INTEGER NOT NULL DEFAULT 1,
              created_at INTEGER NOT NULL DEFAULT (unixepoch()),
              updated_at INTEGER NOT NULL DEFAULT (unixepoch())
            )
          `);

          (db as SqliteDb).run(sql`
            INSERT INTO rbac_ai_providers_new 
            SELECT id, name, base_url, api_key_encrypted, is_active, created_at, updated_at
            FROM rbac_ai_providers
          `);

          (db as SqliteDb).run(sql`DROP TABLE rbac_ai_providers`);
          (db as SqliteDb).run(sql`ALTER TABLE rbac_ai_providers_new RENAME TO rbac_ai_providers`);
        } else {
          await (db as PostgresDb).execute(sql`
            ALTER TABLE rbac_ai_providers DROP COLUMN provider_type
          `);
        }

        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.16.2] Rolled back: Removed provider_type column');
      } catch (error) {
        logger.error({ module: 'RBAC', phase: 'migration', err: error instanceof Error ? error.message : String(error) }, '[Migration 1.16.2] Error during rollback');
        throw error;
      }
    },
  },
  {
    version: '1.17.0',
    name: 'audit_log_client_info',
    description: 'Add client info columns (browser, browser_version, os, os_version, device_type, language, country) to audit logs table for enriched audit data',
    up: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');

      const dbType = getDatabaseType();

      const columns = [
        { name: 'browser', sqliteType: 'TEXT', pgType: 'VARCHAR(100)' },
        { name: 'browser_version', sqliteType: 'TEXT', pgType: 'VARCHAR(50)' },
        { name: 'os', sqliteType: 'TEXT', pgType: 'VARCHAR(100)' },
        { name: 'os_version', sqliteType: 'TEXT', pgType: 'VARCHAR(50)' },
        { name: 'device_type', sqliteType: 'TEXT', pgType: 'VARCHAR(20)' },
        { name: 'language', sqliteType: 'TEXT', pgType: 'VARCHAR(20)' },
        { name: 'country', sqliteType: 'TEXT', pgType: 'VARCHAR(10)' },
      ];

      for (const col of columns) {
        if (dbType === 'sqlite') {
          try {
            (db as SqliteDb).run(sql.raw(`ALTER TABLE rbac_audit_logs ADD COLUMN ${col.name} ${col.sqliteType}`));
            logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.17.0] Added ${col.name} column (SQLite)`);
          } catch (error: unknown) {
            // (Drizzle wraps the underlying error in error.cause, so check both)
            if (isDuplicateColumnError(error)) {
              logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.17.0] ${col.name} column already exists, skipping`);
            } else {
              throw error;
            }
          }
        } else {
          await (db as PostgresDb).execute(
            sql.raw(`ALTER TABLE rbac_audit_logs ADD COLUMN IF NOT EXISTS ${col.name} ${col.pgType}`)
          );
          logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.17.0] Added ${col.name} column (PostgreSQL)`);
        }
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.17.0] Successfully added client info columns to audit logs');
    },
    down: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');

      const dbType = getDatabaseType();
      const columns = ['browser', 'browser_version', 'os', 'os_version', 'device_type', 'language', 'country'];

      if (dbType === 'sqlite') {
        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.17.0] SQLite does not support DROP COLUMN easily, manual intervention may be required');
      } else {
        for (const col of columns) {
          await (db as PostgresDb).execute(
            sql.raw(`ALTER TABLE rbac_audit_logs DROP COLUMN IF EXISTS ${col}`)
          );
        }
        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.17.0] Removed client info columns from audit logs (PostgreSQL)');
      }
    },
  },
  {
    version: '1.17.1',
    name: 'audit_log_enriched_geo_device',
    description: 'Add enriched geo columns (timezone, city, country_region) and device columns (device_model, architecture) to audit logs for deeper client context',
    up: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');

      const dbType = getDatabaseType();

      const columns = [
        { name: 'timezone',       sqliteType: 'TEXT', pgType: 'VARCHAR(100)' },
        { name: 'city',           sqliteType: 'TEXT', pgType: 'VARCHAR(100)' },
        { name: 'country_region', sqliteType: 'TEXT', pgType: 'VARCHAR(10)'  },
        { name: 'device_model',   sqliteType: 'TEXT', pgType: 'VARCHAR(150)' },
        { name: 'architecture',   sqliteType: 'TEXT', pgType: 'VARCHAR(30)'  },
      ];

      for (const col of columns) {
        if (dbType === 'sqlite') {
          try {
            (db as SqliteDb).run(sql.raw(`ALTER TABLE rbac_audit_logs ADD COLUMN ${col.name} ${col.sqliteType}`));
            logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.17.1] Added ${col.name} column (SQLite)`);
          } catch (error: unknown) {
            // (Drizzle wraps the underlying error in error.cause, so check both)
            if (isDuplicateColumnError(error)) {
              logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.17.1] ${col.name} column already exists, skipping`);
            } else {
              throw error;
            }
          }
        } else {
          await (db as PostgresDb).execute(
            sql.raw(`ALTER TABLE rbac_audit_logs ADD COLUMN IF NOT EXISTS ${col.name} ${col.pgType}`)
          );
          logger.info({ module: 'RBAC', phase: 'migration' },`[Migration 1.17.1] Added ${col.name} column (PostgreSQL)`);
        }
      }

      logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.17.1] Successfully added enriched geo and device columns to audit logs');
    },
    down: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');

      const dbType = getDatabaseType();
      const columns = ['timezone', 'city', 'country_region', 'device_model', 'architecture'];

      if (dbType === 'sqlite') {
        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.17.1] SQLite does not support DROP COLUMN easily, manual intervention may be required');
      } else {
        for (const col of columns) {
          await (db as PostgresDb).execute(
            sql.raw(`ALTER TABLE rbac_audit_logs DROP COLUMN IF EXISTS ${col}`)
          );
        }
        logger.info({ module: 'RBAC', phase: 'migration' },'[Migration 1.17.1] Removed enriched geo and device columns from audit logs (PostgreSQL)');
      }
    },
  },
  {
    version: '1.18.0',
    name: 'fleet_snapshots_table',
    description: 'M2 — fleet snapshot cache: backend poller writes per-cluster metric snapshots here on a schedule so the /fleet page reads from one fast endpoint instead of N browsers × M metrics hitting every cluster live',
    up: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS fleet_snapshots (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            connection_id TEXT    NOT NULL,
            captured_at   INTEGER NOT NULL,
            metric        TEXT    NOT NULL,
            payload       TEXT    NOT NULL,
            error         TEXT,
            FOREIGN KEY (connection_id) REFERENCES rbac_clickhouse_connections(id) ON DELETE CASCADE
          )
        `);
        // Lookup index for "latest snapshot per (connection, metric)" reads
        // and the prune timer's "delete WHERE captured_at < cutoff".
        (db as SqliteDb).run(sql`
          CREATE INDEX IF NOT EXISTS idx_fleet_snapshots_lookup
            ON fleet_snapshots (connection_id, metric, captured_at DESC)
        `);
        (db as SqliteDb).run(sql`
          CREATE INDEX IF NOT EXISTS idx_fleet_snapshots_prune
            ON fleet_snapshots (captured_at)
        `);
        logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.18.0] Created fleet_snapshots table (SQLite)');
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS fleet_snapshots (
            id            BIGSERIAL PRIMARY KEY,
            connection_id TEXT      NOT NULL REFERENCES rbac_clickhouse_connections(id) ON DELETE CASCADE,
            captured_at   BIGINT    NOT NULL,
            metric        TEXT      NOT NULL,
            payload       TEXT      NOT NULL,
            error         TEXT
          )
        `);
        await (db as PostgresDb).execute(sql`
          CREATE INDEX IF NOT EXISTS idx_fleet_snapshots_lookup
            ON fleet_snapshots (connection_id, metric, captured_at DESC)
        `);
        await (db as PostgresDb).execute(sql`
          CREATE INDEX IF NOT EXISTS idx_fleet_snapshots_prune
            ON fleet_snapshots (captured_at)
        `);
        logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.18.0] Created fleet_snapshots table (PostgreSQL)');
      }
    },
    down: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS fleet_snapshots`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS fleet_snapshots`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.18.0] Dropped fleet_snapshots table');
    },
  },
  {
    version: '1.19.0',
    name: 'fleet_poller_lease',
    description: 'M2 HA — single-row advisory lease so only one backend instance polls when multiple replicas run against a shared (Postgres) DB. Prevents double-writes into fleet_snapshots.',
    up: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS fleet_poller_lease (
            id          INTEGER PRIMARY KEY,
            holder      TEXT    NOT NULL DEFAULT '',
            acquired_at INTEGER NOT NULL DEFAULT 0,
            expires_at  INTEGER NOT NULL DEFAULT 0
          )
        `);
        // Seed the single lock row (id=1) so the poller's UPDATE-to-claim
        // always has a row to contend over. Idempotent via INSERT OR IGNORE.
        (db as SqliteDb).run(sql`
          INSERT OR IGNORE INTO fleet_poller_lease (id, holder, acquired_at, expires_at)
          VALUES (1, '', 0, 0)
        `);
        logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.19.0] Created fleet_poller_lease (SQLite)');
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS fleet_poller_lease (
            id          INTEGER PRIMARY KEY,
            holder      TEXT    NOT NULL DEFAULT '',
            acquired_at BIGINT  NOT NULL DEFAULT 0,
            expires_at  BIGINT  NOT NULL DEFAULT 0
          )
        `);
        await (db as PostgresDb).execute(sql`
          INSERT INTO fleet_poller_lease (id, holder, acquired_at, expires_at)
          VALUES (1, '', 0, 0)
          ON CONFLICT (id) DO NOTHING
        `);
        logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.19.0] Created fleet_poller_lease (PostgreSQL)');
      }
    },
    down: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS fleet_poller_lease`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS fleet_poller_lease`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.19.0] Dropped fleet_poller_lease');
    },
  },
  {
    version: '1.20.0',
    name: 'doctor_reports_table',
    description: 'ChouseD — persist each AI fleet health scan so reports get their own page and a browsable history. Stores the structured analysis, the per-node vitals snapshot used for the scan, the evidence trail, and list-preview columns (status/summary) for the history rail.',
    up: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS doctor_reports (
            id          TEXT    PRIMARY KEY,
            created_at  INTEGER NOT NULL,
            created_by  TEXT,
            model       TEXT,
            status      TEXT,
            summary     TEXT,
            node_count  INTEGER NOT NULL DEFAULT 0,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            analysis    TEXT,
            vitals      TEXT,
            raw         TEXT,
            steps       TEXT
          )
        `);
        // History list reads newest-first; the prune keeps the newest N by the
        // same ordering — both ride this index.
        (db as SqliteDb).run(sql`
          CREATE INDEX IF NOT EXISTS idx_doctor_reports_created
            ON doctor_reports (created_at DESC)
        `);
        logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.20.0] Created doctor_reports table (SQLite)');
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS doctor_reports (
            id          TEXT    PRIMARY KEY,
            created_at  BIGINT  NOT NULL,
            created_by  TEXT,
            model       TEXT,
            status      TEXT,
            summary     TEXT,
            node_count  INTEGER NOT NULL DEFAULT 0,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            analysis    TEXT,
            vitals      TEXT,
            raw         TEXT,
            steps       TEXT
          )
        `);
        await (db as PostgresDb).execute(sql`
          CREATE INDEX IF NOT EXISTS idx_doctor_reports_created
            ON doctor_reports (created_at DESC)
        `);
        logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.20.0] Created doctor_reports table (PostgreSQL)');
      }
    },
    down: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS doctor_reports`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS doctor_reports`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.20.0] Dropped doctor_reports table');
    },
  },
  {
    version: '1.21.0',
    name: 'doctor_reports_trigger_source',
    description: 'ChouseD autonomous mode — tag each report with how it was triggered ("manual" run vs "auto" RCA fired by an alert breach), so the history can distinguish operator checks from incident investigations. (Column is "trigger_source", not "trigger", which is reserved in Postgres.)',
    up: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        try {
          (db as SqliteDb).run(sql.raw(`ALTER TABLE doctor_reports ADD COLUMN trigger_source TEXT`));
          logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.21.0] Added trigger_source column (SQLite)');
        } catch (error: unknown) {
          if (isDuplicateColumnError(error)) {
            logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.21.0] trigger_source already exists, skipping');
          } else {
            throw error;
          }
        }
      } else {
        await (db as PostgresDb).execute(
          sql.raw(`ALTER TABLE doctor_reports ADD COLUMN IF NOT EXISTS trigger_source TEXT`),
        );
        logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.21.0] Added trigger_source column (PostgreSQL)');
      }
    },
    down: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      if (getDatabaseType() === 'sqlite') {
        logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.21.0] SQLite DROP COLUMN skipped (manual intervention if needed)');
      } else {
        await (db as PostgresDb).execute(sql.raw(`ALTER TABLE doctor_reports DROP COLUMN IF EXISTS trigger_source`));
      }
    },
  },
  {
    version: '1.22.0',
    name: 'granular_view_permissions',
    description: 'Per-tab/page view permissions (parts/schema_advisor/cluster/errors/fleet/doctor). Preserve access: grant the monitoring-tab perms to every role that already has metrics:view, and fleet/doctor to every role with connections:view.',
    up: async (db) => {
      const { seedPermissions } = await import('../services/seed');
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const { randomUUID } = await import('crypto');
      const dbType = getDatabaseType();

      // Ensure the new permissions exist (reads the PERMISSIONS catalog) → name→id map.
      const idMap = await seedPermissions();

      const selectAll = async (stmt: ReturnType<typeof sql>): Promise<Record<string, unknown>[]> => {
        if (dbType === 'sqlite') return (db as SqliteDb).all(stmt) as Record<string, unknown>[];
        const rows = await (db as PostgresDb).execute(stmt);
        const anyRows = rows as { rows?: unknown[] };
        return (Array.isArray(rows) ? rows : anyRows.rows ?? []) as Record<string, unknown>[];
      };
      const run = async (stmt: ReturnType<typeof sql>): Promise<void> => {
        if (dbType === 'sqlite') (db as SqliteDb).run(stmt);
        else await (db as PostgresDb).execute(stmt);
      };

      // Grant `newPerms` to every role that already holds `parentPerm` (idempotent).
      const grantLikeParent = async (parentPerm: string, newPerms: string[]) => {
        const roleRows = await selectAll(sql`
          SELECT DISTINCT rp.role_id AS role_id
          FROM rbac_role_permissions rp
          JOIN rbac_permissions p ON p.id = rp.permission_id
          WHERE p.name = ${parentPerm}
        `);
        for (const row of roleRows) {
          const roleId = String(row.role_id);
          for (const permName of newPerms) {
            const pid = idMap.get(permName);
            if (!pid) continue;
            const existing = await selectAll(
              sql`SELECT 1 FROM rbac_role_permissions WHERE role_id = ${roleId} AND permission_id = ${pid} LIMIT 1`,
            );
            if (existing.length === 0) {
              const id = randomUUID();
              const ts = dbType === 'sqlite' ? Math.floor(Date.now() / 1000) : new Date().toISOString();
              await run(sql`
                INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                VALUES (${id}, ${roleId}, ${pid}, ${ts})
              `);
            }
          }
        }
      };

      await grantLikeParent('metrics:view', ['parts:view', 'schema_advisor:view', 'cluster:view', 'errors:view']);
      await grantLikeParent('connections:view', ['fleet:view', 'doctor:view']);

      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.22.0] Granular view permissions seeded + granted (preserve)');
    },
    down: async () => {
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.22.0] Down: granular view permissions remain (idempotent seed)');
    },
  },
  {
    version: '1.23.0',
    name: 'logs_view_permission',
    description: 'Dedicated logs:view permission for the Query Logs tab (was sharing query:history:view). Preserve access: grant logs:view to every role that already has query:history:view or query:history:view:all.',
    up: async (db) => {
      const { seedPermissions } = await import('../services/seed');
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const { randomUUID } = await import('crypto');
      const dbType = getDatabaseType();

      // Ensure logs:view exists (reads the PERMISSIONS catalog) → name→id map.
      const idMap = await seedPermissions();

      const selectAll = async (stmt: ReturnType<typeof sql>): Promise<Record<string, unknown>[]> => {
        if (dbType === 'sqlite') return (db as SqliteDb).all(stmt) as Record<string, unknown>[];
        const rows = await (db as PostgresDb).execute(stmt);
        const anyRows = rows as { rows?: unknown[] };
        return (Array.isArray(rows) ? rows : anyRows.rows ?? []) as Record<string, unknown>[];
      };
      const run = async (stmt: ReturnType<typeof sql>): Promise<void> => {
        if (dbType === 'sqlite') (db as SqliteDb).run(stmt);
        else await (db as PostgresDb).execute(stmt);
      };

      // Grant `newPerm` to every role that already holds any of `parentPerms` (idempotent).
      const grantLikeParents = async (parentPerms: string[], newPerm: string) => {
        const pid = idMap.get(newPerm);
        if (!pid) return;
        for (const parentPerm of parentPerms) {
          const roleRows = await selectAll(sql`
            SELECT DISTINCT rp.role_id AS role_id
            FROM rbac_role_permissions rp
            JOIN rbac_permissions p ON p.id = rp.permission_id
            WHERE p.name = ${parentPerm}
          `);
          for (const row of roleRows) {
            const roleId = String(row.role_id);
            const existing = await selectAll(
              sql`SELECT 1 FROM rbac_role_permissions WHERE role_id = ${roleId} AND permission_id = ${pid} LIMIT 1`,
            );
            if (existing.length === 0) {
              const id = randomUUID();
              const ts = dbType === 'sqlite' ? Math.floor(Date.now() / 1000) : new Date().toISOString();
              await run(sql`
                INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
                VALUES (${id}, ${roleId}, ${pid}, ${ts})
              `);
            }
          }
        }
      };

      await grantLikeParents(['query:history:view', 'query:history:view:all'], 'logs:view');

      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.23.0] logs:view seeded + granted to query-history holders (preserve)');
    },
    down: async () => {
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.23.0] Down: logs:view remains (idempotent seed)');
    },
  },
  {
    version: '1.24.0',
    name: 'doctor_run_permission',
    description: 'Dedicated doctor:run permission for generating Chouse AI Doctor reports (manual scan + scheduled scans). Preserve access: grant doctor:run to every role that already has doctor:view.',
    up: async (db) => {
      const { seedPermissions } = await import('../services/seed');
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const { randomUUID } = await import('crypto');
      const dbType = getDatabaseType();

      const idMap = await seedPermissions();

      const selectAll = async (stmt: ReturnType<typeof sql>): Promise<Record<string, unknown>[]> => {
        if (dbType === 'sqlite') return (db as SqliteDb).all(stmt) as Record<string, unknown>[];
        const rows = await (db as PostgresDb).execute(stmt);
        const anyRows = rows as { rows?: unknown[] };
        return (Array.isArray(rows) ? rows : anyRows.rows ?? []) as Record<string, unknown>[];
      };
      const run = async (stmt: ReturnType<typeof sql>): Promise<void> => {
        if (dbType === 'sqlite') (db as SqliteDb).run(stmt);
        else await (db as PostgresDb).execute(stmt);
      };

      // Grant doctor:run to every role that already holds doctor:view (idempotent).
      const pid = idMap.get('doctor:run');
      if (pid) {
        const roleRows = await selectAll(sql`
          SELECT DISTINCT rp.role_id AS role_id
          FROM rbac_role_permissions rp
          JOIN rbac_permissions p ON p.id = rp.permission_id
          WHERE p.name = ${'doctor:view'}
        `);
        for (const row of roleRows) {
          const roleId = String(row.role_id);
          const existing = await selectAll(
            sql`SELECT 1 FROM rbac_role_permissions WHERE role_id = ${roleId} AND permission_id = ${pid} LIMIT 1`,
          );
          if (existing.length === 0) {
            const id = randomUUID();
            const ts = dbType === 'sqlite' ? Math.floor(Date.now() / 1000) : new Date().toISOString();
            await run(sql`
              INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
              VALUES (${id}, ${roleId}, ${pid}, ${ts})
            `);
          }
        }
      }

      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.24.0] doctor:run seeded + granted to doctor:view holders (preserve)');
    },
    down: async () => {
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.24.0] Down: doctor:run remains (idempotent seed)');
    },
  },
  {
    version: '1.25.0',
    name: 'user_identities',
    description: 'Add rbac_user_identities table linking users to SSO providers (OIDC/OAuth2)',
    up: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_user_identities (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            provider TEXT NOT NULL,
            subject TEXT NOT NULL,
            email TEXT,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            last_login_at INTEGER
          )
        `);
        (db as SqliteDb).run(sql`CREATE UNIQUE INDEX IF NOT EXISTS user_identities_provider_subject_idx ON rbac_user_identities(provider, subject)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS user_identities_user_idx ON rbac_user_identities(user_id)`);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_user_identities (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            provider TEXT NOT NULL,
            subject TEXT NOT NULL,
            email TEXT,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            last_login_at TIMESTAMP WITH TIME ZONE
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS user_identities_provider_subject_idx ON rbac_user_identities(provider, subject)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS user_identities_user_idx ON rbac_user_identities(user_id)`);
      }

      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.25.0] Added rbac_user_identities table');
    },
    down: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      if (getDatabaseType() === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_user_identities`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_user_identities`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.25.0] Dropped rbac_user_identities table');
    },
  },
  {
    version: '1.26.0',
    name: 'data_access_policies',
    description: 'Add data access policies (named, role-attached, connection-scoped); migrate legacy role/user rules into policies and collapse users to a single role',
    up: async (db) => {
      const { createHash } = await import('crypto');
      const { seedPermissions } = await import('../services/seed');
      const { PERMISSIONS } = await import('../schema/base');
      const isLite = getDatabaseType() === 'sqlite';

      const all = async (q: ReturnType<typeof sql>): Promise<Array<Record<string, unknown>>> => {
        if (isLite) return (db as SqliteDb).all(q) as Array<Record<string, unknown>>;
        const res = await (db as PostgresDb).execute(q);
        return (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as Array<Record<string, unknown>>;
      };
      const run = async (q: ReturnType<typeof sql>): Promise<void> => {
        if (isLite) { (db as SqliteDb).run(q); } else { await (db as PostgresDb).execute(q); }
      };
      const b = (v: boolean): boolean | number => (isLite ? (v ? 1 : 0) : v);
      const now = () => (isLite ? sql`unixepoch()` : sql`NOW()`);

      // ---- 1) Create the new tables + indexes ----
      if (isLite) {
        (db as SqliteDb).run(sql`CREATE TABLE IF NOT EXISTS rbac_data_access_policies (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL UNIQUE,
          description TEXT,
          is_system INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
          created_by TEXT REFERENCES rbac_users(id) ON DELETE SET NULL
        )`);
        (db as SqliteDb).run(sql`CREATE TABLE IF NOT EXISTS rbac_data_access_policy_rules (
          id TEXT PRIMARY KEY NOT NULL,
          policy_id TEXT NOT NULL REFERENCES rbac_data_access_policies(id) ON DELETE CASCADE,
          connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE CASCADE,
          database_pattern TEXT NOT NULL DEFAULT '*',
          table_pattern TEXT NOT NULL DEFAULT '*',
          is_allowed INTEGER NOT NULL DEFAULT 1,
          priority INTEGER NOT NULL DEFAULT 0,
          description TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        )`);
        (db as SqliteDb).run(sql`CREATE TABLE IF NOT EXISTS rbac_role_data_access_policies (
          id TEXT PRIMARY KEY NOT NULL,
          role_id TEXT NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
          policy_id TEXT NOT NULL REFERENCES rbac_data_access_policies(id) ON DELETE CASCADE,
          created_at INTEGER NOT NULL DEFAULT (unixepoch())
        )`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS data_access_policy_rules_policy_idx ON rbac_data_access_policy_rules(policy_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS data_access_policy_rules_conn_idx ON rbac_data_access_policy_rules(connection_id)`);
        (db as SqliteDb).run(sql`CREATE UNIQUE INDEX IF NOT EXISTS role_data_access_role_policy_idx ON rbac_role_data_access_policies(role_id, policy_id)`);
      } else {
        await (db as PostgresDb).execute(sql`CREATE TABLE IF NOT EXISTS rbac_data_access_policies (
          id TEXT PRIMARY KEY NOT NULL,
          name VARCHAR(255) NOT NULL UNIQUE,
          description TEXT,
          is_system BOOLEAN NOT NULL DEFAULT false,
          created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          created_by TEXT REFERENCES rbac_users(id) ON DELETE SET NULL
        )`);
        await (db as PostgresDb).execute(sql`CREATE TABLE IF NOT EXISTS rbac_data_access_policy_rules (
          id TEXT PRIMARY KEY NOT NULL,
          policy_id TEXT NOT NULL REFERENCES rbac_data_access_policies(id) ON DELETE CASCADE,
          connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE CASCADE,
          database_pattern VARCHAR(255) NOT NULL DEFAULT '*',
          table_pattern VARCHAR(255) NOT NULL DEFAULT '*',
          is_allowed BOOLEAN NOT NULL DEFAULT true,
          priority INTEGER NOT NULL DEFAULT 0,
          description TEXT,
          created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
        )`);
        await (db as PostgresDb).execute(sql`CREATE TABLE IF NOT EXISTS rbac_role_data_access_policies (
          id TEXT PRIMARY KEY NOT NULL,
          role_id TEXT NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
          policy_id TEXT NOT NULL REFERENCES rbac_data_access_policies(id) ON DELETE CASCADE,
          created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
        )`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS data_access_policy_rules_policy_idx ON rbac_data_access_policy_rules(policy_id)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS data_access_policy_rules_conn_idx ON rbac_data_access_policy_rules(connection_id)`);
        await (db as PostgresDb).execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS role_data_access_role_policy_idx ON rbac_role_data_access_policies(role_id, policy_id)`);
      }

      // ---- 2) Seed the new permissions and grant them to existing roles ----
      // seedPermissions() inserts the new permission rows idempotently; seedRoles only
      // grants to brand-new roles, so we explicitly grant the new perms to existing ones.
      const permMap = await seedPermissions();
      const grantPermToRole = async (roleId: string, permId: string): Promise<void> => {
        const existing = await all(sql`SELECT 1 AS ok FROM rbac_role_permissions WHERE role_id = ${roleId} AND permission_id = ${permId} LIMIT 1`);
        if (existing.length === 0) {
          await run(sql`INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at) VALUES (${randomUUID()}, ${roleId}, ${permId}, ${now()})`);
        }
      };
      const roleIdByName = async (name: string): Promise<string | null> => {
        const rows = await all(sql`SELECT id FROM rbac_roles WHERE name = ${name} LIMIT 1`);
        return rows.length > 0 ? String(rows[0].id) : null;
      };

      const newPerms = [
        PERMISSIONS.DATA_ACCESS_VIEW,
        PERMISSIONS.DATA_ACCESS_CREATE,
        PERMISSIONS.DATA_ACCESS_UPDATE,
        PERMISSIONS.DATA_ACCESS_DELETE,
        PERMISSIONS.DATA_ACCESS_ASSIGN,
      ];
      for (const roleName of [SYSTEM_ROLES.SUPER_ADMIN, SYSTEM_ROLES.ADMIN]) {
        const rid = await roleIdByName(roleName);
        if (!rid) continue;
        for (const perm of newPerms) {
          const pid = permMap.get(perm);
          if (pid) await grantPermToRole(rid, pid);
        }
      }
      // Anyone who can view roles can view data access policies.
      const viewPermId = permMap.get(PERMISSIONS.DATA_ACCESS_VIEW);
      const rolesViewPermRows = await all(sql`SELECT id FROM rbac_permissions WHERE name = ${PERMISSIONS.ROLES_VIEW} LIMIT 1`);
      if (viewPermId && rolesViewPermRows.length > 0) {
        const rolesViewPermId = String(rolesViewPermRows[0].id);
        const rolesWithView = await all(sql`SELECT role_id FROM rbac_role_permissions WHERE permission_id = ${rolesViewPermId}`);
        for (const row of rolesWithView) {
          await grantPermToRole(String(row.role_id), viewPermId);
        }
      }

      // ---- 3) Snapshot each user's EFFECTIVE legacy access into per-connection policies ----
      // Idempotency guard: if policies already exist, assume this already ran.
      const alreadyMigrated = await all(sql`SELECT id FROM rbac_data_access_policies LIMIT 1`);
      if (alreadyMigrated.length > 0) {
        logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.26.0] Policies already present; skipping data copy');
        return;
      }

      // Legacy data access rules (db/table patterns, optionally connection-scoped),
      // grouped by the role or user they belonged to.
      let legacyRules: Array<Record<string, unknown>> = [];
      try {
        legacyRules = await all(sql`SELECT role_id, user_id, connection_id, database_pattern, table_pattern, is_allowed, priority FROM rbac_data_access_rules`);
      } catch {
        legacyRules = [];
      }
      const roleRules = new Map<string, Array<Record<string, unknown>>>();
      const userRules = new Map<string, Array<Record<string, unknown>>>();
      for (const r of legacyRules) {
        if (r.role_id) { const k = String(r.role_id); (roleRules.get(k) ?? roleRules.set(k, []).get(k)!).push(r); }
        else if (r.user_id) { const k = String(r.user_id); (userRules.get(k) ?? userRules.set(k, []).get(k)!).push(r); }
      }

      // Legacy per-user connection grants ("Manage Access"). These, together with
      // connection-scoped rules, define the connections a user could reach.
      const grantsByUser = new Map<string, Set<string>>();
      try {
        const grants = await all(sql`SELECT user_id, connection_id FROM rbac_user_connections WHERE can_use = ${b(true)}`);
        for (const g of grants) {
          const uid = String(g.user_id);
          (grantsByUser.get(uid) ?? grantsByUser.set(uid, new Set()).get(uid)!).add(String(g.connection_id));
        }
      } catch {
        /* table may be absent on some installs */
      }

      // Create a policy with the given (already per-connection) rules; returns its id.
      const createPolicy = async (
        name: string,
        isSystem: boolean,
        rules: Array<{ connId: string | null; db: string; table: string; allow: boolean; prio: number }>
      ): Promise<string> => {
        const policyId = randomUUID();
        await run(sql`INSERT INTO rbac_data_access_policies (id, name, description, is_system, created_at, updated_at, created_by)
          VALUES (${policyId}, ${name}, ${'Migrated from legacy data access'}, ${b(isSystem)}, ${now()}, ${now()}, NULL)`);
        for (const r of rules) {
          await run(sql`INSERT INTO rbac_data_access_policy_rules (id, policy_id, connection_id, database_pattern, table_pattern, is_allowed, priority, created_at, updated_at)
            VALUES (${randomUUID()}, ${policyId}, ${r.connId}, ${r.db}, ${r.table}, ${b(r.allow)}, ${r.prio}, ${now()}, ${now()})`);
        }
        return policyId;
      };

      // Keep a guest system policy (read system tables) for NEW guest users. It is a
      // global (null) rule — it does not by itself grant connection access.
      const guestRows = await all(sql`SELECT id FROM rbac_roles WHERE name = ${SYSTEM_ROLES.GUEST} LIMIT 1`);
      if (guestRows.length > 0) {
        const gpid = await createPolicy('System Tables (Guest)', true, [{ connId: null, db: 'system', table: '*', allow: true, prio: 100 }]);
        await run(sql`INSERT INTO rbac_role_data_access_policies (id, role_id, policy_id, created_at) VALUES (${randomUUID()}, ${String(guestRows[0].id)}, ${gpid}, ${now()})`);
      }

      // Collapse each user to a single role carrying a snapshot of their effective access.
      const mergedByHash = new Map<string, string>();
      let mergedCounter = 0;
      const users = await all(sql`SELECT id FROM rbac_users`);

      for (const u of users) {
        const userId = String(u.id);
        const roleRows = await all(sql`
          SELECT r.id AS id, r.name AS name FROM rbac_user_roles ur
          JOIN rbac_roles r ON r.id = ur.role_id WHERE ur.user_id = ${userId}
        `);
        const roleIds = roleRows.map((r) => String(r.id));

        // Privileged roles bypass data access by name — never dissolve them.
        let privileged: string | null = null;
        for (const rr of roleRows) {
          const rn = String(rr.name);
          if (rn === SYSTEM_ROLES.SUPER_ADMIN) { privileged = String(rr.id); break; }
          if (rn === SYSTEM_ROLES.ADMIN && !privileged) privileged = String(rr.id);
        }
        if (privileged) {
          if (roleIds.length !== 1 || roleIds[0] !== privileged) {
            await run(sql`DELETE FROM rbac_user_roles WHERE user_id = ${userId}`);
            await run(sql`INSERT INTO rbac_user_roles (id, user_id, role_id, assigned_at) VALUES (${randomUUID()}, ${userId}, ${privileged}, ${now()})`);
          }
          continue;
        }

        // Effective legacy data rules = the user's roles' rules + their user-level rules.
        const dataRules: Array<Record<string, unknown>> = [];
        for (const rid of roleIds) dataRules.push(...(roleRules.get(rid) ?? []));
        dataRules.push(...(userRules.get(userId) ?? []));

        // Connections the user could reach: direct grants + connection-scoped rule targets.
        const reachable = new Set<string>(grantsByUser.get(userId) ?? []);
        for (const r of dataRules) if (r.connection_id) reachable.add(String(r.connection_id));

        // Build per-connection rules. A connection-scoped rule stays on its connection;
        // a null rule is expanded onto every connection the user could reach (so it
        // both grants those connections and applies its db/table scope there).
        const effective: Array<{ connId: string | null; db: string; table: string; allow: boolean; prio: number }> = [];
        const seen = new Set<string>();
        const push = (connId: string, r: Record<string, unknown>) => {
          const db = String(r.database_pattern ?? '*');
          const table = String(r.table_pattern ?? '*');
          const allow = Boolean(r.is_allowed);
          const prio = Number(r.priority ?? 0);
          const key = JSON.stringify([connId, db, table, allow, prio]);
          if (!seen.has(key)) { seen.add(key); effective.push({ connId, db, table, allow, prio }); }
        };
        for (const r of dataRules) {
          if (r.connection_id) push(String(r.connection_id), r);
          else for (const c of reachable) push(c, r);
        }

        // Single role with no resulting access — leave the user untouched.
        if (roleIds.length <= 1 && effective.length === 0) continue;

        const permSet = new Set<string>();
        for (const rid of roleIds) {
          const perms = await all(sql`SELECT permission_id FROM rbac_role_permissions WHERE role_id = ${rid}`);
          perms.forEach((p) => permSet.add(String(p.permission_id)));
        }

        const permList = Array.from(permSet).sort();
        const ruleList = effective.map((e) => JSON.stringify([e.connId, e.db, e.table, e.allow, e.prio])).sort();
        const hash = createHash('sha256').update(`${permList.join(',')}|${ruleList.join(',')}`).digest('hex');

        let mergedRoleId = mergedByHash.get(hash);
        if (!mergedRoleId) {
          mergedCounter += 1;
          mergedRoleId = randomUUID();
          await run(sql`INSERT INTO rbac_roles (id, name, display_name, description, is_system, is_default, priority, created_at, updated_at)
            VALUES (${mergedRoleId}, ${`merged_role_${mergedCounter}`}, ${`Merged Role ${mergedCounter}`}, ${'Auto-generated during the data access migration'}, ${b(false)}, ${b(false)}, ${50}, ${now()}, ${now()})`);
          for (const pid of permList) {
            await run(sql`INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at) VALUES (${randomUUID()}, ${mergedRoleId}, ${pid}, ${now()})`);
          }
          if (effective.length > 0) {
            const polId = await createPolicy(`Migrated access ${mergedCounter}`, false, effective);
            await run(sql`INSERT INTO rbac_role_data_access_policies (id, role_id, policy_id, created_at) VALUES (${randomUUID()}, ${mergedRoleId}, ${polId}, ${now()})`);
          }
          mergedByHash.set(hash, mergedRoleId);
        }

        await run(sql`DELETE FROM rbac_user_roles WHERE user_id = ${userId}`);
        await run(sql`INSERT INTO rbac_user_roles (id, user_id, role_id, assigned_at) VALUES (${randomUUID()}, ${userId}, ${mergedRoleId}, ${now()})`);
      }

      // ---- 4) Enforce one role per user at the DB level ----
      await run(sql`CREATE UNIQUE INDEX IF NOT EXISTS user_roles_user_unique_idx ON rbac_user_roles(user_id)`);

      logger.info(
        { module: 'RBAC', phase: 'migration', mergedRoles: mergedCounter },
        '[Migration 1.26.0] Snapshotted legacy access into per-connection policies and collapsed users to a single role'
      );
    },
  },
  {
    version: '1.27.0',
    name: 'drop_legacy_data_access_rules',
    description: 'Drop the legacy rbac_data_access_rules table now that data lives in data access policies',
    up: async (db) => {
      if (getDatabaseType() === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_data_access_rules`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_data_access_rules`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.27.0] Dropped legacy rbac_data_access_rules table');
    },
  },
  {
    version: '1.28.0',
    name: 'drop_user_connections',
    description: 'Drop rbac_user_connections — connection access is now derived from data access policies attached to roles',
    up: async (db) => {
      if (getDatabaseType() === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_user_connections`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_user_connections`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.28.0] Dropped rbac_user_connections table');
    },
  },
  {
    version: '1.29.0',
    name: 'clickhouse_roles_permissions',
    description: 'Seed clickhouse:roles:* permissions (native ClickHouse role management) and grant them to roles that already manage ClickHouse users.',
    up: async (db) => {
      const { seedPermissions } = await import('../services/seed');
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const { randomUUID } = await import('crypto');
      const dbType = getDatabaseType();

      // Ensure the new permissions exist (reads the PERMISSIONS catalog) → name→id map.
      const idMap = await seedPermissions();

      const selectAll = async (stmt: ReturnType<typeof sql>): Promise<Record<string, unknown>[]> => {
        if (dbType === 'sqlite') return (db as SqliteDb).all(stmt) as Record<string, unknown>[];
        const rows = await (db as PostgresDb).execute(stmt);
        const anyRows = rows as { rows?: unknown[] };
        return (Array.isArray(rows) ? rows : anyRows.rows ?? []) as Record<string, unknown>[];
      };
      const run = async (stmt: ReturnType<typeof sql>): Promise<void> => {
        if (dbType === 'sqlite') (db as SqliteDb).run(stmt);
        else await (db as PostgresDb).execute(stmt);
      };

      // Grant `newPerm` to every role that already holds `parentPerm` (idempotent).
      const grantLikeParent = async (parentPerm: string, newPerm: string) => {
        const pid = idMap.get(newPerm);
        if (!pid) return;
        const roleRows = await selectAll(sql`
          SELECT DISTINCT rp.role_id AS role_id
          FROM rbac_role_permissions rp
          JOIN rbac_permissions p ON p.id = rp.permission_id
          WHERE p.name = ${parentPerm}
        `);
        for (const row of roleRows) {
          const roleId = String(row.role_id);
          const existing = await selectAll(
            sql`SELECT 1 FROM rbac_role_permissions WHERE role_id = ${roleId} AND permission_id = ${pid} LIMIT 1`,
          );
          if (existing.length === 0) {
            const id = randomUUID();
            const ts = dbType === 'sqlite' ? Math.floor(Date.now() / 1000) : new Date().toISOString();
            await run(sql`
              INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at)
              VALUES (${id}, ${roleId}, ${pid}, ${ts})
            `);
          }
        }
      };

      // Preserve access: each clickhouse:roles:* mirrors its clickhouse:users:* parent.
      await grantLikeParent('clickhouse:users:view', 'clickhouse:roles:view');
      await grantLikeParent('clickhouse:users:create', 'clickhouse:roles:create');
      await grantLikeParent('clickhouse:users:update', 'clickhouse:roles:update');
      await grantLikeParent('clickhouse:users:delete', 'clickhouse:roles:delete');
      await grantLikeParent('clickhouse:users:create', 'clickhouse:roles:assign');

      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.29.0] clickhouse:roles:* seeded + granted to ClickHouse-user managers');
    },
    down: async () => {
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.29.0] Down: clickhouse:roles:* remain (idempotent seed)');
    },
  },
  {
    version: '1.30.0',
    name: 'drop_clickhouse_users_metadata',
    description: 'Drop rbac_clickhouse_users_metadata — ClickHouse users/roles/grants now read directly from system tables (ClickHouse is the source of truth).',
    up: async (db) => {
      if (getDatabaseType() === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_clickhouse_users_metadata`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_clickhouse_users_metadata`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.30.0] Dropped rbac_clickhouse_users_metadata table');
    },
  },
  {
    version: '1.31.0',
    name: 'clickhouse_role_state',
    description: 'Add rbac_clickhouse_role_state for reversible enable/disable of native ClickHouse roles (stores the disabled-state + grant snapshot per connection).',
    up: async (db) => {
      if (getDatabaseType() === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_clickhouse_role_state (
            id TEXT PRIMARY KEY NOT NULL,
            connection_id TEXT NOT NULL REFERENCES rbac_clickhouse_connections(id) ON DELETE CASCADE,
            role_name TEXT NOT NULL,
            saved_grants TEXT NOT NULL DEFAULT '[]',
            disabled_at INTEGER NOT NULL DEFAULT (unixepoch()),
            disabled_by TEXT REFERENCES rbac_users(id) ON DELETE SET NULL
          )
        `);
        (db as SqliteDb).run(sql`CREATE UNIQUE INDEX IF NOT EXISTS ch_role_state_conn_role_idx ON rbac_clickhouse_role_state(connection_id, role_name)`);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_clickhouse_role_state (
            id TEXT PRIMARY KEY NOT NULL,
            connection_id TEXT NOT NULL REFERENCES rbac_clickhouse_connections(id) ON DELETE CASCADE,
            role_name VARCHAR(255) NOT NULL,
            saved_grants JSONB NOT NULL DEFAULT '[]'::jsonb,
            disabled_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            disabled_by TEXT REFERENCES rbac_users(id) ON DELETE SET NULL
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS ch_role_state_conn_role_idx ON rbac_clickhouse_role_state(connection_id, role_name)`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.31.0] Created rbac_clickhouse_role_state table');
    },
  },
  {
    version: '1.32.0',
    name: 'sso_admin_tables',
    description: 'Add rbac_sso_settings + rbac_sso_providers; grant sso:view/sso:edit/sso:delete',
    up: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_sso_settings (
            id TEXT PRIMARY KEY NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 0,
            base_url TEXT,
            default_role TEXT NOT NULL DEFAULT 'viewer',
            auto_link_by_email INTEGER NOT NULL DEFAULT 1,
            updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
            updated_by TEXT
          )`);
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_sso_providers (
            id TEXT PRIMARY KEY NOT NULL,
            type TEXT NOT NULL,
            display_name TEXT NOT NULL,
            issuer TEXT,
            authorization_endpoint TEXT,
            token_endpoint TEXT,
            userinfo_endpoint TEXT,
            client_id TEXT NOT NULL,
            client_secret_encrypted TEXT NOT NULL,
            scopes TEXT NOT NULL,
            claim_mapping TEXT,
            role_mapping_claim TEXT,
            role_mapping TEXT,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
            created_by TEXT
          )`);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_sso_settings (
            id TEXT PRIMARY KEY NOT NULL,
            enabled BOOLEAN NOT NULL DEFAULT FALSE,
            base_url TEXT,
            default_role TEXT NOT NULL DEFAULT 'viewer',
            auto_link_by_email BOOLEAN NOT NULL DEFAULT TRUE,
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_by TEXT
          )`);
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_sso_providers (
            id TEXT PRIMARY KEY NOT NULL,
            type TEXT NOT NULL,
            display_name TEXT NOT NULL,
            issuer TEXT,
            authorization_endpoint TEXT,
            token_endpoint TEXT,
            userinfo_endpoint TEXT,
            client_id TEXT NOT NULL,
            client_secret_encrypted TEXT NOT NULL,
            scopes TEXT NOT NULL,
            claim_mapping TEXT,
            role_mapping_claim TEXT,
            role_mapping TEXT,
            enabled BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            created_by TEXT
          )`);
      }

      // Seed the two new permissions (idempotent) and grant them.
      const { seedPermissions } = await import('../services/seed');
      const permissionIdMap = await seedPermissions();
      const ssoViewId = permissionIdMap.get('sso:view');
      const ssoEditId = permissionIdMap.get('sso:edit');
      const ssoDeleteId = permissionIdMap.get('sso:delete');
      const { SYSTEM_ROLES } = await import('../schema/base');
      const { randomUUID } = await import('crypto');

      // grant: super_admin -> [view, edit, delete]; admin -> [view]
      const grants: Array<{ role: string; perm: string | undefined }> = [
        { role: SYSTEM_ROLES.SUPER_ADMIN, perm: ssoViewId },
        { role: SYSTEM_ROLES.SUPER_ADMIN, perm: ssoEditId },
        { role: SYSTEM_ROLES.SUPER_ADMIN, perm: ssoDeleteId },
        { role: SYSTEM_ROLES.ADMIN, perm: ssoViewId },
      ];
      for (const { role, perm } of grants) {
        if (!perm) continue;
        let roleRows: Array<{ id: string }>;
        if (dbType === 'sqlite') {
          roleRows = (db as SqliteDb).all(sql`SELECT id FROM rbac_roles WHERE name = ${role} LIMIT 1`) as Array<{ id: string }>;
        } else {
          const r = await (db as PostgresDb).execute(sql`SELECT id FROM rbac_roles WHERE name = ${role} LIMIT 1`);
          roleRows = (Array.isArray(r) ? r : (r as { rows?: unknown[] }).rows ?? []) as Array<{ id: string }>;
        }
        if (roleRows.length === 0) continue;
        const roleId = roleRows[0].id;
        let existing: Array<unknown>;
        if (dbType === 'sqlite') {
          existing = (db as SqliteDb).all(sql`SELECT 1 FROM rbac_role_permissions WHERE role_id = ${roleId} AND permission_id = ${perm} LIMIT 1`);
        } else {
          const r = await (db as PostgresDb).execute(sql`SELECT 1 FROM rbac_role_permissions WHERE role_id = ${roleId} AND permission_id = ${perm} LIMIT 1`);
          existing = (Array.isArray(r) ? r : (r as { rows?: unknown[] }).rows ?? []) as Array<unknown>;
        }
        if (existing.length > 0) continue;
        const id = randomUUID();
        const now = new Date();
        if (dbType === 'sqlite') {
          (db as SqliteDb).run(sql`INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at) VALUES (${id}, ${roleId}, ${perm}, ${Math.floor(now.getTime() / 1000)})`);
        } else {
          await (db as PostgresDb).execute(sql`INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at) VALUES (${id}, ${roleId}, ${perm}, ${now.toISOString()})`);
        }
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.32.0] SSO admin tables + permissions');
    },
    down: async (db) => {
      const { getDatabaseType } = await import('./index');
      const { sql } = await import('drizzle-orm');
      if (getDatabaseType() === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_sso_providers`);
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS rbac_sso_settings`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_sso_providers`);
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS rbac_sso_settings`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.32.0] Dropped SSO admin tables');
    },
  },
  {
    version: '1.33.0',
    name: 'sso_auth_params',
    description: 'Add auth_params column to rbac_sso_providers (extra authorization params)',
    up: async (db) => {
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        // SQLite has no ADD COLUMN IF NOT EXISTS — add, tolerate "already exists".
        try {
          (db as SqliteDb).run(sql`ALTER TABLE rbac_sso_providers ADD COLUMN auth_params TEXT`);
        } catch (error: unknown) {
          if (!isDuplicateColumnError(error)) throw error;
        }
      } else {
        await (db as PostgresDb).execute(
          sql`ALTER TABLE rbac_sso_providers ADD COLUMN IF NOT EXISTS auth_params TEXT`
        );
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.33.0] Added auth_params column');
    },
    down: async (db) => {
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        // SQLite DROP COLUMN is unreliable across versions — leave the column.
        logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.33.0] SQLite DROP COLUMN skipped');
      } else {
        await (db as PostgresDb).execute(
          sql`ALTER TABLE rbac_sso_providers DROP COLUMN IF EXISTS auth_params`
        );
      }
    },
  },
  {
    version: '1.34.0',
    name: 'saml_provider_columns',
    description: 'Add SAML provider columns; relax client_id/secret/scopes to nullable',
    up: async (db) => {
      const dbType = getDatabaseType();
      const cols: Array<[string, 'text' | 'bool']> = [
        ['saml_idp_entity_id', 'text'], ['saml_idp_sso_url', 'text'],
        ['saml_idp_certificate', 'text'], ['saml_sp_entity_id', 'text'],
        ['saml_nameid_format', 'text'], ['saml_allow_idp_initiated', 'bool'],
      ];
      if (dbType === 'sqlite') {
        for (const [name, kind] of cols) {
          try {
            (db as SqliteDb).run(sql.raw(`ALTER TABLE rbac_sso_providers ADD COLUMN ${name} ${kind === 'bool' ? 'INTEGER' : 'TEXT'}`));
          } catch (error: unknown) {
            if (!isDuplicateColumnError(error)) throw error;
          }
        }
        // SQLite cannot DROP NOT NULL in place, so rebuild the table once
        // (idempotent — see the guard in rebuildSsoProvidersNullable).
        await rebuildSsoProvidersNullable(db as SqliteDb);
      } else {
        for (const [name, kind] of cols) {
          await (db as PostgresDb).execute(sql.raw(`ALTER TABLE rbac_sso_providers ADD COLUMN IF NOT EXISTS ${name} ${kind === 'bool' ? 'BOOLEAN' : 'TEXT'}`));
        }
        await (db as PostgresDb).execute(sql`ALTER TABLE rbac_sso_providers ALTER COLUMN client_id DROP NOT NULL`);
        await (db as PostgresDb).execute(sql`ALTER TABLE rbac_sso_providers ALTER COLUMN client_secret_encrypted DROP NOT NULL`);
        await (db as PostgresDb).execute(sql`ALTER TABLE rbac_sso_providers ALTER COLUMN scopes DROP NOT NULL`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.34.0] SAML columns + nullable relax');
    },
    down: async () => { /* forward-only; columns/relax left in place */ },
  },
  {
    version: '1.35.0',
    name: 'saml_trust_email_verified',
    description: 'Add saml_trust_email_verified column to rbac_sso_providers',
    up: async (db) => {
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        try {
          (db as SqliteDb).run(sql`ALTER TABLE rbac_sso_providers ADD COLUMN saml_trust_email_verified INTEGER`);
        } catch (error: unknown) { if (!isDuplicateColumnError(error)) throw error; }
      } else {
        await (db as PostgresDb).execute(sql`ALTER TABLE rbac_sso_providers ADD COLUMN IF NOT EXISTS saml_trust_email_verified BOOLEAN`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.35.0] Added saml_trust_email_verified');
    },
    down: async () => { /* forward-only */ },
  },
  {
    version: '1.36.0',
    name: 'fleet_alert_config',
    description: 'HA — move fleet alert config (rules/thresholds + Slack/email/Google Chat webhooks) off local pod disk into a single-row DB table so all replicas share one source of truth. Imports an existing alert-config.json file on first run.',
    up: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS fleet_alert_config (
            id         INTEGER PRIMARY KEY,
            config     TEXT    NOT NULL DEFAULT '{}',
            updated_at INTEGER NOT NULL DEFAULT 0
          )
        `);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS fleet_alert_config (
            id         INTEGER PRIMARY KEY,
            config     TEXT    NOT NULL DEFAULT '{}',
            updated_at BIGINT  NOT NULL DEFAULT 0
          )
        `);
      }

      // Seed the single config row (id=1), importing the legacy on-disk file if
      // present so existing deployments don't lose their alert settings. The
      // INSERT is idempotent (IGNORE / ON CONFLICT DO NOTHING), so the import
      // only happens the first time this migration runs.
      const seed = readLegacyJsonFile(
        process.env.ALERT_CONFIG_FILE || '/app/data/alert-config.json',
      );
      const now = Date.now();
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          INSERT OR IGNORE INTO fleet_alert_config (id, config, updated_at)
          VALUES (1, ${seed}, ${now})
        `);
      } else {
        await (db as PostgresDb).execute(sql`
          INSERT INTO fleet_alert_config (id, config, updated_at)
          VALUES (1, ${seed}, ${now})
          ON CONFLICT (id) DO NOTHING
        `);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.36.0] Created fleet_alert_config (${dbType})`);
    },
    down: async (db) => {
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS fleet_alert_config`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS fleet_alert_config`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.36.0] Dropped fleet_alert_config');
    },
  },
  {
    version: '1.37.0',
    name: 'doctor_schedule',
    description: 'HA — move the Chouse AI scheduled-scan config + run-state off local pod disk into a single-row DB table. last_run_at/last_run_by double as a per-slot claim so that with multiple replicas only one fires a given scheduled scan. Imports an existing doctor-schedule.json file on first run.',
    up: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS doctor_schedule (
            id          INTEGER PRIMARY KEY,
            config      TEXT    NOT NULL DEFAULT '{}',
            last_run_at INTEGER NOT NULL DEFAULT 0,
            last_run_by TEXT    NOT NULL DEFAULT ''
          )
        `);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS doctor_schedule (
            id          INTEGER PRIMARY KEY,
            config      TEXT    NOT NULL DEFAULT '{}',
            last_run_at BIGINT  NOT NULL DEFAULT 0,
            last_run_by TEXT    NOT NULL DEFAULT ''
          )
        `);
      }

      // Seed the single row (id=1), importing the legacy file if present. The
      // file's lastRunAt is split out into the last_run_at column so the
      // de-dupe guard carries over; the rest of the schedule stays in `config`.
      const raw = readLegacyJsonFile(
        process.env.DOCTOR_SCHEDULE_FILE || '/app/data/doctor-schedule.json',
      );
      let lastRunAt = 0;
      let configJson = '{}';
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const lr = Number(parsed.lastRunAt);
        lastRunAt = Number.isFinite(lr) && lr > 0 ? Math.floor(lr) : 0;
        delete parsed.lastRunAt;
        configJson = JSON.stringify(parsed);
      } catch {
        // No/invalid file — defaults are fine (loadSchedule fills DEFAULTS).
      }

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          INSERT OR IGNORE INTO doctor_schedule (id, config, last_run_at, last_run_by)
          VALUES (1, ${configJson}, ${lastRunAt}, '')
        `);
      } else {
        await (db as PostgresDb).execute(sql`
          INSERT INTO doctor_schedule (id, config, last_run_at, last_run_by)
          VALUES (1, ${configJson}, ${lastRunAt}, '')
          ON CONFLICT (id) DO NOTHING
        `);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.37.0] Created doctor_schedule (${dbType})`);
    },
    down: async (db) => {
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS doctor_schedule`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS doctor_schedule`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.37.0] Dropped doctor_schedule');
    },
  },
  {
    version: '1.38.0',
    name: 'rate_limits',
    description: 'HA — shared store for the login/SSO rate limiters so the brute-force limit is enforced across all replicas instead of per-pod. A fixed-window counter keyed by limiter-prefixed client identifier; reset_at_ms is the window expiry (epoch ms).',
    up: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS _rbac_rate_limits (
            key         TEXT    PRIMARY KEY,
            hits        INTEGER NOT NULL DEFAULT 0,
            reset_at_ms INTEGER NOT NULL DEFAULT 0
          )
        `);
        (db as SqliteDb).run(sql`
          CREATE INDEX IF NOT EXISTS idx_rbac_rate_limits_reset_at_ms ON _rbac_rate_limits (reset_at_ms)
        `);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS _rbac_rate_limits (
            key         TEXT   PRIMARY KEY,
            hits        INTEGER NOT NULL DEFAULT 0,
            reset_at_ms BIGINT  NOT NULL DEFAULT 0
          )
        `);
        await (db as PostgresDb).execute(sql`
          CREATE INDEX IF NOT EXISTS idx_rbac_rate_limits_reset_at_ms ON _rbac_rate_limits (reset_at_ms)
        `);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.38.0] Created _rbac_rate_limits (${dbType})`);
    },
    down: async (db) => {
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS _rbac_rate_limits`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS _rbac_rate_limits`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.38.0] Dropped _rbac_rate_limits');
    },
  },
  {
    version: '1.39.0',
    name: 'alerting_normalization',
    description: 'Normalize alerting into reusable metadata tables — notification_channels (where to deliver, secrets encrypted), alert_rules (what fires), alert_rule_channels (M:N), alert_events (history). Imports the existing fleet_alert_config blob into the well-known fleet rule + channels so the existing Fleet alert experience is unchanged.',
    up: async (db) => {
      const dbType = getDatabaseType();

      // --- Schema: four normalized tables (idempotent) -----------------------
      // Booleans are stored as INTEGER 0/1 in both dialects to avoid cross-dialect
      // boolean coercion differences; the service layer reads them as `=== 1`.
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS notification_channels (
            id         TEXT    PRIMARY KEY,
            name       TEXT    NOT NULL,
            type       TEXT    NOT NULL,
            config     TEXT    NOT NULL DEFAULT '{}',
            enabled    INTEGER NOT NULL DEFAULT 1,
            created_by TEXT,
            created_at INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0
          )
        `);
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS alert_rules (
            id              TEXT    PRIMARY KEY,
            name            TEXT    NOT NULL,
            source_type     TEXT    NOT NULL,
            config          TEXT    NOT NULL DEFAULT '{}',
            severity        TEXT    NOT NULL DEFAULT 'warning',
            enabled         INTEGER NOT NULL DEFAULT 1,
            ai_rca_enabled  INTEGER NOT NULL DEFAULT 0,
            ai_rca_model_id TEXT,
            created_at      INTEGER NOT NULL DEFAULT 0,
            updated_at      INTEGER NOT NULL DEFAULT 0
          )
        `);
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS alert_rule_channels (
            rule_id    TEXT NOT NULL,
            channel_id TEXT NOT NULL,
            PRIMARY KEY (rule_id, channel_id)
          )
        `);
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS alert_events (
            id           TEXT    PRIMARY KEY,
            rule_id      TEXT,
            severity     TEXT    NOT NULL DEFAULT 'warning',
            fired_at     INTEGER NOT NULL DEFAULT 0,
            payload      TEXT,
            delivered_to TEXT,
            resolved_at  INTEGER
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS idx_notification_channels_type ON notification_channels (type)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS idx_alert_rules_source_type ON alert_rules (source_type)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS idx_alert_rule_channels_channel_id ON alert_rule_channels (channel_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS idx_alert_events_fired_at ON alert_events (fired_at)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS idx_alert_events_rule_id ON alert_events (rule_id)`);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS notification_channels (
            id         TEXT    PRIMARY KEY,
            name       TEXT    NOT NULL,
            type       TEXT    NOT NULL,
            config     TEXT    NOT NULL DEFAULT '{}',
            enabled    INTEGER NOT NULL DEFAULT 1,
            created_by TEXT,
            created_at BIGINT  NOT NULL DEFAULT 0,
            updated_at BIGINT  NOT NULL DEFAULT 0
          )
        `);
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS alert_rules (
            id              TEXT    PRIMARY KEY,
            name            TEXT    NOT NULL,
            source_type     TEXT    NOT NULL,
            config          TEXT    NOT NULL DEFAULT '{}',
            severity        TEXT    NOT NULL DEFAULT 'warning',
            enabled         INTEGER NOT NULL DEFAULT 1,
            ai_rca_enabled  INTEGER NOT NULL DEFAULT 0,
            ai_rca_model_id TEXT,
            created_at      BIGINT  NOT NULL DEFAULT 0,
            updated_at      BIGINT  NOT NULL DEFAULT 0
          )
        `);
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS alert_rule_channels (
            rule_id    TEXT NOT NULL,
            channel_id TEXT NOT NULL,
            PRIMARY KEY (rule_id, channel_id)
          )
        `);
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS alert_events (
            id           TEXT    PRIMARY KEY,
            rule_id      TEXT,
            severity     TEXT    NOT NULL DEFAULT 'warning',
            fired_at     BIGINT  NOT NULL DEFAULT 0,
            payload      TEXT,
            delivered_to TEXT,
            resolved_at  BIGINT
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS idx_notification_channels_type ON notification_channels (type)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS idx_alert_rules_source_type ON alert_rules (source_type)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS idx_alert_rule_channels_channel_id ON alert_rule_channels (channel_id)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS idx_alert_events_fired_at ON alert_events (fired_at)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS idx_alert_events_rule_id ON alert_events (rule_id)`);
      }

      // --- Data migration: fleet_alert_config blob -> normalized rows --------
      // Read the legacy single-row blob (if the table exists / is seeded) and
      // project it onto the well-known fleet rule + its channels, encrypting the
      // (previously plaintext) secrets. Idempotent: inserts are guarded by the
      // fixed ids so re-running this migration is a no-op.
      let blob: Record<string, unknown> = {};
      try {
        let rows: Array<Record<string, unknown>> = [];
        if (dbType === 'sqlite') {
          rows = (db as SqliteDb).all(sql`SELECT config FROM fleet_alert_config WHERE id = 1 LIMIT 1`) as Array<Record<string, unknown>>;
        } else {
          const res = await (db as PostgresDb).execute(sql`SELECT config FROM fleet_alert_config WHERE id = 1 LIMIT 1`);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const anyRes = res as any;
          rows = (Array.isArray(anyRes) ? anyRes : anyRes.rows ?? []) as Array<Record<string, unknown>>;
        }
        const raw = rows[0]?.config;
        if (typeof raw === 'string' && raw.length > 0) {
          blob = JSON.parse(raw) as Record<string, unknown>;
        }
      } catch (err) {
        // No fleet_alert_config table/row, or unparseable blob — nothing to import.
        logger.info(
          { module: 'RBAC', phase: 'migration', err: err instanceof Error ? err.message : String(err) },
          '[Migration 1.39.0] No legacy fleet_alert_config to import (fresh install or empty)',
        );
      }

      if (Object.keys(blob).length > 0) {
        const { encryptSecret } = await import('../services/connections');
        const now = Date.now();
        const rulesRaw = (blob.rules ?? {}) as Record<string, unknown>;
        const num = (v: unknown): number => {
          const n = Number(v);
          return Number.isFinite(n) ? n : 0;
        };

        const ruleConfig = JSON.stringify({
          memoryPercent: num(rulesRaw.memoryPercent),
          queryMemoryGb: num(rulesRaw.queryMemoryGb),
          longQueryMin: num(rulesRaw.longQueryMin),
          partsEtaMin: num(rulesRaw.partsEtaMin),
        });
        const ruleEnabled = blob.enabled === false ? 0 : 1;
        const aiRcaEnabled = blob.aiRcaOnBreach === true ? 1 : 0;
        const aiRcaModelId =
          typeof blob.aiRcaModelId === 'string' && blob.aiRcaModelId ? blob.aiRcaModelId : null;

        const insertRule = async (): Promise<void> => {
          if (dbType === 'sqlite') {
            (db as SqliteDb).run(sql`
              INSERT OR IGNORE INTO alert_rules
                (id, name, source_type, config, severity, enabled, ai_rca_enabled, ai_rca_model_id, created_at, updated_at)
              VALUES ('fleet-default', 'Fleet thresholds', 'fleet_threshold', ${ruleConfig}, 'warning', ${ruleEnabled}, ${aiRcaEnabled}, ${aiRcaModelId}, ${now}, ${now})
            `);
          } else {
            await (db as PostgresDb).execute(sql`
              INSERT INTO alert_rules
                (id, name, source_type, config, severity, enabled, ai_rca_enabled, ai_rca_model_id, created_at, updated_at)
              VALUES ('fleet-default', 'Fleet thresholds', 'fleet_threshold', ${ruleConfig}, 'warning', ${ruleEnabled}, ${aiRcaEnabled}, ${aiRcaModelId}, ${now}, ${now})
              ON CONFLICT (id) DO NOTHING
            `);
          }
        };

        const insertChannel = async (
          id: string,
          name: string,
          type: string,
          config: string,
          enabled: number,
        ): Promise<void> => {
          if (dbType === 'sqlite') {
            (db as SqliteDb).run(sql`
              INSERT OR IGNORE INTO notification_channels (id, name, type, config, enabled, created_by, created_at, updated_at)
              VALUES (${id}, ${name}, ${type}, ${config}, ${enabled}, NULL, ${now}, ${now})
            `);
            (db as SqliteDb).run(sql`
              INSERT OR IGNORE INTO alert_rule_channels (rule_id, channel_id) VALUES ('fleet-default', ${id})
            `);
          } else {
            await (db as PostgresDb).execute(sql`
              INSERT INTO notification_channels (id, name, type, config, enabled, created_by, created_at, updated_at)
              VALUES (${id}, ${name}, ${type}, ${config}, ${enabled}, NULL, ${now}, ${now})
              ON CONFLICT (id) DO NOTHING
            `);
            await (db as PostgresDb).execute(sql`
              INSERT INTO alert_rule_channels (rule_id, channel_id) VALUES ('fleet-default', ${id})
              ON CONFLICT (rule_id, channel_id) DO NOTHING
            `);
          }
        };

        await insertRule();

        const slack = blob.slack as { webhookUrl?: unknown; enabled?: unknown } | undefined;
        if (slack?.webhookUrl) {
          await insertChannel(
            'fleet-slack',
            'Fleet Slack',
            'slack',
            JSON.stringify({ webhookUrl: encryptSecret(String(slack.webhookUrl)) }),
            slack.enabled === false ? 0 : 1,
          );
        }

        const gchat = blob.googleChat as { webhookUrl?: unknown; enabled?: unknown } | undefined;
        if (gchat?.webhookUrl) {
          await insertChannel(
            'fleet-google_chat',
            'Fleet Google Chat',
            'google_chat',
            JSON.stringify({ webhookUrl: encryptSecret(String(gchat.webhookUrl)) }),
            gchat.enabled === false ? 0 : 1,
          );
        }

        const email = blob.email as Record<string, unknown> | undefined;
        if (email?.user && email?.password && email?.to) {
          await insertChannel(
            'fleet-email',
            'Fleet Email',
            'email',
            JSON.stringify({
              host: String(email.host ?? 'smtp.gmail.com'),
              port: num(email.port) || 465,
              secure: email.secure !== undefined ? Boolean(email.secure) : true,
              user: String(email.user),
              password: encryptSecret(String(email.password)),
              from: String(email.from ?? email.user),
              to: String(email.to),
            }),
            email.enabled === false ? 0 : 1,
          );
        }
      }

      // Seed the alerting permissions and grant them: super_admin gets view +
      // edit + delete, admin gets view + edit (delete is super-admin only).
      const { seedPermissions } = await import('../services/seed');
      const permissionIdMap = await seedPermissions();
      const viewId = permissionIdMap.get('alerting:view');
      const editId = permissionIdMap.get('alerting:edit');
      const deleteId = permissionIdMap.get('alerting:delete');
      if (viewId && editId && deleteId) {
        const { SYSTEM_ROLES } = await import('../schema/base');
        const { randomUUID } = await import('crypto');
        const grants: Array<{ role: string; perms: string[] }> = [
          { role: SYSTEM_ROLES.SUPER_ADMIN, perms: [viewId, editId, deleteId] },
          { role: SYSTEM_ROLES.ADMIN, perms: [viewId, editId] },
        ];
        for (const { role: roleName, perms } of grants) {
          let roleRows: Array<{ id: string }>;
          if (dbType === 'sqlite') {
            roleRows = (db as SqliteDb).all(sql`SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1`) as Array<{ id: string }>;
          } else {
            const res = await (db as PostgresDb).execute(sql`SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1`);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const anyRes = res as any;
            roleRows = (Array.isArray(anyRes) ? anyRes : anyRes.rows ?? []) as Array<{ id: string }>;
          }
          if (roleRows.length === 0) continue;
          const roleId = roleRows[0].id;
          for (const permId of perms) {
            let existing: Array<unknown>;
            if (dbType === 'sqlite') {
              existing = (db as SqliteDb).all(sql`SELECT 1 FROM rbac_role_permissions WHERE role_id = ${roleId} AND permission_id = ${permId} LIMIT 1`);
            } else {
              const res = await (db as PostgresDb).execute(sql`SELECT 1 FROM rbac_role_permissions WHERE role_id = ${roleId} AND permission_id = ${permId} LIMIT 1`);
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const anyRes = res as any;
              existing = (Array.isArray(anyRes) ? anyRes : anyRes.rows ?? []) as Array<unknown>;
            }
            if (existing.length > 0) continue;
            const rpId = randomUUID();
            if (dbType === 'sqlite') {
              (db as SqliteDb).run(sql`INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at) VALUES (${rpId}, ${roleId}, ${permId}, ${Math.floor(Date.now() / 1000)})`);
            } else {
              await (db as PostgresDb).execute(sql`INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at) VALUES (${rpId}, ${roleId}, ${permId}, ${new Date().toISOString()})`);
            }
          }
        }
      } else {
        logger.error({ module: 'RBAC', phase: 'migration' }, '[Migration 1.39.0] Failed to resolve alerting permission IDs');
      }

      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.39.0] Created normalized alerting tables + permissions (${dbType})`);
    },
    down: async (db) => {
      const dbType = getDatabaseType();
      const tables = ['alert_events', 'alert_rule_channels', 'alert_rules', 'notification_channels'];
      for (const t of tables) {
        if (dbType === 'sqlite') {
          (db as SqliteDb).run(sql.raw(`DROP TABLE IF EXISTS ${t}`));
        } else {
          await (db as PostgresDb).execute(sql.raw(`DROP TABLE IF EXISTS ${t}`));
        }
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.39.0] Dropped normalized alerting tables');
    },
  },
  {
    version: '1.39.1',
    name: 'drop_legacy_fleet_alert_config',
    description: 'Drop the legacy fleet_alert_config blob table. Its contents were imported into the normalized alerting tables by 1.39.0; this destructive step is split into its own migration so a failed import never reaches the drop.',
    up: async (db) => {
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`DROP TABLE IF EXISTS fleet_alert_config`);
      } else {
        await (db as PostgresDb).execute(sql`DROP TABLE IF EXISTS fleet_alert_config`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.39.1] Dropped legacy fleet_alert_config (${dbType})`);
    },
    down: async () => { /* forward-only */ },
  },
  {
    version: '1.40.0',
    name: 'scheduled_queries',
    description: 'Scheduled Queries (DataOps backbone): scheduled_queries (definitions + per-row scheduler lease), scheduled_query_runs (immutable run history + reaper deadline), scheduled_query_channels (M:N to notification_channels), scheduled_query_outbox (crash-safe at-least-once notification/export delivery). Seeds the scheduled_queries:view|edit|delete|run|write|view_all permissions (super_admin + admin).',
    up: async (db) => {
      const dbType = getDatabaseType();

      // Booleans + millisecond timestamps are stored as INTEGER (SQLite) /
      // BIGINT (PostgreSQL); the service layer reads booleans as `=== 1` and
      // always supplies Date.now() millisecond timestamps. Mirrors the 1.39.0
      // alerting migration exactly. Idempotent via IF NOT EXISTS.
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS scheduled_queries (
            id              TEXT    PRIMARY KEY NOT NULL,
            name            TEXT    NOT NULL,
            description     TEXT,
            kind            TEXT    NOT NULL DEFAULT 'sql_query',
            connection_id   TEXT    NOT NULL,
            query           TEXT    NOT NULL,
            enabled         INTEGER NOT NULL DEFAULT 1,
            frequency       TEXT    NOT NULL DEFAULT 'daily',
            hour            INTEGER NOT NULL DEFAULT 8,
            day_of_week     INTEGER NOT NULL DEFAULT 1,
            day_of_month    INTEGER NOT NULL DEFAULT 1,
            cron_expr       TEXT,
            alert_config    TEXT,
            export_enabled  INTEGER NOT NULL DEFAULT 0,
            severity        TEXT    NOT NULL DEFAULT 'warning',
            output_mode     TEXT    NOT NULL DEFAULT 'none',
            dest_database   TEXT,
            dest_table      TEXT,
            output_config   TEXT,
            max_rows        INTEGER NOT NULL DEFAULT 100,
            timeout_secs    INTEGER NOT NULL DEFAULT 60,
            use_final       INTEGER NOT NULL DEFAULT 0,
            seq_consistency INTEGER NOT NULL DEFAULT 0,
            last_run_at     INTEGER NOT NULL DEFAULT 0,
            last_run_by     TEXT,
            max_attempts    INTEGER NOT NULL DEFAULT 2,
            retention_days  INTEGER NOT NULL DEFAULT 90,
            created_by      TEXT,
            created_at      INTEGER NOT NULL DEFAULT 0,
            updated_at      INTEGER NOT NULL DEFAULT 0
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS sq_enabled_idx ON scheduled_queries (enabled)`);
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS scheduled_query_runs (
            id              TEXT    PRIMARY KEY NOT NULL,
            query_id        TEXT    NOT NULL REFERENCES scheduled_queries(id) ON DELETE CASCADE,
            trigger         TEXT    NOT NULL,
            status          TEXT    NOT NULL,
            slot_at         INTEGER NOT NULL,
            attempt         INTEGER NOT NULL DEFAULT 1,
            runner_id       TEXT,
            deadline        INTEGER,
            row_count       INTEGER,
            truncated       INTEGER NOT NULL DEFAULT 0,
            written_rows    INTEGER,
            result_json     TEXT,
            condition_value TEXT,
            condition_met   INTEGER,
            duration_ms     INTEGER,
            message         TEXT,
            notified        INTEGER NOT NULL DEFAULT 0,
            started_at      INTEGER NOT NULL DEFAULT 0,
            finished_at     INTEGER
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS sq_runs_query_idx  ON scheduled_query_runs (query_id, started_at)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS sq_runs_status_idx ON scheduled_query_runs (status, deadline)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS sq_runs_slot_idx   ON scheduled_query_runs (query_id, slot_at)`);
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS scheduled_query_channels (
            query_id   TEXT NOT NULL REFERENCES scheduled_queries(id) ON DELETE CASCADE,
            channel_id TEXT NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
            PRIMARY KEY (query_id, channel_id)
          )
        `);
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS scheduled_query_outbox (
            id         TEXT    PRIMARY KEY NOT NULL,
            run_id     TEXT    NOT NULL REFERENCES scheduled_query_runs(id) ON DELETE CASCADE,
            query_id   TEXT    NOT NULL REFERENCES scheduled_queries(id) ON DELETE CASCADE,
            kind       TEXT    NOT NULL,
            dedup_key  TEXT    NOT NULL,
            payload    TEXT    NOT NULL,
            status     TEXT    NOT NULL DEFAULT 'pending',
            locked_by  TEXT,
            locked_at  INTEGER,
            attempts   INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL DEFAULT 0,
            sent_at    INTEGER
          )
        `);
        (db as SqliteDb).run(sql`CREATE UNIQUE INDEX IF NOT EXISTS sq_outbox_dedup_idx  ON scheduled_query_outbox (dedup_key)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS sq_outbox_status_idx ON scheduled_query_outbox (status, locked_at)`);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS scheduled_queries (
            id              TEXT    PRIMARY KEY NOT NULL,
            name            TEXT    NOT NULL,
            description     TEXT,
            kind            TEXT    NOT NULL DEFAULT 'sql_query',
            connection_id   TEXT    NOT NULL,
            query           TEXT    NOT NULL,
            enabled         INTEGER NOT NULL DEFAULT 1,
            frequency       TEXT    NOT NULL DEFAULT 'daily',
            hour            INTEGER NOT NULL DEFAULT 8,
            day_of_week     INTEGER NOT NULL DEFAULT 1,
            day_of_month    INTEGER NOT NULL DEFAULT 1,
            cron_expr       TEXT,
            alert_config    TEXT,
            export_enabled  INTEGER NOT NULL DEFAULT 0,
            severity        TEXT    NOT NULL DEFAULT 'warning',
            output_mode     TEXT    NOT NULL DEFAULT 'none',
            dest_database   TEXT,
            dest_table      TEXT,
            output_config   TEXT,
            max_rows        INTEGER NOT NULL DEFAULT 100,
            timeout_secs    INTEGER NOT NULL DEFAULT 60,
            use_final       INTEGER NOT NULL DEFAULT 0,
            seq_consistency INTEGER NOT NULL DEFAULT 0,
            last_run_at     BIGINT  NOT NULL DEFAULT 0,
            last_run_by     TEXT,
            max_attempts    INTEGER NOT NULL DEFAULT 2,
            retention_days  INTEGER NOT NULL DEFAULT 90,
            created_by      TEXT,
            created_at      BIGINT  NOT NULL DEFAULT 0,
            updated_at      BIGINT  NOT NULL DEFAULT 0
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS sq_enabled_idx ON scheduled_queries (enabled)`);
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS scheduled_query_runs (
            id              TEXT    PRIMARY KEY NOT NULL,
            query_id        TEXT    NOT NULL REFERENCES scheduled_queries(id) ON DELETE CASCADE,
            trigger         TEXT    NOT NULL,
            status          TEXT    NOT NULL,
            slot_at         BIGINT  NOT NULL,
            attempt         INTEGER NOT NULL DEFAULT 1,
            runner_id       TEXT,
            deadline        BIGINT,
            row_count       BIGINT,
            truncated       INTEGER NOT NULL DEFAULT 0,
            written_rows    BIGINT,
            result_json     TEXT,
            condition_value TEXT,
            condition_met   INTEGER,
            duration_ms     BIGINT,
            message         TEXT,
            notified        INTEGER NOT NULL DEFAULT 0,
            started_at      BIGINT  NOT NULL DEFAULT 0,
            finished_at     BIGINT
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS sq_runs_query_idx  ON scheduled_query_runs (query_id, started_at)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS sq_runs_status_idx ON scheduled_query_runs (status, deadline)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS sq_runs_slot_idx   ON scheduled_query_runs (query_id, slot_at)`);
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS scheduled_query_channels (
            query_id   TEXT NOT NULL REFERENCES scheduled_queries(id) ON DELETE CASCADE,
            channel_id TEXT NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
            PRIMARY KEY (query_id, channel_id)
          )
        `);
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS scheduled_query_outbox (
            id         TEXT    PRIMARY KEY NOT NULL,
            run_id     TEXT    NOT NULL REFERENCES scheduled_query_runs(id) ON DELETE CASCADE,
            query_id   TEXT    NOT NULL REFERENCES scheduled_queries(id) ON DELETE CASCADE,
            kind       TEXT    NOT NULL,
            dedup_key  TEXT    NOT NULL,
            payload    TEXT    NOT NULL,
            status     TEXT    NOT NULL DEFAULT 'pending',
            locked_by  TEXT,
            locked_at  BIGINT,
            attempts   INTEGER NOT NULL DEFAULT 0,
            created_at BIGINT  NOT NULL DEFAULT 0,
            sent_at    BIGINT
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS sq_outbox_dedup_idx  ON scheduled_query_outbox (dedup_key)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS sq_outbox_status_idx ON scheduled_query_outbox (status, locked_at)`);
      }

      // Seed + grant the five scheduled_queries permissions. super_admin and
      // admin both receive the full set (materialize :write included): mirrors
      // the explicit-grant approach of 1.39.0 so existing installs upgrade
      // correctly (DEFAULT_ROLE_PERMISSIONS only seeds fresh roles).
      const { seedPermissions } = await import('../services/seed');
      const permissionIdMap = await seedPermissions();
      const permNames = [
        'scheduled_queries:view',
        'scheduled_queries:edit',
        'scheduled_queries:delete',
        'scheduled_queries:run',
        'scheduled_queries:write',
        'scheduled_queries:view_all',
      ];
      const permIds = permNames.map((n) => permissionIdMap.get(n));
      if (permIds.every((id): id is string => typeof id === 'string')) {
        const { SYSTEM_ROLES } = await import('../schema/base');
        const { randomUUID } = await import('crypto');
        const grants: Array<{ role: string; perms: string[] }> = [
          { role: SYSTEM_ROLES.SUPER_ADMIN, perms: permIds },
          { role: SYSTEM_ROLES.ADMIN, perms: permIds },
        ];
        for (const { role: roleName, perms } of grants) {
          let roleRows: Array<{ id: string }>;
          if (dbType === 'sqlite') {
            roleRows = (db as SqliteDb).all(sql`SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1`) as Array<{ id: string }>;
          } else {
            const res = await (db as PostgresDb).execute(sql`SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1`);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const anyRes = res as any;
            roleRows = (Array.isArray(anyRes) ? anyRes : anyRes.rows ?? []) as Array<{ id: string }>;
          }
          if (roleRows.length === 0) continue;
          const roleId = roleRows[0].id;
          for (const permId of perms) {
            let existing: Array<unknown>;
            if (dbType === 'sqlite') {
              existing = (db as SqliteDb).all(sql`SELECT 1 FROM rbac_role_permissions WHERE role_id = ${roleId} AND permission_id = ${permId} LIMIT 1`);
            } else {
              const res = await (db as PostgresDb).execute(sql`SELECT 1 FROM rbac_role_permissions WHERE role_id = ${roleId} AND permission_id = ${permId} LIMIT 1`);
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const anyRes = res as any;
              existing = (Array.isArray(anyRes) ? anyRes : anyRes.rows ?? []) as Array<unknown>;
            }
            if (existing.length > 0) continue;
            const rpId = randomUUID();
            if (dbType === 'sqlite') {
              (db as SqliteDb).run(sql`INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at) VALUES (${rpId}, ${roleId}, ${permId}, ${Math.floor(Date.now() / 1000)})`);
            } else {
              await (db as PostgresDb).execute(sql`INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at) VALUES (${rpId}, ${roleId}, ${permId}, ${new Date().toISOString()})`);
            }
          }
        }
      } else {
        logger.error({ module: 'RBAC', phase: 'migration' }, '[Migration 1.40.0] Failed to resolve scheduled_queries permission IDs');
      }

      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.40.0] Created scheduled_queries tables + permissions (${dbType})`);
    },
    down: async (db) => {
      const dbType = getDatabaseType();
      const tables = ['scheduled_query_outbox', 'scheduled_query_channels', 'scheduled_query_runs', 'scheduled_queries'];
      for (const t of tables) {
        if (dbType === 'sqlite') {
          (db as SqliteDb).run(sql.raw(`DROP TABLE IF EXISTS ${t}`));
        } else {
          await (db as PostgresDb).execute(sql.raw(`DROP TABLE IF EXISTS ${t}`));
        }
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.40.0] Dropped scheduled_queries tables');
    },
  },
  {
    version: '1.44.0',
    name: 'data_health_promises',
    description: 'Add timezone-aware schedules and Data Health promise, check, metric sample, incident, and incident-event metadata with independent RBAC permissions.',
    up: async (db) => {
      const dbType = getDatabaseType();

      if (dbType === 'sqlite') {
        try {
          (db as SqliteDb).run(sql`ALTER TABLE scheduled_queries ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC'`);
        } catch (error) {
          if (!isDuplicateColumnError(error)) throw error;
        }
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS data_health_promises (
            id                 TEXT    PRIMARY KEY NOT NULL,
            scheduled_query_id TEXT   NOT NULL REFERENCES scheduled_queries(id) ON DELETE CASCADE,
            name               TEXT    NOT NULL,
            description        TEXT,
            connection_id      TEXT    NOT NULL,
            source_type        TEXT    NOT NULL DEFAULT 'table',
            database_name      TEXT,
            table_name         TEXT,
            source_query       TEXT,
            event_time_column  TEXT,
            row_filter         TEXT,
            owner_id           TEXT,
            criticality        TEXT    NOT NULL DEFAULT 'standard',
            timezone           TEXT    NOT NULL DEFAULT 'UTC',
            runbook_url        TEXT,
            enabled            INTEGER NOT NULL DEFAULT 1,
            status             TEXT    NOT NULL DEFAULT 'unknown',
            grace_secs         INTEGER NOT NULL DEFAULT 0,
            breach_after       INTEGER NOT NULL DEFAULT 2,
            recover_after      INTEGER NOT NULL DEFAULT 2,
            retention_days     INTEGER NOT NULL DEFAULT 90,
            schema_snapshot    TEXT,
            last_evaluated_at  INTEGER,
            last_healthy_at    INTEGER,
            created_by         TEXT,
            created_at         INTEGER NOT NULL DEFAULT 0,
            updated_at         INTEGER NOT NULL DEFAULT 0
          )
        `);
        (db as SqliteDb).run(sql`CREATE UNIQUE INDEX IF NOT EXISTS dh_promises_job_idx ON data_health_promises (scheduled_query_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS dh_promises_owner_idx ON data_health_promises (owner_id, status)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS dh_promises_connection_idx ON data_health_promises (connection_id)`);
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS data_health_promise_checks (
            id          TEXT    PRIMARY KEY NOT NULL,
            promise_id  TEXT    NOT NULL REFERENCES data_health_promises(id) ON DELETE CASCADE,
            check_key   TEXT    NOT NULL,
            type        TEXT    NOT NULL,
            name        TEXT    NOT NULL,
            severity    TEXT    NOT NULL DEFAULT 'warning',
            config      TEXT    NOT NULL,
            enabled     INTEGER NOT NULL DEFAULT 1,
            position    INTEGER NOT NULL DEFAULT 0,
            created_at  INTEGER NOT NULL DEFAULT 0,
            updated_at  INTEGER NOT NULL DEFAULT 0,
            UNIQUE (promise_id, check_key)
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS dh_promise_checks_promise_idx ON data_health_promise_checks (promise_id, position)`);
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS data_health_samples (
            id             TEXT PRIMARY KEY NOT NULL,
            promise_id     TEXT NOT NULL REFERENCES data_health_promises(id) ON DELETE CASCADE,
            check_id       TEXT NOT NULL REFERENCES data_health_promise_checks(id) ON DELETE CASCADE,
            run_id         TEXT,
            origin         TEXT NOT NULL DEFAULT 'live',
            outcome        TEXT NOT NULL,
            observed_value REAL,
            expected_lower REAL,
            expected_upper REAL,
            evidence       TEXT,
            slot_at        INTEGER NOT NULL,
            created_at     INTEGER NOT NULL DEFAULT 0,
            UNIQUE (check_id, slot_at, origin)
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS dh_samples_promise_slot_idx ON data_health_samples (promise_id, slot_at)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS dh_samples_check_slot_idx ON data_health_samples (check_id, slot_at)`);
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS data_health_incidents (
            id                TEXT PRIMARY KEY NOT NULL,
            promise_id        TEXT NOT NULL REFERENCES data_health_promises(id) ON DELETE CASCADE,
            status            TEXT NOT NULL DEFAULT 'open',
            severity          TEXT NOT NULL,
            kind              TEXT NOT NULL DEFAULT 'data',
            summary           TEXT NOT NULL,
            opened_at         INTEGER NOT NULL,
            acknowledged_by   TEXT,
            acknowledged_at   INTEGER,
            snoozed_until      INTEGER,
            recovered_at      INTEGER,
            last_event_at     INTEGER NOT NULL,
            created_at        INTEGER NOT NULL DEFAULT 0,
            updated_at        INTEGER NOT NULL DEFAULT 0
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS dh_incidents_promise_idx ON data_health_incidents (promise_id, opened_at)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS dh_incidents_status_idx ON data_health_incidents (status, severity, last_event_at)`);
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS data_health_incident_events (
            id          TEXT PRIMARY KEY NOT NULL,
            incident_id TEXT NOT NULL REFERENCES data_health_incidents(id) ON DELETE CASCADE,
            type        TEXT NOT NULL,
            actor_id    TEXT,
            run_id      TEXT,
            payload     TEXT,
            created_at  INTEGER NOT NULL DEFAULT 0
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS dh_incident_events_idx ON data_health_incident_events (incident_id, created_at)`);
      } else {
        await (db as PostgresDb).execute(sql`ALTER TABLE scheduled_queries ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'UTC'`);
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS data_health_promises (
            id                 TEXT    PRIMARY KEY NOT NULL,
            scheduled_query_id TEXT   NOT NULL REFERENCES scheduled_queries(id) ON DELETE CASCADE,
            name               TEXT    NOT NULL,
            description        TEXT,
            connection_id      TEXT    NOT NULL,
            source_type        TEXT    NOT NULL DEFAULT 'table',
            database_name      TEXT,
            table_name         TEXT,
            source_query       TEXT,
            event_time_column  TEXT,
            row_filter         TEXT,
            owner_id           TEXT,
            criticality        TEXT    NOT NULL DEFAULT 'standard',
            timezone           TEXT    NOT NULL DEFAULT 'UTC',
            runbook_url        TEXT,
            enabled            INTEGER NOT NULL DEFAULT 1,
            status             TEXT    NOT NULL DEFAULT 'unknown',
            grace_secs         INTEGER NOT NULL DEFAULT 0,
            breach_after       INTEGER NOT NULL DEFAULT 2,
            recover_after      INTEGER NOT NULL DEFAULT 2,
            retention_days     INTEGER NOT NULL DEFAULT 90,
            schema_snapshot    TEXT,
            last_evaluated_at  BIGINT,
            last_healthy_at    BIGINT,
            created_by         TEXT,
            created_at         BIGINT  NOT NULL DEFAULT 0,
            updated_at         BIGINT  NOT NULL DEFAULT 0
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS dh_promises_job_idx ON data_health_promises (scheduled_query_id)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS dh_promises_owner_idx ON data_health_promises (owner_id, status)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS dh_promises_connection_idx ON data_health_promises (connection_id)`);
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS data_health_promise_checks (
            id          TEXT    PRIMARY KEY NOT NULL,
            promise_id  TEXT    NOT NULL REFERENCES data_health_promises(id) ON DELETE CASCADE,
            check_key   TEXT    NOT NULL,
            type        TEXT    NOT NULL,
            name        TEXT    NOT NULL,
            severity    TEXT    NOT NULL DEFAULT 'warning',
            config      TEXT    NOT NULL,
            enabled     INTEGER NOT NULL DEFAULT 1,
            position    INTEGER NOT NULL DEFAULT 0,
            created_at  BIGINT  NOT NULL DEFAULT 0,
            updated_at  BIGINT  NOT NULL DEFAULT 0,
            UNIQUE (promise_id, check_key)
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS dh_promise_checks_promise_idx ON data_health_promise_checks (promise_id, position)`);
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS data_health_samples (
            id               TEXT PRIMARY KEY NOT NULL,
            promise_id       TEXT NOT NULL REFERENCES data_health_promises(id) ON DELETE CASCADE,
            check_id         TEXT NOT NULL REFERENCES data_health_promise_checks(id) ON DELETE CASCADE,
            run_id           TEXT,
            origin           TEXT NOT NULL DEFAULT 'live',
            outcome          TEXT NOT NULL,
            observed_value   DOUBLE PRECISION,
            expected_lower   DOUBLE PRECISION,
            expected_upper   DOUBLE PRECISION,
            evidence         TEXT,
            slot_at          BIGINT NOT NULL,
            created_at       BIGINT NOT NULL DEFAULT 0,
            UNIQUE (check_id, slot_at, origin)
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS dh_samples_promise_slot_idx ON data_health_samples (promise_id, slot_at)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS dh_samples_check_slot_idx ON data_health_samples (check_id, slot_at)`);
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS data_health_incidents (
            id                TEXT PRIMARY KEY NOT NULL,
            promise_id        TEXT NOT NULL REFERENCES data_health_promises(id) ON DELETE CASCADE,
            status            TEXT NOT NULL DEFAULT 'open',
            severity          TEXT NOT NULL,
            kind              TEXT NOT NULL DEFAULT 'data',
            summary           TEXT NOT NULL,
            opened_at         BIGINT NOT NULL,
            acknowledged_by   TEXT,
            acknowledged_at   BIGINT,
            snoozed_until      BIGINT,
            recovered_at      BIGINT,
            last_event_at     BIGINT NOT NULL,
            created_at        BIGINT NOT NULL DEFAULT 0,
            updated_at        BIGINT NOT NULL DEFAULT 0
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS dh_incidents_promise_idx ON data_health_incidents (promise_id, opened_at)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS dh_incidents_status_idx ON data_health_incidents (status, severity, last_event_at)`);
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS data_health_incident_events (
            id          TEXT PRIMARY KEY NOT NULL,
            incident_id TEXT NOT NULL REFERENCES data_health_incidents(id) ON DELETE CASCADE,
            type        TEXT NOT NULL,
            actor_id    TEXT,
            run_id      TEXT,
            payload     TEXT,
            created_at  BIGINT NOT NULL DEFAULT 0
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS dh_incident_events_idx ON data_health_incident_events (incident_id, created_at)`);
      }

      const { seedPermissions } = await import('../services/seed');
      const permissionIdMap = await seedPermissions();
      const permNames = [
        'data_health:view',
        'data_health:edit',
        'data_health:delete',
        'data_health:run',
        'data_health:view_all',
      ];
      const permIds = permNames.map((name) => permissionIdMap.get(name));
      if (!permIds.every((id): id is string => typeof id === 'string')) {
        throw new Error('Failed to resolve Data Health permission IDs');
      }

      for (const roleName of [SYSTEM_ROLES.SUPER_ADMIN, SYSTEM_ROLES.ADMIN]) {
        let roleRows: Array<{ id: string }>;
        if (dbType === 'sqlite') {
          roleRows = (db as SqliteDb).all(sql`SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1`) as Array<{ id: string }>;
        } else {
          const result = await (db as PostgresDb).execute(sql`SELECT id FROM rbac_roles WHERE name = ${roleName} LIMIT 1`);
          const rows = result as unknown as { rows?: Array<{ id: string }> };
          roleRows = Array.isArray(result) ? result as unknown as Array<{ id: string }> : rows.rows ?? [];
        }
        if (roleRows.length === 0) continue;
        for (const permissionId of permIds) {
          const roleId = roleRows[0].id;
          let exists: boolean;
          if (dbType === 'sqlite') {
            exists = (db as SqliteDb).all(sql`SELECT 1 FROM rbac_role_permissions WHERE role_id = ${roleId} AND permission_id = ${permissionId} LIMIT 1`).length > 0;
          } else {
            const result = await (db as PostgresDb).execute(sql`SELECT 1 FROM rbac_role_permissions WHERE role_id = ${roleId} AND permission_id = ${permissionId} LIMIT 1`);
            const rows = result as unknown as { rows?: Array<unknown> };
            exists = (Array.isArray(result) ? result : rows.rows ?? []).length > 0;
          }
          if (exists) continue;
          const id = randomUUID();
          if (dbType === 'sqlite') {
            (db as SqliteDb).run(sql`INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at) VALUES (${id}, ${roleId}, ${permissionId}, ${Math.floor(Date.now() / 1000)})`);
          } else {
            await (db as PostgresDb).execute(sql`INSERT INTO rbac_role_permissions (id, role_id, permission_id, created_at) VALUES (${id}, ${roleId}, ${permissionId}, ${new Date().toISOString()})`);
          }
        }
      }

      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.44.0] Created Data Health Promise schema + permissions (${dbType})`);
    },
    down: async () => { /* forward-only */ },
  },
  {
    version: '1.44.1',
    name: 'data_health_event_time_config',
    description: 'Persist explicit Data Health event-time type, encoding, timezone, and string-format semantics so every monitored value is normalized to UTC deterministically.',
    up: async (db) => {
      const dbType = getDatabaseType();
      const columns = [
        { name: 'event_time_type', sqliteType: 'TEXT', pgType: 'TEXT' },
        { name: 'event_time_encoding', sqliteType: "TEXT NOT NULL DEFAULT 'auto'", pgType: "TEXT NOT NULL DEFAULT 'auto'" },
        { name: 'event_time_timezone', sqliteType: 'TEXT', pgType: 'TEXT' },
        { name: 'event_time_format', sqliteType: "TEXT NOT NULL DEFAULT 'best_effort'", pgType: "TEXT NOT NULL DEFAULT 'best_effort'" },
      ];
      for (const column of columns) {
        if (dbType === 'sqlite') {
          try {
            (db as SqliteDb).run(sql.raw(`ALTER TABLE data_health_promises ADD COLUMN ${column.name} ${column.sqliteType}`));
          } catch (error) {
            if (!isDuplicateColumnError(error)) throw error;
          }
        } else {
          await (db as PostgresDb).execute(sql.raw(`ALTER TABLE data_health_promises ADD COLUMN IF NOT EXISTS ${column.name} ${column.pgType}`));
        }
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.44.1] Added explicit Data Health event-time semantics (${dbType})`);
    },
    down: async () => { /* forward-only */ },
  },
  {
    version: '1.45.0',
    name: 'query_history_metadata',
    description: 'Persist each user\'s bounded Explorer query execution history in the metadata database so it survives browser and device changes.',
    up: async (db) => {
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_query_history (
            id              TEXT PRIMARY KEY NOT NULL,
            user_id         TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            query           TEXT NOT NULL,
            connection_id   TEXT,
            connection_name TEXT,
            executed_at     INTEGER NOT NULL,
            duration_ms     INTEGER NOT NULL DEFAULT 0,
            row_count       INTEGER NOT NULL DEFAULT 0,
            status          TEXT NOT NULL,
            error           TEXT,
            created_at      INTEGER NOT NULL DEFAULT 0
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS query_history_user_time_idx ON rbac_query_history (user_id, executed_at DESC)`);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_query_history (
            id              TEXT PRIMARY KEY NOT NULL,
            user_id         TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            query           TEXT NOT NULL,
            connection_id   TEXT,
            connection_name VARCHAR(255),
            executed_at     BIGINT NOT NULL,
            duration_ms     BIGINT NOT NULL DEFAULT 0,
            row_count       BIGINT NOT NULL DEFAULT 0,
            status          VARCHAR(20) NOT NULL,
            error           TEXT,
            created_at      BIGINT NOT NULL DEFAULT 0
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS query_history_user_time_idx ON rbac_query_history (user_id, executed_at DESC)`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.45.0] Created metadata query history (${dbType})`);
    },
    down: async () => { /* forward-only */ },
  },
  {
    version: '1.46.0',
    name: 'ai_model_runtime_params',
    description: 'Add a nullable params JSON column to rbac_ai_models so admins can tune per-model runtime parameters (sampling, token limits, timeouts, recursion limit); NULL keeps the built-in defaults.',
    up: async (db) => {
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        try {
          (db as SqliteDb).run(sql.raw(`ALTER TABLE rbac_ai_models ADD COLUMN params TEXT`));
        } catch (error) {
          if (!isDuplicateColumnError(error)) throw error;
        }
      } else {
        await (db as PostgresDb).execute(sql.raw(`ALTER TABLE rbac_ai_models ADD COLUMN IF NOT EXISTS params JSONB`));
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.46.0] Added runtime params column to rbac_ai_models (${dbType})`);
    },
    down: async () => { /* forward-only */ },
  },
  {
    version: '1.47.0',
    name: 'data_health_upstream_job',
    description: 'Add a nullable upstream_job_id column to data_health_promises linking an event-triggered promise to the materializing scheduled query it evaluates after; NULL keeps cron/manual cadence behavior.',
    up: async (db) => {
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        try {
          (db as SqliteDb).run(sql.raw(`ALTER TABLE data_health_promises ADD COLUMN upstream_job_id TEXT`));
        } catch (error) {
          if (!isDuplicateColumnError(error)) throw error;
        }
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS data_health_promises_upstream_idx ON data_health_promises (upstream_job_id)`);
      } else {
        await (db as PostgresDb).execute(sql.raw(`ALTER TABLE data_health_promises ADD COLUMN IF NOT EXISTS upstream_job_id TEXT`));
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS data_health_promises_upstream_idx ON data_health_promises (upstream_job_id)`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.47.0] Added upstream_job_id to data_health_promises (${dbType})`);
    },
    down: async () => { /* forward-only */ },
  },
  {
    version: '1.48.0',
    name: 'saml_shared_handoff_state',
    description: 'ADR 0010 — move the SAML token-handoff codes and the assertion replay cache out of process memory into shared tables, so the ACS POST and the SPA code exchange can land on different replicas and replay protection is global rather than per-pod.',
    up: async (db) => {
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_saml_handoff_codes (
            code       TEXT PRIMARY KEY NOT NULL,
            payload    TEXT    NOT NULL,
            expires_at INTEGER NOT NULL
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS saml_handoff_codes_expiry_idx ON rbac_saml_handoff_codes (expires_at)`);
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_saml_assertions_seen (
            assertion_id TEXT PRIMARY KEY NOT NULL,
            expires_at   INTEGER NOT NULL
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS saml_assertions_seen_expiry_idx ON rbac_saml_assertions_seen (expires_at)`);
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_saml_request_ids (
            request_id TEXT PRIMARY KEY NOT NULL,
            value      TEXT    NOT NULL,
            expires_at INTEGER NOT NULL
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS saml_request_ids_expiry_idx ON rbac_saml_request_ids (expires_at)`);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_saml_handoff_codes (
            code       TEXT PRIMARY KEY NOT NULL,
            payload    TEXT   NOT NULL,
            expires_at BIGINT NOT NULL
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS saml_handoff_codes_expiry_idx ON rbac_saml_handoff_codes (expires_at)`);
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_saml_assertions_seen (
            assertion_id TEXT PRIMARY KEY NOT NULL,
            expires_at   BIGINT NOT NULL
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS saml_assertions_seen_expiry_idx ON rbac_saml_assertions_seen (expires_at)`);
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_saml_request_ids (
            request_id TEXT PRIMARY KEY NOT NULL,
            value      TEXT   NOT NULL,
            expires_at BIGINT NOT NULL
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS saml_request_ids_expiry_idx ON rbac_saml_request_ids (expires_at)`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.48.0] Created shared SAML handoff/replay/request-id tables (${dbType})`);
    },
    down: async () => { /* forward-only */ },
  },
  {
    version: '1.49.0',
    name: 'auth_config_generation',
    description: 'ADR 0010 — single-row monotonic generation counter bumped on every SSO/auth admin mutation. Replicas poll it and rebuild their in-process SSO and password-login caches when it moves, so a config change propagates instead of applying only on the pod that served the mutation.',
    up: async (db) => {
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_config_generation (
            id         INTEGER PRIMARY KEY,
            generation INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0
          )
        `);
        (db as SqliteDb).run(sql`
          INSERT OR IGNORE INTO rbac_config_generation (id, generation, updated_at) VALUES (1, 0, 0)
        `);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_config_generation (
            id         INTEGER PRIMARY KEY,
            generation BIGINT NOT NULL DEFAULT 0,
            updated_at BIGINT NOT NULL DEFAULT 0
          )
        `);
        await (db as PostgresDb).execute(sql`
          INSERT INTO rbac_config_generation (id, generation, updated_at) VALUES (1, 0, 0)
          ON CONFLICT (id) DO NOTHING
        `);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.49.0] Created rbac_config_generation (${dbType})`);
    },
    down: async () => { /* forward-only */ },
  },
  {
    version: '1.50.0',
    name: 'fleet_alert_latches',
    description: 'ADR 0010 — persist the fleet alerter per-(node, rule) breach latches and the autonomous-RCA cooldown, so poller-lease failover resumes the latch state instead of re-arming from empty and re-firing every still-breaching condition after a rollout.',
    up: async (db) => {
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS fleet_alert_latches (
            latch_key  TEXT PRIMARY KEY NOT NULL,
            armed      INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS fleet_alert_latches_updated_idx ON fleet_alert_latches (updated_at)`);
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS fleet_alerter_runtime (
            id                INTEGER PRIMARY KEY,
            last_auto_rca_at  INTEGER NOT NULL DEFAULT 0
          )
        `);
        (db as SqliteDb).run(sql`INSERT OR IGNORE INTO fleet_alerter_runtime (id, last_auto_rca_at) VALUES (1, 0)`);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS fleet_alert_latches (
            latch_key  TEXT PRIMARY KEY NOT NULL,
            armed      INTEGER NOT NULL DEFAULT 0,
            updated_at BIGINT  NOT NULL DEFAULT 0
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS fleet_alert_latches_updated_idx ON fleet_alert_latches (updated_at)`);
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS fleet_alerter_runtime (
            id                INTEGER PRIMARY KEY,
            last_auto_rca_at  BIGINT NOT NULL DEFAULT 0
          )
        `);
        await (db as PostgresDb).execute(sql`
          INSERT INTO fleet_alerter_runtime (id, last_auto_rca_at) VALUES (1, 0)
          ON CONFLICT (id) DO NOTHING
        `);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.50.0] Created fleet alert latch tables (${dbType})`);
    },
    down: async () => { /* forward-only */ },
  },
  {
    version: '1.51.0',
    name: 'pat_api_keys_backfill',
    description: 'ADR 0011 — backfill the rbac_api_keys table (personal access tokens) on upgraded databases. The table previously existed only in the fresh-install Drizzle snapshot, so long-lived installs lack it. Idempotent: safe no-op where the table already exists.',
    up: async (db) => {
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        (db as SqliteDb).run(sql`
          CREATE TABLE IF NOT EXISTS rbac_api_keys (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            key_hash TEXT NOT NULL UNIQUE,
            key_prefix TEXT NOT NULL,
            scopes TEXT NOT NULL DEFAULT '[]',
            expires_at INTEGER,
            last_used_at INTEGER,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            revoked_at INTEGER
          )
        `);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS api_keys_user_idx ON rbac_api_keys(user_id)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS api_keys_hash_idx ON rbac_api_keys(key_hash)`);
        (db as SqliteDb).run(sql`CREATE INDEX IF NOT EXISTS api_keys_prefix_idx ON rbac_api_keys(key_prefix)`);
      } else {
        await (db as PostgresDb).execute(sql`
          CREATE TABLE IF NOT EXISTS rbac_api_keys (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
            name VARCHAR(100) NOT NULL,
            key_hash VARCHAR(255) NOT NULL UNIQUE,
            key_prefix VARCHAR(20) NOT NULL,
            scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
            expires_at TIMESTAMP WITH TIME ZONE,
            last_used_at TIMESTAMP WITH TIME ZONE,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            revoked_at TIMESTAMP WITH TIME ZONE
          )
        `);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS api_keys_user_idx ON rbac_api_keys(user_id)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS api_keys_hash_idx ON rbac_api_keys(key_hash)`);
        await (db as PostgresDb).execute(sql`CREATE INDEX IF NOT EXISTS api_keys_prefix_idx ON rbac_api_keys(key_prefix)`);
      }
      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.51.0] Ensured rbac_api_keys table (${dbType})`);
    },
    down: async () => { /* forward-only */ },
  },
  {
    version: '1.52.0',
    name: 'pat_api_keys_scopes_jsonb',
    description: 'ADR 0011 hotfix — align the PostgreSQL rbac_api_keys.scopes column with the Drizzle schema (JSONB). The snapshot and 1.51.0 created it as TEXT[], so every PAT insert failed on PostgreSQL with a malformed-array error. No-op on SQLite (TEXT already matches the json-mode mapping).',
    up: async (db) => {
      const dbType = getDatabaseType();
      if (dbType === 'sqlite') {
        logger.info({ module: 'RBAC', phase: 'migration' }, '[Migration 1.52.0] SQLite scopes column already matches (no-op)');
        return;
      }
      // The table can only contain the TEXT[] default ('{}') — PAT inserts never
      // succeeded on PostgreSQL before this fix, so no real array data can exist.
      await (db as PostgresDb).execute(sql`
        ALTER TABLE rbac_api_keys ALTER COLUMN scopes DROP DEFAULT
      `);
      await (db as PostgresDb).execute(sql`
        ALTER TABLE rbac_api_keys ALTER COLUMN scopes TYPE JSONB
        USING (CASE WHEN scopes::text = '{}' THEN '[]'::jsonb ELSE scopes::text::jsonb END)
      `);
      await (db as PostgresDb).execute(sql`
        ALTER TABLE rbac_api_keys ALTER COLUMN scopes SET DEFAULT '[]'::jsonb
      `);
      logger.info({ module: 'RBAC', phase: 'migration' }, `[Migration 1.52.0] Converted rbac_api_keys.scopes to JSONB (${dbType})`);
    },
    down: async () => { /* forward-only */ },
  },
  ...OBSERVE_MIGRATIONS,
  ...AI_REGISTRY_MIGRATIONS,
  ...COLLECTOR_LOAD_MIGRATIONS,
  ...AI_USAGE_MIGRATIONS,
  ...DASHBOARDS_MIGRATIONS,
  ...AI_GUARDRAILS_MIGRATIONS,
  ...DASHBOARDS_V2_MIGRATIONS,
  ...AI_PLATFORM_MIGRATIONS,
  ...AI_ASSISTANT_MIGRATIONS,
  ...NOTIFY_MIGRATIONS,
  ...MCP_OAUTH_MIGRATIONS,
  ...CONNECTION_IDENTITY_MIGRATIONS,
  ...USAGE_COST_MIGRATIONS,
];

// ============================================
// Version Table Management
// ============================================

async function ensureVersionTable(db: RbacDb): Promise<void> {
  const dbType = getDatabaseType();

  if (dbType === 'sqlite') {
    (db as SqliteDb).run(sql`
      CREATE TABLE IF NOT EXISTS _rbac_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        version TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT,
        applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  } else {
    await (db as PostgresDb).execute(sql`
      CREATE TABLE IF NOT EXISTS _rbac_migrations (
        id SERIAL PRIMARY KEY,
        version VARCHAR(20) NOT NULL UNIQUE,
        name VARCHAR(100) NOT NULL,
        description TEXT,
        applied_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
      )
    `);
  }
}

async function getAppliedMigrations(db: RbacDb): Promise<MigrationStatus[]> {
  const dbType = getDatabaseType();

  try {
    let result: any[];

    if (dbType === 'sqlite') {
      result = (db as SqliteDb).all(sql`
        SELECT version, name, applied_at as "appliedAt" 
        FROM _rbac_migrations 
        ORDER BY id ASC
      `);
    } else {
      const queryResult = await (db as PostgresDb).execute(sql`
        SELECT version, name, applied_at as "appliedAt" 
        FROM _rbac_migrations 
        ORDER BY id ASC
      `);
      result = queryResult as any[];
    }

    return result.map((row: any) => ({
      version: row.version,
      name: row.name,
      appliedAt: new Date(row.appliedAt),
    }));
  } catch {
    return [];
  }
}

export async function getCurrentVersion(): Promise<string | null> {
  const db = getDatabase();
  const applied = await getAppliedMigrations(db);

  if (applied.length === 0) {
    return null;
  }

  return applied[applied.length - 1].version;
}

export async function isFirstRun(): Promise<boolean> {
  const version = await getCurrentVersion();
  return version === null;
}

async function recordMigration(db: RbacDb, migration: Migration): Promise<void> {
  const dbType = getDatabaseType();

  if (dbType === 'sqlite') {
    (db as SqliteDb).run(sql`
      INSERT INTO _rbac_migrations (version, name, description)
      VALUES (${migration.version}, ${migration.name}, ${migration.description})
    `);
  } else {
    await (db as PostgresDb).execute(sql`
      INSERT INTO _rbac_migrations (version, name, description)
      VALUES (${migration.version}, ${migration.name}, ${migration.description})
    `);
  }
}

// ============================================
// Schema Creation using Drizzle
// ============================================

async function createSchemaFromDrizzle(db: RbacDb): Promise<void> {
  if (isSqlite()) {
    await createSqliteSchemaFromDrizzle(db as SqliteDb);
  } else {
    await createPostgresSchemaFromDrizzle(db as PostgresDb);
  }
}

async function createSqliteSchemaFromDrizzle(db: SqliteDb): Promise<void> {
  logger.info({ module: 'RBAC', phase: 'migration' },'[Migration] Creating SQLite schema from Drizzle definitions...');

  // Users table
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_users (
      id TEXT PRIMARY KEY NOT NULL,
      email TEXT NOT NULL UNIQUE,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      display_name TEXT,
      avatar_url TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      is_system_user INTEGER NOT NULL DEFAULT 0,
      last_login_at INTEGER,
      password_changed_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      created_by TEXT,
      metadata TEXT
    )
  `);

  // Roles table
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_roles (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      description TEXT,
      is_system INTEGER NOT NULL DEFAULT 0,
      is_default INTEGER NOT NULL DEFAULT 0,
      priority INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      metadata TEXT
    )
  `);

  // Permissions table
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_permissions (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      description TEXT,
      category TEXT NOT NULL,
      is_system INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )
  `);

  // User-Role junction table
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_user_roles (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
      role_id TEXT NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
      assigned_at INTEGER NOT NULL DEFAULT (unixepoch()),
      assigned_by TEXT,
      expires_at INTEGER,
      UNIQUE(user_id, role_id)
    )
  `);

  // Role-Permission junction table
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_role_permissions (
      id TEXT PRIMARY KEY NOT NULL,
      role_id TEXT NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
      permission_id TEXT NOT NULL REFERENCES rbac_permissions(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(role_id, permission_id)
    )
  `);

  // Resource Permissions (scoped access)
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_resource_permissions (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT REFERENCES rbac_users(id) ON DELETE CASCADE,
      role_id TEXT REFERENCES rbac_roles(id) ON DELETE CASCADE,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      permission_id TEXT NOT NULL REFERENCES rbac_permissions(id) ON DELETE CASCADE,
      granted INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      created_by TEXT
    )
  `);

  // Sessions table (for JWT refresh tokens)
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_sessions (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
      refresh_token TEXT NOT NULL UNIQUE,
      user_agent TEXT,
      ip_address TEXT,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      last_used_at INTEGER,
      revoked_at INTEGER
    )
  `);

  // Audit Logs table
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_audit_logs (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT REFERENCES rbac_users(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      resource_type TEXT,
      resource_id TEXT,
      details TEXT,
      ip_address TEXT,
      user_agent TEXT,
      status TEXT NOT NULL DEFAULT 'success',
      error_message TEXT,
      username_snapshot TEXT,
      email_snapshot TEXT,
      display_name_snapshot TEXT,
      browser TEXT,
      browser_version TEXT,
      os TEXT,
      os_version TEXT,
      device_type TEXT,
      language TEXT,
      country TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )
  `);

  // API Keys table
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_api_keys (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL,
      scopes TEXT NOT NULL DEFAULT '[]',
      expires_at INTEGER,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      revoked_at INTEGER
    )
  `);

  // ClickHouse Connections table
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_clickhouse_connections (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 8123,
      username TEXT NOT NULL,
      password_encrypted TEXT,
      database TEXT,
      is_default INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      ssl_enabled INTEGER NOT NULL DEFAULT 0,
      created_by TEXT REFERENCES rbac_users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      metadata TEXT
    )
  `);

  // User-Connection Access table
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_user_connections (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
      connection_id TEXT NOT NULL REFERENCES rbac_clickhouse_connections(id) ON DELETE CASCADE,
      can_use INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(user_id, connection_id)
    )
  `);

  // Create indexes
  db.run(sql`CREATE INDEX IF NOT EXISTS users_email_idx ON rbac_users(email)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS users_username_idx ON rbac_users(username)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS users_active_idx ON rbac_users(is_active)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS roles_name_idx ON rbac_roles(name)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS roles_priority_idx ON rbac_roles(priority)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS permissions_name_idx ON rbac_permissions(name)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS permissions_category_idx ON rbac_permissions(category)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS user_roles_user_idx ON rbac_user_roles(user_id)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS user_roles_role_idx ON rbac_user_roles(role_id)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS role_perms_role_idx ON rbac_role_permissions(role_id)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS sessions_user_idx ON rbac_sessions(user_id)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS sessions_expires_idx ON rbac_sessions(expires_at)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS audit_user_idx ON rbac_audit_logs(user_id)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS audit_action_idx ON rbac_audit_logs(action)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS audit_created_at_idx ON rbac_audit_logs(created_at)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS api_keys_user_idx ON rbac_api_keys(user_id)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS api_keys_prefix_idx ON rbac_api_keys(key_prefix)`);

  // User Favorites table (with optional connection association)
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_user_favorites (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
      connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE SET NULL,
      connection_name TEXT,
      database TEXT NOT NULL,
      "table" TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(user_id, database, "table", connection_id)
    )
  `);

  db.run(sql`CREATE INDEX IF NOT EXISTS user_favorites_user_id_idx ON rbac_user_favorites(user_id)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS user_favorites_conn_id_idx ON rbac_user_favorites(connection_id)`);

  // User Recent Items table (with optional connection association)
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_user_recent_items (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
      connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE SET NULL,
      connection_name TEXT,
      database TEXT NOT NULL,
      "table" TEXT,
      accessed_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(user_id, database, "table", connection_id)
    )
  `);

  db.run(sql`CREATE INDEX IF NOT EXISTS user_recent_user_id_idx ON rbac_user_recent_items(user_id)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS user_recent_conn_id_idx ON rbac_user_recent_items(connection_id)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS user_recent_accessed_at_idx ON rbac_user_recent_items(accessed_at)`);

  // User Preferences table
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_user_preferences (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL UNIQUE REFERENCES rbac_users(id) ON DELETE CASCADE,
      explorer_sort_by TEXT,
      explorer_view_mode TEXT,
      explorer_show_favorites_only INTEGER DEFAULT 0,
      workspace_preferences TEXT,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )
  `);

  db.run(sql`CREATE UNIQUE INDEX IF NOT EXISTS user_preferences_user_id_idx ON rbac_user_preferences(user_id)`);

  // AI Providers table
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_ai_providers (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      provider_type TEXT NOT NULL,
      base_url TEXT,
      api_key_encrypted TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )
  `);

  // AI Models table
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_ai_models (
      id TEXT PRIMARY KEY NOT NULL,
      provider_id TEXT NOT NULL REFERENCES rbac_ai_providers(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      model_id TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )
  `);

  db.run(sql`CREATE INDEX IF NOT EXISTS ai_models_provider_id_idx ON rbac_ai_models(provider_id)`);

  // AI Configs table
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_ai_configs (
      id TEXT PRIMARY KEY NOT NULL,
      model_id TEXT NOT NULL REFERENCES rbac_ai_models(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      created_by TEXT REFERENCES rbac_users(id) ON DELETE SET NULL
    )
  `);

  db.run(sql`CREATE INDEX IF NOT EXISTS ai_configs_model_id_idx ON rbac_ai_configs(model_id)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS ai_configs_is_active_idx ON rbac_ai_configs(is_active)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS ai_configs_is_default_idx ON rbac_ai_configs(is_default)`);

  // Saved Queries table (connectionId is optional - null means shared across all connections)
  db.run(sql`
    CREATE TABLE IF NOT EXISTS rbac_saved_queries (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
      connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE SET NULL,
      connection_name TEXT,
      name TEXT NOT NULL,
      query TEXT NOT NULL,
      description TEXT,
      is_public INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )
  `);

  db.run(sql`CREATE INDEX IF NOT EXISTS saved_queries_user_idx ON rbac_saved_queries(user_id)`);
  db.run(sql`CREATE INDEX IF NOT EXISTS saved_queries_conn_idx ON rbac_saved_queries(connection_id)`);

  logger.info({ module: 'RBAC', phase: 'migration' },'[Migration] SQLite schema created');
}

async function createPostgresSchemaFromDrizzle(db: PostgresDb): Promise<void> {
  logger.info({ module: 'RBAC', phase: 'migration' },'[Migration] Creating PostgreSQL schema from Drizzle definitions...');

  // Users table (using TEXT for IDs to match Drizzle schema)
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_users (
      id TEXT PRIMARY KEY NOT NULL,
      email VARCHAR(255) NOT NULL UNIQUE,
      username VARCHAR(100) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      display_name VARCHAR(255),
      avatar_url TEXT,
      is_active BOOLEAN NOT NULL DEFAULT true,
      is_system_user BOOLEAN NOT NULL DEFAULT false,
      last_login_at TIMESTAMP WITH TIME ZONE,
      password_changed_at TIMESTAMP WITH TIME ZONE,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      created_by TEXT,
      metadata JSONB
    )
  `);

  // Roles table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_roles (
      id TEXT PRIMARY KEY NOT NULL,
      name VARCHAR(100) NOT NULL UNIQUE,
      display_name VARCHAR(255) NOT NULL,
      description TEXT,
      is_system BOOLEAN NOT NULL DEFAULT false,
      is_default BOOLEAN NOT NULL DEFAULT false,
      priority INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      metadata JSONB
    )
  `);

  // Permissions table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_permissions (
      id TEXT PRIMARY KEY NOT NULL,
      name VARCHAR(100) NOT NULL UNIQUE,
      display_name VARCHAR(255) NOT NULL,
      description TEXT,
      category VARCHAR(50) NOT NULL,
      is_system BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    )
  `);

  // User-Role junction table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_user_roles (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
      role_id TEXT NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
      assigned_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      assigned_by TEXT,
      expires_at TIMESTAMP WITH TIME ZONE,
      UNIQUE(user_id, role_id)
    )
  `);

  // Role-Permission junction table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_role_permissions (
      id TEXT PRIMARY KEY NOT NULL,
      role_id TEXT NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
      permission_id TEXT NOT NULL REFERENCES rbac_permissions(id) ON DELETE CASCADE,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      UNIQUE(role_id, permission_id)
    )
  `);

  // Resource Permissions
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_resource_permissions (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT REFERENCES rbac_users(id) ON DELETE CASCADE,
      role_id TEXT REFERENCES rbac_roles(id) ON DELETE CASCADE,
      resource_type VARCHAR(50) NOT NULL,
      resource_id VARCHAR(255) NOT NULL,
      permission_id TEXT NOT NULL REFERENCES rbac_permissions(id) ON DELETE CASCADE,
      granted BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      created_by TEXT
    )
  `);

  // Sessions table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_sessions (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
      refresh_token TEXT NOT NULL UNIQUE,
      user_agent TEXT,
      ip_address VARCHAR(45),
      expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      last_used_at TIMESTAMP WITH TIME ZONE,
      revoked_at TIMESTAMP WITH TIME ZONE
    )
  `);

  // Audit Logs table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_audit_logs (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT REFERENCES rbac_users(id) ON DELETE SET NULL,
      action VARCHAR(100) NOT NULL,
      resource_type VARCHAR(50),
      resource_id VARCHAR(255),
      details JSONB,
      ip_address VARCHAR(45),
      user_agent TEXT,
      status VARCHAR(20) NOT NULL DEFAULT 'success',
      error_message TEXT,
      username_snapshot VARCHAR(100),
      email_snapshot VARCHAR(255),
      display_name_snapshot VARCHAR(255),
      browser VARCHAR(100),
      browser_version VARCHAR(50),
      os VARCHAR(100),
      os_version VARCHAR(50),
      device_type VARCHAR(20),
      language VARCHAR(20),
      country VARCHAR(10),
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    )
  `);

  // API Keys table (scopes is JSONB to match the Drizzle schema mapping)
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_api_keys (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
      name VARCHAR(100) NOT NULL,
      key_hash VARCHAR(255) NOT NULL UNIQUE,
      key_prefix VARCHAR(20) NOT NULL,
      scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
      expires_at TIMESTAMP WITH TIME ZONE,
      last_used_at TIMESTAMP WITH TIME ZONE,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      revoked_at TIMESTAMP WITH TIME ZONE
    )
  `);

  // ClickHouse Connections table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_clickhouse_connections (
      id TEXT PRIMARY KEY NOT NULL,
      name VARCHAR(100) NOT NULL,
      host VARCHAR(255) NOT NULL,
      port INTEGER NOT NULL DEFAULT 8123,
      username VARCHAR(100) NOT NULL,
      password_encrypted TEXT,
      database VARCHAR(100),
      is_default BOOLEAN NOT NULL DEFAULT false,
      is_active BOOLEAN NOT NULL DEFAULT true,
      ssl_enabled BOOLEAN NOT NULL DEFAULT false,
      created_by TEXT REFERENCES rbac_users(id) ON DELETE SET NULL,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      metadata JSONB
    )
  `);

  // User-Connection Access table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_user_connections (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
      connection_id TEXT NOT NULL REFERENCES rbac_clickhouse_connections(id) ON DELETE CASCADE,
      can_use BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      UNIQUE(user_id, connection_id)
    )
  `);

  // Create indexes
  await db.execute(sql`CREATE INDEX IF NOT EXISTS users_email_idx ON rbac_users(email)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS users_username_idx ON rbac_users(username)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS users_active_idx ON rbac_users(is_active)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS roles_name_idx ON rbac_roles(name)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS roles_priority_idx ON rbac_roles(priority)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS permissions_name_idx ON rbac_permissions(name)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS permissions_category_idx ON rbac_permissions(category)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS user_roles_user_idx ON rbac_user_roles(user_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS user_roles_role_idx ON rbac_user_roles(role_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS role_perms_role_idx ON rbac_role_permissions(role_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS sessions_user_idx ON rbac_sessions(user_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS sessions_expires_idx ON rbac_sessions(expires_at)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS audit_user_idx ON rbac_audit_logs(user_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS audit_action_idx ON rbac_audit_logs(action)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS audit_created_at_idx ON rbac_audit_logs(created_at)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS api_keys_user_idx ON rbac_api_keys(user_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS api_keys_prefix_idx ON rbac_api_keys(key_prefix)`);

  // User Favorites table
  // User Favorites table (with optional connection association)
  await db.execute(sql`
      CREATE TABLE IF NOT EXISTS rbac_user_favorites (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
        connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE SET NULL,
        connection_name VARCHAR(255),
        database VARCHAR(255) NOT NULL,
        "table" VARCHAR(255),
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        UNIQUE(user_id, database, "table", connection_id)
      )
  `);

  await db.execute(sql`CREATE INDEX IF NOT EXISTS user_favorites_user_id_idx ON rbac_user_favorites(user_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS user_favorites_conn_id_idx ON rbac_user_favorites(connection_id)`);

  // User Recent Items table (with optional connection association)
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_user_recent_items (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
      connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE SET NULL,
      connection_name VARCHAR(255),
      database VARCHAR(255) NOT NULL,
      "table" VARCHAR(255),
      accessed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      UNIQUE(user_id, database, "table", connection_id)
    )
  `);

  await db.execute(sql`CREATE INDEX IF NOT EXISTS user_recent_user_id_idx ON rbac_user_recent_items(user_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS user_recent_conn_id_idx ON rbac_user_recent_items(connection_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS user_recent_accessed_at_idx ON rbac_user_recent_items(accessed_at)`);

  // User Preferences table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_user_preferences (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL UNIQUE REFERENCES rbac_users(id) ON DELETE CASCADE,
      explorer_sort_by VARCHAR(50),
      explorer_view_mode VARCHAR(50),
      explorer_show_favorites_only BOOLEAN DEFAULT false,
      workspace_preferences JSONB,
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    )
  `);

  await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS user_preferences_user_id_idx ON rbac_user_preferences(user_id)`);

  // AI Providers table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_ai_providers (
      id TEXT PRIMARY KEY NOT NULL,
      name VARCHAR(255) NOT NULL,
      provider_type VARCHAR(255) NOT NULL,
      base_url TEXT,
      api_key_encrypted TEXT,
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    )
  `);

  // AI Models table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_ai_models (
      id TEXT PRIMARY KEY NOT NULL,
      provider_id TEXT NOT NULL REFERENCES rbac_ai_providers(id) ON DELETE CASCADE,
      name VARCHAR(255) NOT NULL,
      model_id VARCHAR(255) NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    )
  `);

  await db.execute(sql`CREATE INDEX IF NOT EXISTS ai_models_provider_id_idx ON rbac_ai_models(provider_id)`);

  // AI Configs table
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_ai_configs (
      id TEXT PRIMARY KEY NOT NULL,
      model_id TEXT NOT NULL REFERENCES rbac_ai_models(id) ON DELETE CASCADE,
      name VARCHAR(255) NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT true,
      is_default BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      created_by TEXT REFERENCES rbac_users(id) ON DELETE SET NULL
    )
  `);

  await db.execute(sql`CREATE INDEX IF NOT EXISTS ai_configs_model_id_idx ON rbac_ai_configs(model_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS ai_configs_is_active_idx ON rbac_ai_configs(is_active)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS ai_configs_is_default_idx ON rbac_ai_configs(is_default)`);

  // Saved Queries table (connectionId is optional - null means shared across all connections)
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS rbac_saved_queries (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES rbac_users(id) ON DELETE CASCADE,
      connection_id TEXT REFERENCES rbac_clickhouse_connections(id) ON DELETE SET NULL,
      connection_name VARCHAR(255),
      name VARCHAR(255) NOT NULL,
      query TEXT NOT NULL,
      description TEXT,
      is_public BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    )
  `);

  await db.execute(sql`CREATE INDEX IF NOT EXISTS saved_queries_user_idx ON rbac_saved_queries(user_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS saved_queries_conn_idx ON rbac_saved_queries(connection_id)`);

  logger.info({ module: 'RBAC', phase: 'migration' },'[Migration] PostgreSQL schema created');
}

// ============================================
// Migration Runner
// ============================================

// Advisory-lock key for serializing migrations across processes. The two-int form
// (classid, objid) keeps this in its own namespace so it can't collide with other
// advisory-lock users. Arbitrary fixed constants — value is irrelevant as long as
// every chouse-ui replica uses the same pair.
const MIGRATION_ADVISORY_LOCK_KEY_1 = 0x43686f75; // "Chou"
const MIGRATION_ADVISORY_LOCK_KEY_2 = 0x6d696772; // "migr"

/**
 * Run all pending migrations.
 *
 * On PostgreSQL this is wrapped in a session-level advisory lock so that, during a
 * rolling deploy or scale-up, exactly one replica migrates at a time and the others
 * wait — then observe the already-applied migrations and become no-ops. The lock is
 * acquired and released on a single reserved connection (postgres-js `.reserve()`),
 * because a session lock unlocked on a different pooled connection would leak. The
 * lock wraps the entire migration body, including the read of applied migrations, so
 * a waiting replica re-reads state only after the winner has committed.
 *
 * On SQLite this is a no-op wrapper — SQLite is single-process and not a multi-replica
 * target — and the migration body runs directly.
 */
export async function runMigrations(options: { skipSeed?: boolean; through?: string } = {}): Promise<MigrationResult> {
  const pg = getDatabaseType() === 'postgres' ? getPostgresClient() : null;
  if (!pg) {
    return runMigrationsBody(options);
  }

  const reserved = await pg.reserve();
  try {
    await reserved`SELECT pg_advisory_lock(${MIGRATION_ADVISORY_LOCK_KEY_1}, ${MIGRATION_ADVISORY_LOCK_KEY_2})`;
    return await runMigrationsBody(options);
  } finally {
    try {
      await reserved`SELECT pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_KEY_1}, ${MIGRATION_ADVISORY_LOCK_KEY_2})`;
    } catch (error) {
      // A failed unlock is non-fatal and can't leak the lock: the only way the
      // unlock throws (rather than returning false) is a connection-level error,
      // and postgres-js discards an errored connection instead of returning it to
      // the pool — closing the session, which releases the advisory lock anyway.
      logger.warn(
        { module: 'RBAC', phase: 'migration', err: error instanceof Error ? error.message : String(error) },
        '[Migration] Failed to release advisory lock (released on connection close)'
      );
    }
    reserved.release();
  }
}

async function runMigrationsBody(options: { skipSeed?: boolean; through?: string } = {}): Promise<MigrationResult> {
  const db = getDatabase();

  await ensureVersionTable(db);

  const appliedMigrations = await getAppliedMigrations(db);
  const appliedVersions = new Set(appliedMigrations.map(m => m.version));
  const previousVersion = appliedMigrations.length > 0
    ? appliedMigrations[appliedMigrations.length - 1].version
    : null;

  const isFirstRunFlag = appliedMigrations.length === 0;
  const migrationsApplied: string[] = [];

  // Optional cutoff: only apply migrations up to and including `through` (by index
  // in the ordered MIGRATIONS array). Used by tests to run partial chains; throws
  // if the version is unknown so a typo can't silently apply everything.
  let cutoffIndex = MIGRATIONS.length - 1;
  if (options.through) {
    cutoffIndex = MIGRATIONS.findIndex(m => m.version === options.through);
    if (cutoffIndex === -1) {
      throw new Error(`[Migration] Unknown target version '${options.through}'`);
    }
  }

  logger.info({ module: 'RBAC', phase: 'migration' },`[Migration] Current version: ${previousVersion || 'none (first run)'}`);
  logger.info({ module: 'RBAC', phase: 'migration' },`[Migration] Target version: ${options.through || APP_VERSION}`);

  // For first run, create initial schema
  if (isFirstRunFlag) {
    logger.info({ module: 'RBAC', phase: 'migration' },'[Migration] First run detected - creating initial schema');
    await createSchemaFromDrizzle(db);
  }

  // Run pending migrations
  for (let i = 0; i < MIGRATIONS.length; i++) {
    if (i > cutoffIndex) break;
    const migration = MIGRATIONS[i];
    if (appliedVersions.has(migration.version)) {
      logger.info({ module: 'RBAC', phase: 'migration' },`[Migration] Skipping ${migration.version} (already applied)`);
      continue;
    }

    logger.info({ module: 'RBAC', phase: 'migration' },`[Migration] Applying ${migration.version}: ${migration.name}`);

    try {
      await migration.up(db);
      await recordMigration(db, migration);
      migrationsApplied.push(migration.version);
      logger.info({ module: 'RBAC', phase: 'migration' },`[Migration] Applied ${migration.version} successfully`);
    } catch (error) {
      logger.error({ module: 'RBAC', phase: 'migration', version: migration.version, err: error instanceof Error ? error.message : String(error) }, 'Failed to apply migration');
      throw new Error(`Migration ${migration.version} failed: ${error}`);
    }
  }

  const currentVersion = await getCurrentVersion();

  if (migrationsApplied.length > 0) {
    logger.info({ module: 'RBAC', phase: 'migration' },`[Migration] Applied ${migrationsApplied.length} migration(s): ${migrationsApplied.join(', ')}`);
  } else {
    logger.info({ module: 'RBAC', phase: 'migration' },'[Migration] No new migrations to apply');
  }

  return {
    isFirstRun: isFirstRunFlag,
    migrationsApplied,
    currentVersion: currentVersion || APP_VERSION,
    previousVersion,
  };
}

export async function getMigrationStatus(): Promise<{
  currentVersion: string | null;
  targetVersion: string;
  pendingMigrations: string[];
  appliedMigrations: MigrationStatus[];
}> {
  const db = getDatabase();
  await ensureVersionTable(db);

  const appliedMigrations = await getAppliedMigrations(db);
  const appliedVersions = new Set(appliedMigrations.map(m => m.version));

  const pendingMigrations = MIGRATIONS
    .filter(m => !appliedVersions.has(m.version))
    .map(m => m.version);

  return {
    currentVersion: appliedMigrations.length > 0
      ? appliedMigrations[appliedMigrations.length - 1].version
      : null,
    targetVersion: APP_VERSION,
    pendingMigrations,
    appliedMigrations,
  };
}

export async function needsUpgrade(): Promise<boolean> {
  const status = await getMigrationStatus();
  return status.pendingMigrations.length > 0;
}
