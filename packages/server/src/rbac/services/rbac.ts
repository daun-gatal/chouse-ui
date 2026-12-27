/**
 * RBAC Service
 * 
 * Core service for managing users, roles, and permissions.
 */

import { tokenPermissionsFor } from './tokenScope';
import { eq, and, inArray, sql, desc, asc, like, or, gte, lte, type SQL } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { getDatabase, getSchema, isSqlite, type RbacDb } from '../db';
import { setPoliciesForRole, getPolicyIdsForRole } from './dataAccessPolicies';
import { hashPassword, verifyPassword, needsRehash } from './password';
import { generateTokenPair, getRefreshTokenExpiryMs, type TokenPair } from './jwt';
import {
  SYSTEM_ROLES,
  DEFAULT_ROLE_PERMISSIONS,
  PERMISSIONS,
  AUDIT_ACTIONS,
  type SystemRole,
  type Permission as PermissionName,
  type AuditAction,
} from '../schema/base';
import { logger } from '../../utils/logger';
import { AppError } from '../../types';
import { emitAuditEvent } from './auditSink';
import type {
  User,
  Role,
  Permission,
  UserWithRoles,
  RoleWithPermissions,
  UserResponse,
  RoleResponse,
  CreateUserInput,
  UpdateUserInput,
  CreateRoleInput,
  UpdateRoleInput,
} from '../schema';

// Type helper for working with dual database setup
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDb = any;

// Bootstrap state shares a JSON column with other user metadata. Compare-and-swap
// retries prevent either workflow from overwriting fields saved by another request.
const BOOTSTRAP_METADATA_UPDATE_ATTEMPTS = 5;

// ============================================
// User Management
// ============================================

/**
 * Create a new user
 */
export async function createUser(
  input: CreateUserInput,
  createdBy?: string
): Promise<UserResponse> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();
  const id = randomUUID();
  const now = new Date();
  const passwordHash = await hashPassword(input.password);

  // Insert user
  await db.insert(schema.users).values({
    id,
    email: input.email.toLowerCase(),
    username: input.username.toLowerCase(),
    passwordHash,
    displayName: input.displayName || input.username,
    isActive: true,
    createdAt: now,
    updatedAt: now,
    createdBy,
  });

  // Assign roles
  const roleIds = input.roleIds || [];
  if (roleIds.length === 0) {
    // Assign default role if no roles specified
    const defaultRole = await db.select()
      .from(schema.roles)
      .where(eq(schema.roles.isDefault, true))
      .limit(1);

    if (defaultRole.length > 0) {
      roleIds.push(defaultRole[0].id);
    }
  }

  if (roleIds.length > 0) {
    await db.insert(schema.userRoles).values(
      roleIds.map(roleId => ({
        id: randomUUID(),
        userId: id,
        roleId,
        assignedAt: now,
        assignedBy: createdBy,
      }))
    );
  }

  return getUserById(id) as Promise<UserResponse>;
}

/**
 * Get user by ID with roles and permissions
 */
export async function getUserById(id: string): Promise<UserResponse | null> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();

  const user = await db.select()
    .from(schema.users)
    .where(eq(schema.users.id, id))
    .limit(1);

  if (user.length === 0) return null;

  return expandUserResponse(user[0]);
}

/**
 * Get user by email
 */
export async function getUserByEmail(email: string): Promise<User | null> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();

  const user = await db.select()
    .from(schema.users)
    .where(eq(schema.users.email, email.toLowerCase()))
    .limit(1);

  return user[0] || null;
}

/**
 * Get user by username
 */
export async function getUserByUsername(username: string): Promise<User | null> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();

  const user = await db.select()
    .from(schema.users)
    .where(eq(schema.users.username, username.toLowerCase()))
    .limit(1);

  return user[0] || null;
}

/**
 * Get user by email or username (for login)
 */
export async function getUserByEmailOrUsername(identifier: string): Promise<User | null> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();
  const normalized = identifier.toLowerCase();

  const user = await db.select()
    .from(schema.users)
    .where(
      or(
        eq(schema.users.email, normalized),
        eq(schema.users.username, normalized)
      )
    )
    .limit(1);

  return user[0] || null;
}

/**
 * Update user
 */
export async function updateUser(
  id: string,
  input: UpdateUserInput
): Promise<UserResponse | null> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();
  const now = new Date();

  const updateData: Partial<User> = {
    updatedAt: now,
  };

  if (input.email !== undefined) updateData.email = input.email.toLowerCase();
  if (input.username !== undefined) updateData.username = input.username.toLowerCase();
  if (input.displayName !== undefined) updateData.displayName = input.displayName;
  if (input.avatarUrl !== undefined) updateData.avatarUrl = input.avatarUrl;
  if (input.isActive !== undefined) updateData.isActive = input.isActive;

  await db.update(schema.users)
    .set(updateData)
    .where(eq(schema.users.id, id));

  // Update roles if provided
  if (input.roleIds !== undefined) {
    // Remove existing roles
    await db.delete(schema.userRoles).where(eq(schema.userRoles.userId, id));

    // Add new roles
    if (input.roleIds.length > 0) {
      await db.insert(schema.userRoles).values(
        input.roleIds.map(roleId => ({
          id: randomUUID(),
          userId: id,
          roleId,
          assignedAt: now,
        }))
      );
    }
  }

  return getUserById(id);
}

/**
 * Update user password
 */
export async function updateUserPassword(
  id: string,
  newPassword: string
): Promise<void> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();
  const passwordHash = await hashPassword(newPassword);
  const now = new Date();

  for (let attempt = 0; attempt < BOOTSTRAP_METADATA_UPDATE_ATTEMPTS; attempt += 1) {
    const [existing] = await db.select({ metadata: schema.users.metadata })
      .from(schema.users)
      .where(eq(schema.users.id, id))
      .limit(1);
    if (!existing) return;

    const bootstrap = readBootstrapMetadata(existing.metadata);
    if (!bootstrap.pending || !isRecord(existing.metadata)) {
      await db.update(schema.users)
        .set({
          passwordHash,
          passwordChangedAt: now,
          updatedAt: now,
        })
        .where(eq(schema.users.id, id));
      return;
    }

    const metadata = {
      ...existing.metadata,
      onboardingBootstrap: {
        ...bootstrap.raw,
        status: 'pending',
        requiresPasswordChange: false,
      },
    };
    const updated = await db.update(schema.users)
      .set({
        passwordHash,
        passwordChangedAt: now,
        metadata,
        updatedAt: now,
      })
      .where(and(
        eq(schema.users.id, id),
        eq(schema.users.metadata, existing.metadata),
      ))
      .returning({ id: schema.users.id });

    if (updated.length > 0) return;
  }

  throw AppError.internal('Could not update bootstrap metadata after concurrent changes');
}

/** Mark the fresh-install checklist complete for the seeded system administrator. */
export async function completeBootstrapOnboarding(id: string): Promise<void> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();
  const completedAt = new Date().toISOString();

  for (let attempt = 0; attempt < BOOTSTRAP_METADATA_UPDATE_ATTEMPTS; attempt += 1) {
    const [existing] = await db.select({ metadata: schema.users.metadata })
      .from(schema.users)
      .where(eq(schema.users.id, id))
      .limit(1);
    if (!existing) return;

    const bootstrap = readBootstrapMetadata(existing.metadata);
    if (!bootstrap.pending) return;
    if (bootstrap.requiresPasswordChange) {
      throw AppError.badRequest('Change the bootstrap administrator password before completing setup');
    }
    if (!isRecord(existing.metadata)) return;

    const metadata = {
      ...existing.metadata,
      onboardingBootstrap: {
        ...bootstrap.raw,
        status: 'complete',
        requiresPasswordChange: false,
        completedAt,
      },
    };

    const updated = await db.update(schema.users)
      .set({ metadata, updatedAt: new Date() })
      .where(and(
        eq(schema.users.id, id),
        eq(schema.users.metadata, existing.metadata),
      ))
      .returning({ id: schema.users.id });

    if (updated.length > 0) return;
  }

  throw AppError.internal('Could not complete bootstrap setup after concurrent changes');
}

/**
 * Delete user (hard delete)
 */
export async function deleteUser(id: string): Promise<void> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();

  // Check if user is a system user
  const user = await db.select()
    .from(schema.users)
    .where(eq(schema.users.id, id))
    .limit(1);

  if (user[0]?.isSystemUser) {
    throw new Error('Cannot delete system user');
  }

  // Delete the user (cascading deletes will handle related records like userRoles, sessions, apiKeys)
  await db.delete(schema.users)
    .where(eq(schema.users.id, id));
}

/**
 * List users with pagination
 */
export async function listUsers(options: {
  page?: number;
  limit?: number;
  search?: string;
  roleId?: string;
  isActive?: boolean;
} = {}): Promise<{ users: UserResponse[]; total: number; activeCount: number; inactiveCount: number }> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();
  const page = options.page || 1;
  const limit = Math.min(options.limit || 20, 1000); // Increased max limit to support role filtering
  const offset = (page - 1) * limit;

  // If roleId is provided, we need to join with userRoles table
  if (options.roleId) {
    try {
      // Get user IDs that have this role
      const userRoles = await db.select({ userId: schema.userRoles.userId })
        .from(schema.userRoles)
        .where(eq(schema.userRoles.roleId, options.roleId));

      const userIds = userRoles.map((ur: { userId: string }) => ur.userId).filter(Boolean) as string[];

      if (userIds.length === 0) {
        // No users have this role
        return { users: [], total: 0, activeCount: 0, inactiveCount: 0 };
      }

      // Status-independent conditions (role membership + search). The
      // active/inactive metric cards are computed over these so they reflect
      // the full breakdown regardless of the status filter or page size.
      const statusConditions: SQL[] = [inArray(schema.users.id, userIds)];

      if (options.search) {
        const searchPattern = `%${options.search.toLowerCase()}%`;
        const searchCondition = or(
          like(schema.users.email, searchPattern),
          like(schema.users.username, searchPattern),
          like(schema.users.displayName, searchPattern)
        );
        if (searchCondition) {
          statusConditions.push(searchCondition);
        }
      }

      // Conditions for the paginated list + its total (adds the status filter).
      const conditions: SQL[] = [...statusConditions];
      if (options.isActive !== undefined) {
        conditions.push(eq(schema.users.isActive, options.isActive));
      }

      // Query users with the role
      const users = await db.select()
        .from(schema.users)
        .where(and(...conditions))
        .orderBy(asc(schema.users.username))
        .limit(limit)
        .offset(offset);

      const { total, activeCount, inactiveCount } = await countUsers(db, schema, conditions, statusConditions);

      // Expand user responses
      const userResponses = await Promise.all(users.map((u: User) => expandUserResponse(u)));

      return { users: userResponses, total, activeCount, inactiveCount };
    } catch (error) {
      logger.error({ module: 'RBAC', err: error instanceof Error ? error.message : String(error) }, 'listUsers: error filtering by role');
      // Fall back to returning empty result if role filtering fails
      return { users: [], total: 0, activeCount: 0, inactiveCount: 0 };
    }
  }

  // Original logic when no roleId filter
  let query = db.select().from(schema.users);

  // Status-independent conditions (search only). Active/inactive metric counts
  // are computed over these so they reflect the full breakdown regardless of
  // the status filter or page size.
  const statusConditions: SQL[] = [];

  if (options.search) {
    const searchPattern = `%${options.search.toLowerCase()}%`;
    const searchCondition = or(
      like(schema.users.email, searchPattern),
      like(schema.users.username, searchPattern),
      like(schema.users.displayName, searchPattern)
    );
    if (searchCondition) {
      statusConditions.push(searchCondition);
    }
  }

  // Conditions for the paginated list + its total (adds the status filter).
  const conditions: SQL[] = [...statusConditions];
  if (options.isActive !== undefined) {
    conditions.push(eq(schema.users.isActive, options.isActive));
  }

  if (conditions.length > 0) {
    query = query.where(and(...conditions)) as typeof query;
  }

  const users = await query
    .orderBy(asc(schema.users.username))
    .limit(limit)
    .offset(offset);

  const { total, activeCount, inactiveCount } = await countUsers(db, schema, conditions, statusConditions);

  // Expand user responses
  const userResponses = await Promise.all(users.map((u: User) => expandUserResponse(u)));

  return { users: userResponses, total, activeCount, inactiveCount };
}

/**
 * Count users for the metric cards.
 *
 * - `total` respects every filter (including the status filter) and drives
 *   pagination.
 * - `activeCount` / `inactiveCount` are computed over `statusConditions`
 *   (search + role membership, *without* the status filter) so the cards show
 *   the real active/inactive split and stay stable when the page size or the
 *   status filter changes — the bug they previously had when derived from the
 *   current page only.
 */
async function countUsers(
  db: AnyDb,
  schema: ReturnType<typeof getSchema>,
  conditions: SQL[],
  statusConditions: SQL[],
): Promise<{ total: number; activeCount: number; inactiveCount: number }> {
  const countWhere = async (where: SQL[]): Promise<number> => {
    const result = await db.select({ count: sql<number>`count(*)` })
      .from(schema.users)
      .where(where.length > 0 ? and(...where) : undefined);
    return Number(result[0]?.count || 0);
  };

  const [total, activeCount, inactiveCount] = await Promise.all([
    countWhere(conditions),
    countWhere([...statusConditions, eq(schema.users.isActive, true)]),
    countWhere([...statusConditions, eq(schema.users.isActive, false)]),
  ]);

  return { total, activeCount, inactiveCount };
}

// ============================================
// Role Management
// ============================================

/**
 * Create a new role
 */
export async function createRole(input: CreateRoleInput): Promise<RoleResponse> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();
  const id = randomUUID();
  const now = new Date();

  // Handle default flag - if setting as default, clear default from all other roles
  if (input.isDefault === true) {
    await db.update(schema.roles)
      .set({ isDefault: false, updatedAt: now })
      .where(eq(schema.roles.isDefault, true));
  }

  await db.insert(schema.roles).values({
    id,
    name: input.name.toLowerCase().replace(/\s+/g, '_'),
    displayName: input.displayName,
    description: input.description,
    isSystem: false,
    isDefault: input.isDefault || false,
    priority: 50, // Custom roles get medium priority
    createdAt: now,
    updatedAt: now,
  });

  // Assign permissions
  if (input.permissionIds.length > 0) {
    await db.insert(schema.rolePermissions).values(
      input.permissionIds.map(permId => ({
        id: randomUUID(),
        roleId: id,
        permissionId: permId,
        createdAt: now,
      }))
    );
  }

  // Attach data access policies
  if (input.dataAccessPolicyIds !== undefined) {
    await setPoliciesForRole(id, input.dataAccessPolicyIds);
  }

  return getRoleById(id) as Promise<RoleResponse>;
}

/**
 * Get role by ID
 */
export async function getRoleById(id: string): Promise<RoleResponse | null> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();

  const role = await db.select()
    .from(schema.roles)
    .where(eq(schema.roles.id, id))
    .limit(1);

  if (role.length === 0) return null;

  return expandRoleResponse(role[0]);
}

/**
 * Get role by name
 */
export async function getRoleByName(name: string): Promise<Role | null> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();

  const role = await db.select()
    .from(schema.roles)
    .where(eq(schema.roles.name, name.toLowerCase()))
    .limit(1);

  return role[0] || null;
}

/**
 * Update role
 */
export async function updateRole(
  id: string,
  input: UpdateRoleInput,
  allowSystemRoleModification: boolean = false
): Promise<RoleResponse | null> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();

  // Check if role is a system role
  const existingRole = await db.select()
    .from(schema.roles)
    .where(eq(schema.roles.id, id))
    .limit(1);

  // Only block system role modification if not explicitly allowed (e.g., by super admin)
  if (existingRole[0]?.isSystem && !allowSystemRoleModification) {
    throw new Error('Cannot modify system role');
  }

  const updateData: Partial<Role> = {
    updatedAt: new Date(),
  };

  if (input.displayName !== undefined) updateData.displayName = input.displayName;
  if (input.description !== undefined) updateData.description = input.description;

  // Handle default flag - if setting as default, clear default from all other roles first
  if (input.isDefault === true) {
    await db.update(schema.roles)
      .set({ isDefault: false, updatedAt: new Date() })
      .where(eq(schema.roles.isDefault, true));
    updateData.isDefault = true;
  } else if (input.isDefault === false) {
    updateData.isDefault = false;
  }

  await db.update(schema.roles)
    .set(updateData)
    .where(eq(schema.roles.id, id));

  // Update permissions if provided
  if (input.permissionIds !== undefined) {
    await db.delete(schema.rolePermissions).where(eq(schema.rolePermissions.roleId, id));

    if (input.permissionIds.length > 0) {
      await db.insert(schema.rolePermissions).values(
        input.permissionIds.map(permId => ({
          id: randomUUID(),
          roleId: id,
          permissionId: permId,
          createdAt: new Date(),
        }))
      );
    }
  }

  // Update attached data access policies if provided
  if (input.dataAccessPolicyIds !== undefined) {
    await setPoliciesForRole(id, input.dataAccessPolicyIds);
  }

  return getRoleById(id);
}

/**
 * Delete role
 */
export async function deleteRole(id: string): Promise<void> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();

  // Check if role is a system role
  const role = await db.select()
    .from(schema.roles)
    .where(eq(schema.roles.id, id))
    .limit(1);

  if (role[0]?.isSystem) {
    throw new Error('Cannot delete system role');
  }

  // Delete role (cascade will handle related records)
  await db.delete(schema.roles).where(eq(schema.roles.id, id));
}

/**
 * List all roles
 */
export async function listRoles(): Promise<RoleResponse[]> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();

  const roles = await db.select()
    .from(schema.roles)
    .orderBy(desc(schema.roles.priority), asc(schema.roles.name));

  return Promise.all(roles.map((r: Role) => expandRoleResponse(r)));
}

// ============================================
// Permission Management
// ============================================

/**
 * Get all permissions
 */
export async function listPermissions(): Promise<Permission[]> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();

  return db.select()
    .from(schema.permissions)
    .orderBy(asc(schema.permissions.category), asc(schema.permissions.name));
}

/**
 * Get permissions by category
 */
export async function getPermissionsByCategory(): Promise<Record<string, Permission[]>> {
  const permissions = await listPermissions();

  return permissions.reduce((acc, perm) => {
    if (!acc[perm.category]) {
      acc[perm.category] = [];
    }
    acc[perm.category].push(perm);
    return acc;
  }, {} as Record<string, Permission[]>);
}

/**
 * Check if user has a specific permission
 */
export async function userHasPermission(
  userId: string,
  permission: PermissionName
): Promise<boolean> {
  const permissions = await effectivePermissions(userId);
  return permissions.includes(permission);
}

/**
 * The permissions a check about `userId` is answered from: the token's own
 * list when the request was made with a token of that account (its scope must
 * hold wherever a route asks), else the account's permissions through its roles.
 */
async function effectivePermissions(userId: string): Promise<readonly string[]> {
  return tokenPermissionsFor(userId) ?? getUserPermissions(userId);
}

/**
 * Check if user has any of the specified permissions
 */
export async function userHasAnyPermission(
  userId: string,
  permissions: PermissionName[]
): Promise<boolean> {
  const userPerms = await effectivePermissions(userId);
  return permissions.some(p => userPerms.includes(p));
}

/**
 * Check if user has all of the specified permissions
 */
export async function userHasAllPermissions(
  userId: string,
  permissions: PermissionName[]
): Promise<boolean> {
  const userPerms = await effectivePermissions(userId);
  return permissions.every(p => userPerms.includes(p));
}

/**
 * Get all permissions for a user (through their roles)
 */
export async function getUserPermissions(userId: string): Promise<string[]> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();

  // Get user's roles
  const userRolesData = await db.select({ roleId: schema.userRoles.roleId })
    .from(schema.userRoles)
    .where(eq(schema.userRoles.userId, userId));

  if (userRolesData.length === 0) return [];

  const roleIds = userRolesData.map((ur: { roleId: string }) => ur.roleId);

  // Get permissions for those roles
  const rolePerms = await db.select({ permissionId: schema.rolePermissions.permissionId })
    .from(schema.rolePermissions)
    .where(inArray(schema.rolePermissions.roleId, roleIds));

  if (rolePerms.length === 0) return [];

  const permIds = rolePerms.map((rp: { permissionId: string }) => rp.permissionId);

  // Get permission names
  const permissions = await db.select({ name: schema.permissions.name })
    .from(schema.permissions)
    .where(inArray(schema.permissions.id, permIds));

  return [...new Set(permissions.map((p: { name: string }) => p.name))] as string[];
}

/**
 * Get all roles for a user
 */
export async function getUserRoles(userId: string): Promise<string[]> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();

  const userRolesData = await db.select({ roleId: schema.userRoles.roleId })
    .from(schema.userRoles)
    .where(eq(schema.userRoles.userId, userId));

  if (userRolesData.length === 0) return [];

  const roleIds = userRolesData.map((ur: { roleId: string }) => ur.roleId);

  const roles = await db.select({ name: schema.roles.name })
    .from(schema.roles)
    .where(inArray(schema.roles.id, roleIds));

  return roles.map((r: { name: string }) => r.name);
}

// ============================================
// Authentication
// ============================================

/**
 * Create a session row and JWT pair for an already-verified user.
 * Shared by password login and SSO login.
 */
export async function createSessionAndTokens(
  user: User,
  ipAddress?: string,
  userAgent?: string
): Promise<{ user: UserResponse; tokens: TokenPair }> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();

  await db.update(schema.users)
    .set({ lastLoginAt: new Date() })
    .where(eq(schema.users.id, user.id));

  const [roles, permissions] = await Promise.all([
    getUserRoles(user.id),
    getUserPermissions(user.id),
  ]);

  const sessionId = randomUUID();
  const tokens = await generateTokenPair(user.id, user.email, user.username, roles, permissions, sessionId);

  await db.insert(schema.sessions).values({
    id: sessionId,
    userId: user.id,
    refreshToken: tokens.refreshToken,
    ipAddress,
    userAgent,
    expiresAt: new Date(Date.now() + getRefreshTokenExpiryMs()),
    createdAt: new Date(),
  });

  const userResponse = await expandUserResponse(user);
  return { user: userResponse, tokens };
}

/**
 * Authenticate user and generate tokens.
 *
 * @returns Token pair + user on success, or `null` when credentials are invalid.
 * @throws {AppError} AppError.unauthorized when an SSO-linked non-admin attempts
 *   password login (account exists and password is correct, but SSO is required).
 */
export async function authenticateUser(
  identifier: string,
  password: string,
  ipAddress?: string,
  userAgent?: string
): Promise<{ user: UserResponse; tokens: TokenPair } | null> {
  const user = await getUserByEmailOrUsername(identifier);

  if (!user) {
    return null;
  }

  // Verify the password before revealing anything about account state — an
  // inactive-account message must only reach someone who supplied the correct
  // credentials, to avoid leaking which accounts exist (user enumeration).
  const isValid = await verifyPassword(password, user.passwordHash);
  if (!isValid) {
    return null;
  }

  if (!user.isActive) {
    throw AppError.unauthorized('This account is inactive. Contact an administrator to reactivate it.');
  }

  // SSO-linked accounts must use SSO — except admins (break-glass access).
  const { userHasSsoIdentity } = await import('../sso/identity');
  if (await userHasSsoIdentity(user.id)) {
    const roles = await getUserRoles(user.id);
    const isAdminUser = roles.includes(SYSTEM_ROLES.SUPER_ADMIN) || roles.includes(SYSTEM_ROLES.ADMIN);
    if (!isAdminUser) {
      throw AppError.unauthorized('This account uses SSO sign-in. Please use your identity provider to log in.');
    }
  }

  // Check if password needs rehashing
  if (needsRehash(user.passwordHash)) {
    const newHash = await hashPassword(password);
    const db = getDatabase() as AnyDb;
    const schema = getSchema();
    await db.update(schema.users)
      .set({ passwordHash: newHash })
      .where(eq(schema.users.id, user.id));
  }

  return createSessionAndTokens(user, ipAddress, userAgent);
}

/**
 * Refresh access token
 */
export async function refreshAccessToken(
  refreshToken: string
): Promise<TokenPair | null> {
  const db = getDatabase() as AnyDb;
  const schema = getSchema();

  // Find session by refresh token
  const session = await db.select()
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.refreshToken, refreshToken),
        sql`${schema.sessions.revokedAt} IS NULL`
      )
    )
    .limit(1);

  if (session.length === 0) return null;

  const sessionData = session[0];

  // Check if session is expired
  if (new Date(sessionData.expiresAt) < new Date()) {
    return null;
  }

  // Get user
  const user = await db.select()
    .from(schema.users)
    .where(eq(schema.users.id, sessionData.userId))
    .limit(1);

  if (user.length === 0 || !user[0].isActive) {
    return null;
  }

  // Get roles and permissions
  const [roles, permissions] = await Promise.all([
    getUserRoles(user[0].id),
    getUserPermissions(user[0].id),
  ]);

  // Generate new token pair
  const newSessionId = randomUUID();
  const tokens = await generateTokenPair(
    user[0].id,
    user[0].email,
    user[0].username,
    roles,
    permissions,
    newSessionId
  );

  // Revoke old session and create new one
  await db.update(schema.sessions)
    .set({ revokedAt: new Date() })
    .where(eq(schema.sessions.id, sessionData.id));

  await db.insert(schema.sessions).values({
    id: newSessionId,
    userId: user[0].id,
    refreshToken: tokens.refreshToken,
    ipAddress: sessionData.ipAddress,
    userAgent: sessionData.userAgent,
    expiresAt: new Date(Date.now() + getRefreshTokenExpiryMs()),
    createdAt: new Date(),
  });

  // Update last used
  await db.update(schema.sessions)
    .set({ lastUsedAt: new Date() })
    .where(eq(schema.sessions.id, newSessionId));

  return tokens;
}

/**
 * Logout user (revoke session)
 */
export async function logoutUser(sessionId: string): Promise<void> {
  const db = getDatabase() as any;
  const schema = getSchema();

  await db.update(schema.sessions)
    .set({ revokedAt: new Date() })
    .where(eq(schema.sessions.id, sessionId));
}

/**
 * Logout user from all sessions
 */
export async function logoutAllSessions(userId: string): Promise<void> {
  const db = getDatabase() as any;
  const schema = getSchema();

  await db.update(schema.sessions)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(schema.sessions.userId, userId),
        sql`${schema.sessions.revokedAt} IS NULL`
      )
    );
}

// ============================================
// Audit Logging
// ============================================

/**
 * Create an audit log entry
 */
export async function createAuditLog(
  action: AuditAction,
  userId?: string,
  options?: {
    resourceType?: string;
    resourceId?: string;
    details?: Record<string, unknown>;
    ipAddress?: string;
    userAgent?: string;
    status?: 'success' | 'failed' | 'failure';
    errorMessage?: string;
    // Client info fields (parsed from User-Agent and HTTP headers)
    browser?: string;
    browserVersion?: string;
    os?: string;
    osVersion?: string;
    deviceType?: string;
    language?: string;
    country?: string;
    timezone?: string;
    city?: string;
    countryRegion?: string;
    deviceModel?: string;
    architecture?: string;
    /** Not stored: carried on the stdout line (AUDIT_LOG_STDOUT) to join it to the request's log lines. */
    requestId?: string;
  }
): Promise<void> {
  const db = getDatabase() as any;
  const schema = getSchema();

  // Fetch user details for snapshot if userId is provided
  let usernameSnapshot: string | undefined;
  let emailSnapshot: string | undefined;
  let displayNameSnapshot: string | undefined;

  if (userId) {
    try {
      const user = await getUserById(userId);
      if (user) {
        usernameSnapshot = user.username;
        emailSnapshot = user.email;
        displayNameSnapshot = user.displayName || undefined;
      }
    } catch (error) {
      // Ignore error if user fetch fails, just log without snapshot
      logger.warn({ module: 'RBAC', userId, err: error instanceof Error ? error.message : String(error) }, 'createAuditLog: failed to fetch user snapshot');
    }
  }

  const id = randomUUID();
  const status = options?.status || 'success';
  const createdAt = new Date();

  await db.insert(schema.auditLogs).values({
    id,
    userId,
    action,
    resourceType: options?.resourceType,
    resourceId: options?.resourceId,
    details: options?.details,
    ipAddress: options?.ipAddress,
    userAgent: options?.userAgent,
    status,
    errorMessage: options?.errorMessage,
    usernameSnapshot,
    emailSnapshot,
    displayNameSnapshot,
    browser: options?.browser,
    browserVersion: options?.browserVersion,
    os: options?.os,
    osVersion: options?.osVersion,
    deviceType: options?.deviceType,
    language: options?.language,
    country: options?.country,
    timezone: options?.timezone,
    city: options?.city,
    countryRegion: options?.countryRegion,
    deviceModel: options?.deviceModel,
    architecture: options?.architecture,
    createdAt,
  });

  // After the row is stored, and never throwing: the database is the record.
  emitAuditEvent({
    id,
    createdAt,
    action,
    status,
    userId,
    usernameSnapshot,
    emailSnapshot,
    resourceType: options?.resourceType,
    resourceId: options?.resourceId,
    errorMessage: options?.errorMessage,
    details: options?.details,
    ipAddress: options?.ipAddress,
    requestId: options?.requestId,
  });
}

/** The request id the `requestId` middleware put on a Hono context, when the caller passed one. */
function requestIdOf(c: object): string | undefined {
  if (!('get' in c) || typeof c.get !== 'function') return undefined;
  try {
    const value: unknown = c.get('requestId');
    return typeof value === 'string' && value !== '' ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Create an audit log entry with auto-extracted client info from a Hono context.
 * This is the preferred method for route handlers — it automatically parses
 * the User-Agent, Accept-Language, and CDN country headers.
 */
export async function createAuditLogWithContext(
  c: { req: { header: (name: string) => string | undefined } },
  action: AuditAction,
  userId?: string,
  options?: {
    resourceType?: string;
    resourceId?: string;
    details?: Record<string, unknown>;
    ipAddress?: string;
    status?: 'success' | 'failed' | 'failure';
    errorMessage?: string;
  }
): Promise<void> {
  const { extractClientInfo, getClientHeaders } = await import('../../utils/parseUserAgent');
  const headers = getClientHeaders(c);
  const clientInfo = extractClientInfo(headers);

  await createAuditLog(action, userId, {
    ...options,
    ipAddress: options?.ipAddress || headers.ipAddress,
    userAgent: headers.userAgent,
    requestId: requestIdOf(c),
    browser: clientInfo.browser || undefined,
    browserVersion: clientInfo.browserVersion || undefined,
    os: clientInfo.os || undefined,
    osVersion: clientInfo.osVersion || undefined,
    deviceType: clientInfo.deviceType !== 'Unknown' ? clientInfo.deviceType : undefined,
    language: clientInfo.language || undefined,
    country: clientInfo.country || undefined,
    timezone: clientInfo.timezone || undefined,
    city: clientInfo.city || undefined,
    countryRegion: clientInfo.countryRegion || undefined,
    deviceModel: clientInfo.deviceModel || undefined,
    architecture: clientInfo.architecture || undefined,
  });
}

/**
 * Get audit logs with pagination
 */
export async function getAuditLogs(options: {
  page?: number;
  limit?: number;
  userId?: string;
  username?: string;
  email?: string;
  action?: string;
  status?: 'success' | 'failed' | 'failure';
  startDate?: Date;
  endDate?: Date;
  // Internal flag to allow higher limits for system operations
  _internal?: boolean;
} = {}): Promise<{ logs: any[]; total: number }> {
  const db = getDatabase() as any;
  const schema = getSchema();
  const page = options.page || 1;
  // Allow higher limits for query log matching and other system operations
  // Regular API calls are limited to 100, but allow up to 5000 for system operations
  // This is safe because audit logs are filtered by date range and action
  const maxLimit = 5000; // Increased from 100 to support query log matching
  const limit = Math.min(options.limit || 50, maxLimit);
  const offset = (page - 1) * limit;

  const conditions = [];

  if (options.userId) {
    conditions.push(eq(schema.auditLogs.userId, options.userId));
  }

  if (options.username) {
    conditions.push(like(schema.auditLogs.usernameSnapshot, `%${options.username.toLowerCase()}%`));
  }

  if (options.email) {
    conditions.push(like(schema.auditLogs.emailSnapshot, `%${options.email.toLowerCase()}%`));
  }

  if (options.action) {
    conditions.push(eq(schema.auditLogs.action, options.action));
  }

  if (options.status) {
    conditions.push(eq(schema.auditLogs.status, options.status));
  }

  // Add date range filtering
  if (options.startDate) {
    conditions.push(gte(schema.auditLogs.createdAt, options.startDate));
  }

  if (options.endDate) {
    conditions.push(lte(schema.auditLogs.createdAt, options.endDate));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const logs = await db.select()
    .from(schema.auditLogs)
    .where(whereClause)
    .orderBy(desc(schema.auditLogs.createdAt))
    .limit(limit)
    .offset(offset);

  const countResult = await db.select({ count: sql<number>`count(*)` })
    .from(schema.auditLogs)
    .where(whereClause);

  return {
    logs,
    total: Number(countResult[0]?.count || 0),
  };
}

/**
 * Delete audit logs with filters
 */
export async function deleteAuditLogs(options: {
  userId?: string;
  username?: string;
  email?: string;
  action?: string;
  status?: 'success' | 'failed' | 'failure';
  startDate?: Date;
  endDate?: Date;
} = {}): Promise<{ deletedCount: number }> {
  const db = getDatabase() as any;
  const schema = getSchema();

  const conditions = [];

  if (options.userId) {
    conditions.push(eq(schema.auditLogs.userId, options.userId));
  }

  if (options.username) {
    conditions.push(like(schema.auditLogs.usernameSnapshot, `%${options.username.toLowerCase()}%`));
  }

  if (options.email) {
    conditions.push(like(schema.auditLogs.emailSnapshot, `%${options.email.toLowerCase()}%`));
  }

  if (options.action) {
    conditions.push(eq(schema.auditLogs.action, options.action));
  }

  if (options.status) {
    conditions.push(eq(schema.auditLogs.status, options.status));
  }

  if (options.startDate) {
    conditions.push(gte(schema.auditLogs.createdAt, options.startDate));
  }

  if (options.endDate) {
    conditions.push(lte(schema.auditLogs.createdAt, options.endDate));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const result = await db.delete(schema.auditLogs)
    .where(whereClause);

  // For SQLite/LibSQL, the result might not have rowsAffected in the same way as Postgres
  // But usually execute() returns information about affected rows.
  // In Drizzle with SQLite/LibSQL, it returns { rowsAffected: number }

  return {
    deletedCount: result.rowsAffected || 0,
  };
}

/**
 * Get audit metadata (distinct values for filters)
 */
export async function getAuditMetadata(): Promise<{
  usernames: string[];
  emails: string[];
  statuses: string[];
}> {
  const db = getDatabase() as any;
  const schema = getSchema();

  const [usernames, emails, statuses] = await Promise.all([
    db.selectDistinct({ value: schema.auditLogs.usernameSnapshot })
      .from(schema.auditLogs)
      .where(sql`${schema.auditLogs.usernameSnapshot} IS NOT NULL`)
      .orderBy(asc(schema.auditLogs.usernameSnapshot)),
    db.selectDistinct({ value: schema.auditLogs.emailSnapshot })
      .from(schema.auditLogs)
      .where(sql`${schema.auditLogs.emailSnapshot} IS NOT NULL`)
      .orderBy(asc(schema.auditLogs.emailSnapshot)),
    db.selectDistinct({ value: schema.auditLogs.status })
      .from(schema.auditLogs)
      .orderBy(asc(schema.auditLogs.status)),
  ]);

  return {
    usernames: usernames.map((r: any) => r.value).filter(Boolean),
    emails: emails.map((r: any) => r.value).filter(Boolean),
    statuses: statuses.map((r: any) => r.value).filter(Boolean),
  };
}

// ============================================
// Helper Functions
// ============================================

/**
 * Expand user to UserResponse format
 */
async function expandUserResponse(user: User): Promise<UserResponse> {
  const { userHasSsoIdentity } = await import('../sso/identity');
  const [roles, permissions, hasSsoIdentity] = await Promise.all([
    getUserRoles(user.id),
    getUserPermissions(user.id),
    userHasSsoIdentity(user.id),
  ]);

  const bootstrap = readBootstrapMetadata(user.metadata);

  return {
    id: user.id,
    email: user.email,
    username: user.username,
    displayName: user.displayName,
    avatarUrl: user.avatarUrl,
    isActive: user.isActive,
    hasSsoIdentity,
    bootstrapOnboardingPending: bootstrap.pending,
    requiresPasswordChange: bootstrap.requiresPasswordChange,
    roles,
    permissions,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
  };
}

interface BootstrapMetadata {
  pending: boolean;
  requiresPasswordChange: boolean;
  raw: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readBootstrapMetadata(metadata: unknown): BootstrapMetadata {
  if (!isRecord(metadata) || !isRecord(metadata.onboardingBootstrap)) {
    return { pending: false, requiresPasswordChange: false, raw: {} };
  }

  const raw = metadata.onboardingBootstrap;
  return {
    pending: raw.status === 'pending',
    requiresPasswordChange: raw.status === 'pending' && raw.requiresPasswordChange === true,
    raw,
  };
}

/**
 * Expand role to RoleResponse format
 */
async function expandRoleResponse(role: Role): Promise<RoleResponse> {
  const db = getDatabase() as any;
  const schema = getSchema();

  // Get permission names for this role
  const rolePerms = await db.select({ permissionId: schema.rolePermissions.permissionId })
    .from(schema.rolePermissions)
    .where(eq(schema.rolePermissions.roleId, role.id));

  let permissions: string[] = [];
  if (rolePerms.length > 0) {
    const permIds = rolePerms.map((rp: { permissionId: string }) => rp.permissionId);
    const perms = await db.select({ name: schema.permissions.name })
      .from(schema.permissions)
      .where(inArray(schema.permissions.id, permIds));
    permissions = perms.map((p: { name: string }) => p.name) as string[];
  }

  // Get user count for this role
  const userCountResult = await db.select({ count: sql<number>`count(*)` })
    .from(schema.userRoles)
    .where(eq(schema.userRoles.roleId, role.id));

  // Get attached data access policy ids
  const dataAccessPolicyIds = await getPolicyIdsForRole(role.id);

  return {
    id: role.id,
    name: role.name,
    displayName: role.displayName,
    description: role.description,
    isSystem: role.isSystem,
    isDefault: role.isDefault,
    priority: role.priority,
    permissions,
    dataAccessPolicyIds,
    userCount: Number(userCountResult[0]?.count || 0),
  };
}
