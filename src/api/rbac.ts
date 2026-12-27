/**
 * RBAC API Client
 * 
 * Frontend API client for the Role-Based Access Control system.
 */

import {
  ApiError,
  apiUrl,
  getSessionId,
  connectionIdentityHeaders,
  clearSession,
  setRbacTokens,
  getRbacAccessToken,
  getRbacRefreshToken,
  clearRbacTokens,
  refreshTokens,
  type RbacTokens
} from './client';
import { log } from '@/lib/log';

// ============================================
// Types
// ============================================

export interface RbacUser {
  id: string;
  email: string;
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
  isActive: boolean;
  /** True when the user has at least one linked SSO identity (no usable local password). */
  hasSsoIdentity: boolean;
  /** True only for the system administrator seeded on a fresh installation. */
  bootstrapOnboardingPending: boolean;
  /** True while the freshly seeded administrator still uses the built-in password. */
  requiresPasswordChange: boolean;
  roles: string[];
  rolesMetadata?: Array<{
    name: string;
    displayName: string;
    description: string | null;
  }>;
  permissions: string[];
  lastLoginAt: string | null;
  createdAt: string;
}

export interface ProfileResponse {
  user: RbacUser;
  connections: any[]; // ClickHouseConnection[] - already defined but kept simple for now
  dataAccessRules: DataAccessRule[];
}

export interface RbacRole {
  id: string;
  name: string;
  displayName: string;
  description: string | null;
  isSystem: boolean;
  isDefault: boolean;
  priority: number;
  permissions: string[];
  dataAccessPolicyIds: string[];
  userCount?: number;
}

export interface RbacPermission {
  id: string;
  name: string;
  displayName: string;
  description: string | null;
  category: string;
}

// ============================================
// AI Models API
// ============================================

import type { ProviderType } from '@/constants/aiProviders';
import type { AiModelParams } from '@/constants/aiModelParams';
import type { AiActionTier, AiToolkit } from './aiActions';

export interface AiProvider {
  id: string;
  name: string;
  providerType: ProviderType;
  baseUrl: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAiProviderInput {
  name: string;
  providerType: ProviderType;
  baseUrl?: string | null;
  apiKey?: string;
  isActive?: boolean;
  // Bedrock only — sent instead of apiKey (all three together).
  awsRegion?: string;
  awsAccessKeyId?: string;
  awsSecretAccessKey?: string;
}

export interface UpdateAiProviderInput {
  name?: string;
  providerType?: ProviderType;
  baseUrl?: string | null;
  apiKey?: string;
  isActive?: boolean;
  // Bedrock only — sent instead of apiKey (all three together).
  awsRegion?: string;
  awsAccessKeyId?: string;
  awsSecretAccessKey?: string;
}

/** Token prices in USD per 1M tokens (ADR 0020); cache prices fall back to `input`. */
export interface AiModelPricing {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface AiBaseModel {
  id: string;
  providerId: string;
  name: string;
  modelId: string;
  params: AiModelParams | null;
  /** Null when no price is set: AI activity then shows tokens without cost. */
  pricing: AiModelPricing | null;
  /** Input window from LangChain's model profile; null when it does not know the model (ADR 0022). */
  profileContextWindow?: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAiBaseModelInput {
  providerId: string;
  name: string;
  modelId: string;
  params?: AiModelParams | null;
  pricing?: AiModelPricing | null;
}

export interface UpdateAiBaseModelInput {
  name?: string;
  modelId?: string;
  /** Whole-object replace; null clears all runtime params. */
  params?: AiModelParams | null;
  /** Whole-object replace; null clears the price. */
  pricing?: AiModelPricing | null;
}

export interface AiConfig {
  id: string;
  modelId: string;
  name: string;
  isActive: boolean;
  isDefault: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  model: AiBaseModel;
  provider: AiProvider;
}

export interface CreateAiConfigInput {
  modelId: string;
  name: string;
  isActive?: boolean;
  isDefault?: boolean;
}

export interface UpdateAiConfigInput {
  name?: string;
  isActive?: boolean;
  isDefault?: boolean;
}

export const rbacAiProvidersApi = {
  async list(): Promise<AiProvider[]> {
    return rbacFetch('/ai-providers');
  },
  async getById(id: string): Promise<AiProvider> {
    return rbacFetch(`/ai-providers/${id}`);
  },
  async create(input: CreateAiProviderInput): Promise<AiProvider> {
    return rbacFetch('/ai-providers', { method: 'POST', body: input });
  },
  async update(id: string, input: UpdateAiProviderInput): Promise<AiProvider> {
    return rbacFetch(`/ai-providers/${id}`, { method: 'PATCH', body: input });
  },
  async delete(id: string): Promise<void> {
    await rbacFetch(`/ai-providers/${id}`, { method: 'DELETE' });
  },
};

export const rbacAiBaseModelsApi = {
  async list(providerId?: string): Promise<AiBaseModel[]> {
    const query = providerId ? `?providerId=${providerId}` : '';
    return rbacFetch(`/ai-base-models${query}`);
  },
  async getById(id: string): Promise<AiBaseModel> {
    return rbacFetch(`/ai-base-models/${id}`);
  },
  async create(input: CreateAiBaseModelInput): Promise<AiBaseModel> {
    return rbacFetch('/ai-base-models', { method: 'POST', body: input });
  },
  async update(id: string, input: UpdateAiBaseModelInput): Promise<AiBaseModel> {
    return rbacFetch(`/ai-base-models/${id}`, { method: 'PATCH', body: input });
  },
  async delete(id: string): Promise<void> {
    await rbacFetch(`/ai-base-models/${id}`, { method: 'DELETE' });
  },
};

export const rbacAiConfigsApi = {
  async list(options?: {
    search?: string;
    activeOnly?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<{ configs: AiConfig[]; total: number }> {
    const params = new URLSearchParams();
    if (options?.search) params.set('search', options.search);
    if (options?.activeOnly) params.set('activeOnly', 'true');
    if (options?.limit) params.set('limit', String(options.limit));
    if (options?.offset) params.set('offset', String(options.offset));

    const query = params.toString();
    return rbacFetch(`/ai-models${query ? `?${query}` : ''}`);
  },
  async getById(id: string): Promise<AiConfig> {
    return rbacFetch(`/ai-models/${id}`);
  },
  async create(input: CreateAiConfigInput): Promise<AiConfig> {
    return rbacFetch('/ai-models', { method: 'POST', body: input });
  },
  async update(id: string, input: UpdateAiConfigInput): Promise<AiConfig> {
    return rbacFetch(`/ai-models/${id}`, { method: 'PATCH', body: input });
  },
  async delete(id: string): Promise<void> {
    await rbacFetch(`/ai-models/${id}`, { method: 'DELETE' });
  },
};

// RbacTokens imported from client.ts

export interface RbacLoginResponse {
  user: RbacUser;
  tokens: RbacTokens;
}

export interface RbacAuditLog {
  id: string;
  userId: string | null;
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  details: Record<string, unknown> | null;
  ipAddress: string | null;
  userAgent: string | null;
  status: 'success' | 'failed' | 'failure';
  errorMessage: string | null;
  createdAt: string;
  usernameSnapshot?: string | null;
  emailSnapshot?: string | null;
  displayNameSnapshot?: string | null;
  // Browser / OS
  browser?: string | null;
  browserVersion?: string | null;
  os?: string | null;
  osVersion?: string | null;
  deviceType?: string | null;
  // Device hardware (migration 1.18.0)
  deviceModel?: string | null;
  architecture?: string | null;
  // Locale
  language?: string | null;
  // Geo (migration 1.18.0)
  country?: string | null;
  city?: string | null;
  countryRegion?: string | null;
  timezone?: string | null;
}

export interface CreateUserInput {
  email: string;
  username: string;
  password?: string;
  displayName?: string;
  roleIds?: string[];
  generatePassword?: boolean;
}

export interface UpdateUserInput {
  email?: string;
  username?: string;
  displayName?: string;
  avatarUrl?: string | null;
  isActive?: boolean;
  roleIds?: string[];
}

export interface CreateRoleInput {
  name: string;
  displayName: string;
  description?: string;
  permissionIds: string[];
  dataAccessPolicyIds: string[];
  isDefault?: boolean;
}

export interface UpdateRoleInput {
  displayName?: string;
  description?: string | null;
  permissionIds?: string[];
  dataAccessPolicyIds?: string[];
  isDefault?: boolean;
}

// ============================================
// Token Management
// ============================================

// Token management functions imported from client.ts

// ============================================
// API Client with Auth Header
// ============================================

interface RbacFetchOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  responseType?: 'json' | 'blob';
  signal?: AbortSignal;
  unwrapData?: boolean;
}

async function rbacFetch<T>(
  endpoint: string,
  options: RbacFetchOptions = {},
  authRefreshAttempted = false,
): Promise<T> {
  const accessToken = getRbacAccessToken();
  const sessionId = getSessionId();

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    ...(options.headers || {}),
  };

  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  // Add session ID if available (for ClickHouse operations)
  // Only add if not already provided in options.headers
  // ADR 0010: name the connection as well as the session, or connection-scoped
  // routes fail closed with 409 CONNECTION_CONTEXT_STALE.
  for (const [key, value] of Object.entries(connectionIdentityHeaders())) {
    if (!headers[key]) headers[key] = value;
  }

  const fetchOptions: RequestInit = {
    method: options.method || 'GET',
    headers,
    credentials: 'include',
    signal: options.signal,
  };

  // Handle body - stringify if it's an object
  if (options.body !== undefined) {
    fetchOptions.body = typeof options.body === 'string'
      ? options.body
      : JSON.stringify(options.body);
  }

  const response = await fetch(apiUrl(`/rbac${endpoint}`), fetchOptions);

  if (!response.ok) {
    // Try to refresh token on 401
    // We try to refresh even if we didn't send an access token (e.g. it was deleted), 
    // because we might still have a valid refresh token.
    if (response.status === 401 && !authRefreshAttempted) {
      const refreshed = await refreshTokens();
      if (refreshed) {
        // Retry with new token
        return rbacFetch<T>(endpoint, options, true);
      }
    }
    if (response.status === 401) {
      // Refresh failed (or the retried token was also rejected) - trigger logout.
      clearSession();
      clearRbacTokens();
      window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    }

    // Try to parse error as JSON even if we expect a blob, as errors are usually JSON
    let errorData;
    try {
      errorData = await response.json();
    } catch {
      // ignore
    }

    throw new ApiError(
      errorData?.error?.message || 'Request failed',
      response.status,
      errorData?.error?.code,
      errorData?.error?.category,
      errorData?.error?.details,
    );
  }

  if (options.responseType === 'blob') {
    return (await response.blob()) as unknown as T;
  }

  const data = await response.json();
  return options.unwrapData === false ? data : data.data;
}

// refreshTokens imported from client.ts

// ============================================
// Auth API
// ============================================

export const rbacAuthApi = {
  /**
   * Login with email/username and password
   */
  async login(identifier: string, password: string): Promise<RbacLoginResponse> {
    // ... existing implementation
    const response = await fetch(apiUrl('/rbac/auth/login'), {
      credentials: 'include',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ identifier, password }),
    });

    const data = await response.json();

    if (!response.ok) {
      throw new ApiError(
        data.error?.message || 'Login failed',
        response.status,
        data.error?.code
      );
    }

    // Store tokens
    setRbacTokens(data.data.tokens);

    return data.data;
  },

  /**
   * Logout current session
   */
  async logout(): Promise<void> {
    try {
      await rbacFetch('/auth/logout', { method: 'POST' });
    } finally {
      clearRbacTokens();
    }
  },

  /**
   * Logout from all sessions
   */
  async logoutAll(): Promise<void> {
    try {
      await rbacFetch('/auth/logout-all', { method: 'POST' });
    } finally {
      clearRbacTokens();
    }
  },

  /**
   * Get current user info
   */
  async getCurrentUser(): Promise<RbacUser> {
    const response = await rbacFetch<{ user: RbacUser }>('/auth/me');
    return response.user;
  },

  /**
   * Get aggregated profile for preferences
   */
  async getProfile(): Promise<ProfileResponse> {
    return rbacFetch('/auth/profile');
  },

  /**
   * Change password
   */
  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    await rbacFetch('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    });
  },

  /**
   * Validate current token
   */
  async validateToken(): Promise<{
    valid: boolean;
    userId: string;
    username: string;
    roles: string[];
    permissions: string[];
  }> {
    return rbacFetch('/auth/validate');
  },
};

// ============================================
// Personal Access Tokens API (ADR 0011)
// Self-service machine credentials for the future CLI / MCP server.
// The UI always uses the browser JWT session here — PAT secrets created
// through this API are shown once and never stored client-side.
// ============================================

export interface PatToken {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  revokedAt: string | null;
}

export interface CreatePatInput {
  name: string;
  expiresAt?: string | null;
  scopes?: string[];
}

export interface CreatedPatResponse {
  token: PatToken;
  /** Raw secret — displayed once, never retrievable again. */
  rawToken: string;
}

export const rbacPatApi = {
  /**
   * List the current user's tokens (metadata only).
   */
  async list(): Promise<PatToken[]> {
    const response = await rbacFetch<{ tokens: PatToken[] }>('/pats');
    return response.tokens;
  },

  /**
   * Create a token. The raw secret is returned exactly once.
   */
  async create(input: CreatePatInput): Promise<CreatedPatResponse> {
    return rbacFetch<CreatedPatResponse>('/pats', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  /**
   * Revoke one of the current user's tokens (idempotent).
   * Revoked tokens disappear from the list; the audit log keeps the trail.
   */
  async revoke(id: string): Promise<PatToken> {
    const response = await rbacFetch<{ token: PatToken }>(`/pats/${id}`, {
      method: 'DELETE',
    });
    return response.token;
  },

  /**
   * Rotate a token: invalidate the secret and mint a replacement with
   * identical name, scopes, and expiry. The new secret is returned once.
   */
  async rotate(id: string): Promise<CreatedPatResponse> {
    return rbacFetch<CreatedPatResponse>(`/pats/${id}/rotate`, {
      method: 'POST',
    });
  },

  /** The token's MCP/CLI write policy (ADR 0025) and the administrator's ceiling over it. */
  async getWritePolicy(id: string): Promise<PatWritePolicyView> {
    return rbacFetch<PatWritePolicyView>(`/pats/${id}/write-policy`);
  },

  async setWritePolicy(id: string, policy: PatWritePolicy): Promise<PatWritePolicy> {
    const response = await rbacFetch<{ policy: PatWritePolicy }>(`/pats/${id}/write-policy`, {
      method: 'PUT',
      body: JSON.stringify(policy),
    });
    return response.policy;
  },
};

/** Which toolkits a token gets as write tools, and how each tier is handled (ADR 0025). */
export interface PatWritePolicy {
  toolkits: AiToolkit[];
  t1: 'auto' | 'confirm' | 'off';
  t2: 'auto' | 'confirm' | 'off';
  t3: 'approver' | 'off';
}

export interface PatWritePolicyView {
  policy: PatWritePolicy;
  ceiling: { toolkits: AiToolkit[]; maxTier: AiActionTier };
}

// ============================================
// Users API
// ============================================

/** A user's linked SSO identity, as returned by the users API (no secrets). */
export interface SsoIdentityInfo {
  id: string;
  provider: string;
  displayName: string;
  email: string | null;
  createdAt: string;
  lastLoginAt: string | null;
}

export const rbacUsersApi = {
  /**
   * List users
   */
  async list(options?: {
    page?: number;
    limit?: number;
    search?: string;
    roleId?: string;
    isActive?: boolean;
  }): Promise<{ users: RbacUser[]; total: number; activeCount: number; inactiveCount: number }> {
    const params = new URLSearchParams();
    if (options?.page) params.set('page', String(options.page));
    if (options?.limit) params.set('limit', String(options.limit));
    if (options?.search) params.set('search', options.search);
    if (options?.roleId) params.set('roleId', options.roleId);
    if (options?.isActive !== undefined) params.set('isActive', String(options.isActive));

    return rbacFetch(`/users?${params}`);
  },

  /**
   * Get user by ID
   */
  async get(id: string): Promise<RbacUser> {
    const result = await rbacFetch<{ user: RbacUser }>(`/users/${id}`);
    return result.user;
  },

  /**
   * Create user
   */
  async create(input: CreateUserInput): Promise<{ user: RbacUser; generatedPassword?: string }> {
    return rbacFetch('/users', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  /**
   * Update user
   */
  async update(id: string, input: UpdateUserInput): Promise<RbacUser> {
    const result = await rbacFetch<{ user: RbacUser }>(`/users/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
    return result.user;
  },

  /**
   * Delete user
   */
  async delete(id: string): Promise<void> {
    await rbacFetch(`/users/${id}`, { method: 'DELETE' });
  },

  /**
   * Reset user password
   */
  async resetPassword(id: string, options?: {
    newPassword?: string;
    generatePassword?: boolean;
  }): Promise<{ message: string; generatedPassword?: string }> {
    return rbacFetch(`/users/${id}/reset-password`, {
      method: 'POST',
      body: JSON.stringify(options || { generatePassword: true }),
    });
  },

  /**
   * Assign roles to user
   */
  async assignRoles(id: string, roleIds: string[]): Promise<RbacUser> {
    const result = await rbacFetch<{ user: RbacUser }>(`/users/${id}/assign-roles`, {
      method: 'POST',
      body: JSON.stringify({ roleIds }),
    });
    return result.user;
  },

  /**
   * List a user's linked SSO identities
   */
  async getIdentities(id: string): Promise<SsoIdentityInfo[]> {
    const result = await rbacFetch<{ identities: SsoIdentityInfo[] }>(`/users/${id}/identities`);
    return result.identities;
  },

  /**
   * Unlink an SSO identity from a user
   */
  async unlinkIdentity(id: string, identityId: string): Promise<void> {
    await rbacFetch(`/users/${id}/identities/${identityId}`, { method: 'DELETE' });
  },
};

// ============================================
// Roles API
// ============================================

export const rbacRolesApi = {
  /**
   * List all roles
   */
  async list(): Promise<RbacRole[]> {
    const result = await rbacFetch<{ roles: RbacRole[] }>('/roles');
    return result.roles;
  },

  /**
   * Get role by ID
   */
  async get(id: string): Promise<RbacRole> {
    const result = await rbacFetch<{ role: RbacRole }>(`/roles/${id}`);
    return result.role;
  },

  /**
   * Create role
   */
  async create(input: CreateRoleInput): Promise<RbacRole> {
    const result = await rbacFetch<{ role: RbacRole }>('/roles', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return result.role;
  },

  /**
   * Update role
   */
  async update(id: string, input: UpdateRoleInput): Promise<RbacRole> {
    const result = await rbacFetch<{ role: RbacRole }>(`/roles/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
    return result.role;
  },

  /**
   * Delete role
   */
  async delete(id: string): Promise<void> {
    await rbacFetch(`/roles/${id}`, { method: 'DELETE' });
  },

  /**
   * List all permissions
   */
  async listPermissions(): Promise<RbacPermission[]> {
    const result = await rbacFetch<{ permissions: RbacPermission[] }>('/roles/permissions/list');
    return result.permissions;
  },

  /**
   * Get permissions grouped by category
   */
  async getPermissionsByCategory(): Promise<Record<string, RbacPermission[]>> {
    const result = await rbacFetch<{ permissionsByCategory: Record<string, RbacPermission[]> }>('/roles/permissions/by-category');
    return result.permissionsByCategory;
  },
};

// ============================================
// Audit API
// ============================================

export const rbacAuditApi = {
  /**
   * List audit logs
   */
  async list(options?: {
    page?: number;
    limit?: number;
    userId?: string;
    username?: string;
    email?: string;
    action?: string;
    status?: 'success' | 'failed' | 'failure';
    startDate?: string;
    endDate?: string;
  }): Promise<{ logs: RbacAuditLog[]; total: number }> {
    const params = new URLSearchParams();
    if (options?.page) params.set('page', String(options.page));
    if (options?.limit) params.set('limit', String(options.limit));
    if (options?.userId) params.set('userId', options.userId);
    if (options?.username) params.set('username', options.username);
    if (options?.email) params.set('email', options.email);
    if (options?.action) params.set('action', options.action);
    if (options?.status) params.set('status', options.status);
    if (options?.startDate) params.set('startDate', options.startDate);
    if (options?.endDate) params.set('endDate', options.endDate);

    return rbacFetch(`/audit?${params}`);
  },

  /**
   * Get available audit actions
   */
  async getActions(): Promise<{ actions: string[]; groupedActions: Record<string, string[]> }> {
    return rbacFetch('/audit/actions');
  },

  /**
   * Get audit metadata for filters
   */
  async getMetadata(): Promise<{
    usernames: string[];
    emails: string[];
    statuses: string[];
  }> {
    return rbacFetch('/audit/metadata');
  },

  /**
   * Get audit statistics
   */
  async getStats(): Promise<{
    stats: {
      totalEvents: number;
      last24Hours: number;
      byAction: Record<string, number>;
      byStatus: Record<string, number>;
      byHour: Record<string, number>;
    };
  }> {
    return rbacFetch('/audit/stats');
  },

  /**
   * Export audit logs as CSV
   */
  async exportLogs(options?: {
    userId?: string;
    username?: string;
    email?: string;
    action?: string;
    status?: 'success' | 'failed' | 'failure';
    startDate?: string;
    endDate?: string;
  }): Promise<Blob> {
    const params = new URLSearchParams();
    if (options?.userId) params.set('userId', options.userId);
    if (options?.username) params.set('username', options.username);
    if (options?.email) params.set('email', options.email);
    if (options?.action) params.set('action', options.action);
    if (options?.status) params.set('status', options.status);
    if (options?.startDate) params.set('startDate', options.startDate);
    if (options?.endDate) params.set('endDate', options.endDate);

    return rbacFetch<Blob>(`/audit/export?${params}`, {
      responseType: 'blob'
    });
  },

  /**
   * Delete audit logs with filters
   */
  async delete(options?: {
    userId?: string;
    username?: string;
    email?: string;
    action?: string;
    status?: 'success' | 'failed' | 'failure';
    startDate?: string;
    endDate?: string;
  }): Promise<{ deletedCount: number }> {
    const params = new URLSearchParams();
    if (options?.userId) params.set('userId', options.userId);
    if (options?.username) params.set('username', options.username);
    if (options?.email) params.set('email', options.email);
    if (options?.action) params.set('action', options.action);
    if (options?.status) params.set('status', options.status);
    if (options?.startDate) params.set('startDate', options.startDate);
    if (options?.endDate) params.set('endDate', options.endDate);

    return rbacFetch(`/audit?${params}`, {
      method: 'DELETE'
    });
  },

  /**
   * Get export URL (legacy - favor exportLogs for safer access)
   */
  getExportUrl(options?: {
    userId?: string;
    action?: string;
    startDate?: string;
    endDate?: string;
  }): string {
    const params = new URLSearchParams();
    if (options?.userId) params.set('userId', options.userId);
    if (options?.action) params.set('action', options.action);
    if (options?.startDate) params.set('startDate', options.startDate);
    if (options?.endDate) params.set('endDate', options.endDate);

    const accessToken = getRbacAccessToken();
    return apiUrl(`/rbac/audit/export?${params}&token=${accessToken}`);
  }
};

// ============================================
// Connections API
// ============================================

export interface ClickHouseConnection {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  database: string | null;
  isDefault: boolean;
  isActive: boolean;
  sslEnabled: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  metadata: Record<string, unknown> | null;
  /** How statements reach ClickHouse (ADR 0033): `shared`, `shared_ceiling`, `personal`, or a kind this build does not know. */
  identityMode: string;
  /** The ClickHouse role CHouse's own background work names; null on a shared login. */
  systemRole: string | null;
  /** The role a personal login runs linked users' statements through; null for anyone but a super admin. */
  impersonationRole: string | null;
  /** Shown to people when ClickHouse refuses them on this connection. */
  accessContact: string | null;
  identityHealth: 'ok' | 'failing' | null;
  identityHealthReason: string | null;
  /** Unix milliseconds. */
  identityCheckedAt: number | null;
  identityServerVersion: string | null;
  /** Who can query it, worked out on each list (ADR 0034); only `GET /connections` carries it. */
  readiness?: ConnectionReadiness | null;
}

/**
 * Who can query a connection, from its role map, links and data access
 * policies. Mirrors `ConnectionReadiness` in packages/server/src/rbac/services/connectionIdentity.ts.
 *
 * - `refusing`: the login fails its checks or has none yet, so nobody can.
 * - `none`: nobody yet (no mapping, no active link, no policy).
 * - `partial`: some people can, some cannot.
 * - `ready`: everyone it is meant for can.
 */
export interface ConnectionReadiness {
  state: 'ready' | 'partial' | 'none' | 'refusing';
  /** Data access policies with an allow rule on this connection. */
  policies: number;
  /** Role ceiling: CHouse roles that have at least one account, how many are mapped, and the people of the others. */
  roles?: { total: number; mapped: number; peopleRefused: number };
  /** Personal: links by state. */
  links?: { active: number; pending: number; other: number };
}

export interface CreateConnectionInput {
  name: string;
  host: string;
  port?: number;
  username: string;
  password?: string;
  database?: string;
  sslEnabled?: boolean;
  metadata?: Record<string, unknown>;
}

export interface UpdateConnectionInput {
  name?: string;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  database?: string | null;
  sslEnabled?: boolean;
  isActive?: boolean;
  isDefault?: boolean;
  metadata?: Record<string, unknown>;
}

export interface TestConnectionInput {
  host: string;
  port?: number;
  username: string;
  password?: string;
  database?: string;
  sslEnabled?: boolean;
  /** When editing: test with the saved password if `password` is empty. */
  connectionId?: string;
}

export type PrivilegeFeatureId = 'core' | 'monitoring' | 'observability' | 'query_control' | 'clickhouse_roles' | 'clickhouse_users' | 'data_editing' | 'access_admin';

export interface PrivilegeFeatureReport {
  id: PrivilegeFeatureId;
  name: string;
  description: string;
  /** Required features block a save when missing; optional ones only warn (ADR 0031). */
  required: boolean;
  status: 'granted' | 'missing';
  missing: string[];
  unavailable: string[];
  errors: string[];
  grants: string[];
  /** For an optional feature: what a person cannot do in CHouse UI while it is missing. */
  withoutIt?: string[];
  /**
   * On a kind other than `shared`: whose privileges decide this feature. The
   * system role's are checked; a person's mapped role, a person's own
   * ClickHouse user (a personal connection) and a feature the kind does not
   * offer are not.
   */
  source?: 'system_role' | 'mapped_role' | 'person' | 'unavailable';
}

/** What a connection's ClickHouse user is missing for each CHouse UI feature. */
export interface ConnectionPrivilegeReport {
  /** Every required feature is granted: the connection can be saved. */
  ok: boolean;
  /** Every feature, optional ones included, is granted. */
  complete: boolean;
  username: string;
  database: string;
  /** Privileges missing across required features. */
  missingCount: number;
  /** Privileges missing across optional features. */
  optionalMissingCount: number;
  features: PrivilegeFeatureReport[];
  /** GRANT statements for the required features. */
  grantScript: string;
  /** GRANT statements for the optional features. */
  optionalGrantScript: string;
  /** Information only: access to the server's other databases (data editing is only checked on the default one). */
  otherDatabases?: OtherDatabasesReport;
  /** The connection kind the report was made for; absent on a shared login. */
  kind?: string;
  /** The `readonly` setting of the login's profile (0, 1 or 2); null or absent when it wasn't read. */
  profileReadOnly?: number | null;
  /** What a read-only profile means for this connection; absent when the profile is not read-only. */
  profileNote?: string;
  /** On a shared login: a script creating a role with only what saving requires. */
  readOnlyRoleScript?: string;
}

export interface DatabaseAccess {
  name: string;
  /** `all`: the whole database; `some`: only some tables. */
  query: 'all' | 'some';
  edit: boolean;
}

export interface OtherDatabasesReport {
  /** null when the database list couldn't be read. */
  total: number | null;
  /** The first 50 by name. */
  databases: DatabaseAccess[];
  /** GRANTs giving the listed databases full query and edit access. */
  grantScript: string;
}

/** A created or updated connection, with the privilege check that ran for the save, if one did. */
export interface SavedConnection extends ClickHouseConnection {
  privileges?: ConnectionPrivilegeReport;
}

export interface TestConnectionResult {
  success: boolean;
  version?: string;
  databases?: string[];
  error?: string;
  latencyMs?: number;
  privileges?: ConnectionPrivilegeReport;
}

function isPrivilegeReport(value: unknown): value is ConnectionPrivilegeReport {
  if (typeof value !== 'object' || value === null) return false;
  return (
    'ok' in value && typeof value.ok === 'boolean' &&
    'features' in value && Array.isArray(value.features) &&
    'grantScript' in value && typeof value.grantScript === 'string'
  );
}

/** The privilege report a refused connection save carries (`PRIVILEGES_MISSING`), if this error is one. */
export function privilegeReportFromError(error: unknown): ConnectionPrivilegeReport | null {
  if (!(error instanceof ApiError) || error.code !== 'PRIVILEGES_MISSING') return null;
  const details = error.details;
  if (typeof details !== 'object' || details === null || !('privileges' in details)) return null;
  return isPrivilegeReport(details.privileges) ? details.privileges : null;
}

export interface ConnectResult {
  sessionId: string;
  connectionId: string;
  connectionName: string;
  host: string;
  port: number;
  username: string;
  database: string | null;
  version: string;
}

export const rbacConnectionsApi = {
  /**
   * List all connections
   */
  async list(options?: {
    search?: string;
    activeOnly?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<{ connections: ClickHouseConnection[]; total: number }> {
    const params = new URLSearchParams();
    if (options?.search) params.set('search', options.search);
    if (options?.activeOnly) params.set('activeOnly', 'true');
    if (options?.limit) params.set('limit', String(options.limit));
    if (options?.offset) params.set('offset', String(options.offset));

    const query = params.toString();
    return rbacFetch(`/connections${query ? `?${query}` : ''}`);
  },

  /**
   * Get current user's accessible connections
   */
  async getMyConnections(): Promise<ClickHouseConnection[]> {
    return rbacFetch('/connections/my');
  },

  /**
   * Get the default connection
   */
  async getDefault(): Promise<ClickHouseConnection | null> {
    try {
      return await rbacFetch('/connections/default');
    } catch (error) {
      if (error instanceof ApiError && error.statusCode === 404) {
        return null;
      }
      throw error;
    }
  },

  /**
   * Get connection by ID
   */
  async getById(id: string): Promise<ClickHouseConnection> {
    return rbacFetch(`/connections/${id}`);
  },

  /**
   * Create a new connection
   */
  async create(input: CreateConnectionInput): Promise<SavedConnection> {
    return rbacFetch('/connections', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  /**
   * Update a connection
   */
  async update(id: string, input: UpdateConnectionInput): Promise<SavedConnection> {
    return rbacFetch(`/connections/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  /**
   * Delete a connection
   */
  async delete(id: string): Promise<void> {
    await rbacFetch(`/connections/${id}`, {
      method: 'DELETE',
    });
  },

  /**
   * Test a connection (without saving)
   */
  async test(input: TestConnectionInput): Promise<TestConnectionResult> {
    return rbacFetch('/connections/test', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  /**
   * Test a saved connection
   */
  async testSaved(id: string): Promise<TestConnectionResult> {
    return rbacFetch(`/connections/${id}/test`, {
      method: 'POST',
    });
  },

  /**
   * Connect to a saved connection (creates ClickHouse session)
   */
  async connect(id: string): Promise<ConnectResult> {
    return rbacFetch(`/connections/${id}/connect`, {
      method: 'POST',
    });
  },

  /**
   * Disconnect from ClickHouse (destroy session)
   */
  async disconnect(sessionId?: string): Promise<void> {
    const headers: Record<string, string> = {};
    if (sessionId) {
      headers['X-Session-ID'] = sessionId;
    }
    await rbacFetch('/connections/disconnect', {
      method: 'POST',
      headers,
    });
  },
};

// ============================================
// ClickHouse Users Types
// ============================================

/** Default-role selection: an explicit list of role names, or all granted roles. */
export type DefaultRoles = string[] | 'ALL';

/** A structured native ClickHouse grant (mirrors CHGrant on the server). */
export interface CHGrant {
  privileges: string[];
  database: string | null;
  table: string | null;
  columns?: string[];
  grantOption: boolean;
}

export interface CHPrivilegeCatalogEntry {
  name: string;
  group: string;
  supportsColumns: boolean;
  description?: string;
  /** Immediate parent in the ClickHouse privilege hierarchy; null = top-level under ALL. */
  parent?: string | null;
}

export interface ClickHouseUser {
  name: string;
  host_ip?: string;
  host_names?: string;
  default_roles_all?: number;
  default_roles_list?: string;
  auth_type?: string;
  /** Granted role names (populated on list + single fetch). */
  roles?: string[];
  /** Access storage (e.g. 'local directory', 'users.xml'). */
  storage?: string;
  /** True when config-managed (e.g. users.xml) — cannot be modified via SQL. */
  readonly?: boolean;
  /** Number of direct (non-role) grants — legacy users that can be synced to a role. */
  directGrantCount?: number;
}

export interface ClickHouseUserDetail extends ClickHouseUser {
  roles: string[];
  defaultRoles: DefaultRoles;
  directGrants: CHGrant[];
}

export interface CreateClickHouseUserInput {
  username: string;
  authType?: string; // default sha256_password; 'no_password' allowed
  password?: string; // required unless authType === 'no_password'
  hostIp?: string;
  hostNames?: string;
  cluster?: string;
  roles?: string[];
  defaultRoles?: DefaultRoles;
  directGrants?: CHGrant[];
}

export interface UpdateClickHouseUserInput {
  password?: string;
  hostIp?: string;
  hostNames?: string;
  cluster?: string;
  roles?: string[];
  defaultRoles?: DefaultRoles;
  directGrants?: CHGrant[];
}

export interface ClickHouseUserDDL {
  createUser: string;
  grantStatements: string[];
  fullDDL: string;
}

export interface ClickHouseRole {
  name: string;
  id?: string;
  storage?: string;
  grantCount?: number;
  /** Number of grantees (users + roles) this role is assigned to. */
  assignedCount?: number;
  /** True when config-managed — cannot be modified via SQL. */
  readonly?: boolean;
  /** True when the role is currently disabled (grants stashed, reversible). */
  disabled?: boolean;
}

export interface ClickHouseRoleDetail {
  name: string;
  grants: CHGrant[];
}

export interface CreateClickHouseRoleInput {
  name: string;
  cluster?: string;
  grants: CHGrant[];
}

export interface UpdateClickHouseRoleInput {
  cluster?: string;
  grants: CHGrant[];
}

export interface ClickHouseRoleDDL {
  statements: string[];
  fullDDL: string;
}

export const rbacClickHouseUsersApi = {
  async list(): Promise<ClickHouseUser[]> {
    return rbacFetch('/clickhouse-users');
  },

  async getClusters(): Promise<string[]> {
    return rbacFetch('/clickhouse-users/clusters');
  },

  async get(username: string): Promise<ClickHouseUserDetail> {
    return rbacFetch(`/clickhouse-users/${encodeURIComponent(username)}`);
  },

  async generateDDL(input: CreateClickHouseUserInput): Promise<ClickHouseUserDDL> {
    return rbacFetch('/clickhouse-users/generate-ddl', { method: 'POST', body: JSON.stringify(input) });
  },

  async create(input: CreateClickHouseUserInput): Promise<{ username: string }> {
    return rbacFetch('/clickhouse-users', { method: 'POST', body: JSON.stringify(input) });
  },

  async generateUpdateDDL(username: string, input: UpdateClickHouseUserInput): Promise<ClickHouseUserDDL> {
    return rbacFetch(`/clickhouse-users/${encodeURIComponent(username)}/generate-ddl`, { method: 'POST', body: JSON.stringify(input) });
  },

  async update(username: string, input: UpdateClickHouseUserInput): Promise<{ username: string }> {
    return rbacFetch(`/clickhouse-users/${encodeURIComponent(username)}`, { method: 'PATCH', body: JSON.stringify(input) });
  },

  async delete(username: string, cluster?: string): Promise<void> {
    const qs = cluster ? `?cluster=${encodeURIComponent(cluster)}` : '';
    await rbacFetch(`/clickhouse-users/${encodeURIComponent(username)}${qs}`, { method: 'DELETE' });
  },

  /** Turn a user's direct grants into a reusable native role. */
  async extractRole(username: string, roleName: string, cluster?: string): Promise<{ roleName: string }> {
    return rbacFetch(`/clickhouse-users/${encodeURIComponent(username)}/extract-role`, {
      method: 'POST',
      body: JSON.stringify({ roleName, cluster }),
    });
  },
};

export const rbacClickHouseRolesApi = {
  async list(): Promise<ClickHouseRole[]> {
    return rbacFetch('/clickhouse-roles');
  },

  async getPrivileges(): Promise<CHPrivilegeCatalogEntry[]> {
    return rbacFetch('/clickhouse-roles/privileges');
  },

  async get(name: string): Promise<ClickHouseRoleDetail> {
    return rbacFetch(`/clickhouse-roles/${encodeURIComponent(name)}`);
  },

  async generateDDL(input: CreateClickHouseRoleInput): Promise<ClickHouseRoleDDL> {
    return rbacFetch('/clickhouse-roles/generate-ddl', { method: 'POST', body: JSON.stringify(input) });
  },

  async create(input: CreateClickHouseRoleInput): Promise<{ name: string }> {
    return rbacFetch('/clickhouse-roles', { method: 'POST', body: JSON.stringify(input) });
  },

  async generateUpdateDDL(name: string, input: UpdateClickHouseRoleInput): Promise<ClickHouseRoleDDL> {
    return rbacFetch(`/clickhouse-roles/${encodeURIComponent(name)}/generate-ddl`, { method: 'POST', body: JSON.stringify(input) });
  },

  async update(name: string, input: UpdateClickHouseRoleInput): Promise<{ name: string }> {
    return rbacFetch(`/clickhouse-roles/${encodeURIComponent(name)}`, { method: 'PATCH', body: JSON.stringify(input) });
  },

  async delete(name: string, cluster?: string): Promise<void> {
    const qs = cluster ? `?cluster=${encodeURIComponent(cluster)}` : '';
    await rbacFetch(`/clickhouse-roles/${encodeURIComponent(name)}${qs}`, { method: 'DELETE' });
  },

  /** Disable a role (reversible): stashes its grants and revokes them. */
  async disable(name: string): Promise<void> {
    await rbacFetch(`/clickhouse-roles/${encodeURIComponent(name)}/disable`, { method: 'POST' });
  },

  /** Re-enable a previously disabled role, restoring its grants. */
  async enable(name: string): Promise<void> {
    await rbacFetch(`/clickhouse-roles/${encodeURIComponent(name)}/enable`, { method: 'POST' });
  },
};

// ============================================
// Data Access Types
// ============================================

export type AccessType = 'read' | 'write' | 'admin';

/**
 * A resolved effective rule (as returned by the profile endpoint). Access type and
 * per-rule connection no longer exist — connection scope lives on the owning policy.
 */
export interface DataAccessRule {
  databasePattern: string;
  tablePattern: string;
  isAllowed: boolean;
  priority: number;
  policyId: string;
  policyName: string;
}

export interface AccessCheckResult {
  allowed: boolean;
  rule?: DataAccessRule;
  reason?: string;
}

// ============================================
// Data Access Policy Types
// ============================================

export interface DataAccessPolicyRule {
  id?: string;
  // null = applies to all connections
  connectionId?: string | null;
  databasePattern: string;
  tablePattern: string;
  isAllowed: boolean;
  priority: number;
  description?: string | null;
}

export interface DataAccessPolicy {
  id: string;
  name: string;
  description: string | null;
  isSystem: boolean;
  rules: DataAccessPolicyRule[];
  roleIds: string[];
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
}

export interface CreateDataAccessPolicyInput {
  name: string;
  description?: string | null;
  rules: Omit<DataAccessPolicyRule, 'id'>[];
}

export interface UpdateDataAccessPolicyInput {
  name?: string;
  description?: string | null;
  rules?: Omit<DataAccessPolicyRule, 'id'>[];
}

// ============================================
// Data Access API
// ============================================

// ============================================
// User Preferences API
// ============================================

export interface UserFavorite {
  id: string;
  database: string;
  table?: string;
  connectionId?: string | null;
  connectionName?: string | null;
  createdAt: string;
}

export interface UserRecentItem {
  id: string;
  database: string;
  table?: string;
  connectionId?: string | null;
  connectionName?: string | null;
  accessedAt: string;
}

export interface UserPreferences {
  explorerSortBy?: 'name' | 'date' | 'size';
  explorerViewMode?: 'tree' | 'list' | 'compact';
  explorerShowFavoritesOnly?: boolean;
  workspacePreferences?: Record<string, unknown>;
}

export interface OnboardingProgress {
  formatRevision: 1;
  welcomeSeen: boolean;
  completedChapterIds: string[];
  dismissedChapterIds: string[];
  lastChapterId?: string;
  lastStepId?: string;
  lastStepIndex: number;
  completedAt?: string;
}

export interface OnboardingProgressPatch {
  welcomeSeen?: boolean;
  completedChapterIds?: string[];
  dismissedChapterIds?: string[];
  lastChapterId?: string | null;
  lastStepId?: string | null;
  lastStepIndex?: number;
  completedAt?: string | null;
  bootstrapComplete?: boolean;
}

export interface OnboardingResponse {
  progress: OnboardingProgress;
  bootstrapOnboardingPending: boolean;
  requiresPasswordChange: boolean;
}

const ONBOARDING_REQUEST_TIMEOUT_MS = 10_000;

async function fetchOnboarding<T>(
  request: (signal?: AbortSignal) => Promise<T>,
  externalSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const abortFromCaller = (): void => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) abortFromCaller();
  else externalSignal?.addEventListener('abort', abortFromCaller, { once: true });
  const timeout = globalThis.setTimeout(() => controller.abort(), ONBOARDING_REQUEST_TIMEOUT_MS);

  try {
    // Some test/embedded realms expose a DOM AbortSignal that their fetch
    // implementation cannot consume. Production browsers take the true abort
    // path; the bounded race remains a safe fallback for mixed realms.
    let signalIsCompatible = true;
    try {
      new Request('http://localhost', { signal: controller.signal });
    } catch {
      signalIsCompatible = false;
    }
    if (controller.signal.aborted) {
      throw controller.signal.reason ?? new DOMException('Request aborted', 'AbortError');
    }
    const aborted = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => {
        reject(controller.signal.reason ?? new DOMException('Request aborted', 'AbortError'));
      }, { once: true });
    });
    return await Promise.race([
      request(signalIsCompatible ? controller.signal : undefined),
      aborted,
    ]);
  } finally {
    globalThis.clearTimeout(timeout);
    externalSignal?.removeEventListener('abort', abortFromCaller);
  }
}

export const rbacUserPreferencesApi = {
  /**
   * Get all favorites for the authenticated user
   */
  async getFavorites(): Promise<UserFavorite[]> {
    const accessToken = getRbacAccessToken();
    if (!accessToken) throw new ApiError('Not authenticated', 401);

    const response = await fetch(apiUrl('/rbac/user-preferences/favorites'), {
      credentials: 'include',
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        'Authorization': `Bearer ${accessToken}`,
      },
    });

    const data = await response.json();
    if (!response.ok) {
      throw new ApiError(data.error?.message || 'Failed to fetch favorites', response.status);
    }
    return data.favorites || [];
  },

  /**
   * Add a favorite for the authenticated user
   */
  async addFavorite(database: string, table?: string, connectionId?: string | null, connectionName?: string | null): Promise<UserFavorite> {
    let accessToken = getRbacAccessToken();
    if (!accessToken) {
      log.error('[UserPreferences] No access token found');
      throw new ApiError('Not authenticated', 401);
    }

    const body = { database, table, connectionId, connectionName };

    let response = await fetch(apiUrl('/rbac/user-preferences/favorites'), {
      credentials: 'include',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify(body),
    });

    // If 401, try to refresh token and retry
    if (response.status === 401) {
      const refreshed = await refreshTokens();
      if (refreshed) {
        accessToken = getRbacAccessToken();
        if (accessToken) {
          response = await fetch(apiUrl('/rbac/user-preferences/favorites'), {
            credentials: 'include',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
              'Authorization': `Bearer ${accessToken}`,
            },
            body: JSON.stringify(body),
          });
        }
      }
    }

    let data;
    try {
      data = await response.json();
    } catch (e) {
      log.error('[UserPreferences] Failed to parse response', e);
      throw new ApiError('Invalid response from server', response.status);
    }

    if (!response.ok) {
      log.error('[UserPreferences] Failed to add favorite', { status: response.status, statusText: response.statusText, errorMessage: data?.error?.message });
      throw new ApiError(data.error?.message || `Failed to add favorite (${response.status})`, response.status);
    }
    return data.favorite;
  },

  /**
   * Remove a favorite for the authenticated user
   */
  async removeFavorite(favoriteId: string): Promise<void> {
    const accessToken = getRbacAccessToken();
    if (!accessToken) throw new ApiError('Not authenticated', 401);

    const response = await fetch(apiUrl(`/rbac/user-preferences/favorites/${favoriteId}`), {
      credentials: 'include',
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        'Authorization': `Bearer ${accessToken}`,
      },
    });

    if (!response.ok) {
      const data = await response.json();
      throw new ApiError(data.error?.message || 'Failed to remove favorite', response.status);
    }
  },

  /**
   * Clear all favorites for the authenticated user
   */
  async clearFavorites(): Promise<void> {
    const accessToken = getRbacAccessToken();
    if (!accessToken) throw new ApiError('Not authenticated', 401);

    const response = await fetch(apiUrl('/rbac/user-preferences/favorites'), {
      credentials: 'include',
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        'Authorization': `Bearer ${accessToken}`,
      },
    });

    if (!response.ok) {
      const data = await response.json();
      throw new ApiError(data.error?.message || 'Failed to clear favorites', response.status);
    }
  },

  /**
   * Check if a database/table is favorited
   */
  async isFavorite(database: string, table?: string): Promise<boolean> {
    const accessToken = getRbacAccessToken();
    if (!accessToken) throw new ApiError('Not authenticated', 401);

    const params = new URLSearchParams({ database });
    if (table) params.append('table', table);

    const response = await fetch(apiUrl(`/rbac/user-preferences/favorites/check?${params.toString()}`), {
      credentials: 'include',
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        'Authorization': `Bearer ${accessToken}`,
      },
    });

    const data = await response.json();
    if (!response.ok) {
      throw new ApiError(data.error?.message || 'Failed to check favorite', response.status);
    }
    return data.isFavorite || false;
  },

  /**
   * Get recent items for the authenticated user
   */
  async getRecentItems(limit: number = 10): Promise<UserRecentItem[]> {
    const accessToken = getRbacAccessToken();
    if (!accessToken) throw new ApiError('Not authenticated', 401);

    const response = await fetch(apiUrl(`/rbac/user-preferences/recent?limit=${limit}`), {
      credentials: 'include',
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        'Authorization': `Bearer ${accessToken}`,
      },
    });

    const data = await response.json();
    if (!response.ok) {
      throw new ApiError(data.error?.message || 'Failed to fetch recent items', response.status);
    }
    return data.recentItems || [];
  },

  /**
   * Add a recent item for the authenticated user
   */
  async addRecentItem(database: string, table?: string, connectionId?: string | null, connectionName?: string | null): Promise<UserRecentItem> {
    const accessToken = getRbacAccessToken();
    if (!accessToken) throw new ApiError('Not authenticated', 401);

    const response = await fetch(apiUrl('/rbac/user-preferences/recent'), {
      credentials: 'include',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ database, table, connectionId, connectionName }),
    });

    const data = await response.json();
    if (!response.ok) {
      throw new ApiError(data.error?.message || 'Failed to add recent item', response.status);
    }
    return data.recentItem;
  },

  /**
   * Clear all recent items for the authenticated user
   */
  async clearRecentItems(): Promise<void> {
    const accessToken = getRbacAccessToken();
    if (!accessToken) throw new ApiError('Not authenticated', 401);

    const response = await fetch(apiUrl('/rbac/user-preferences/recent'), {
      credentials: 'include',
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        'Authorization': `Bearer ${accessToken}`,
      },
    });

    if (!response.ok) {
      const data = await response.json();
      throw new ApiError(data.error?.message || 'Failed to clear recent items', response.status);
    }
  },

  /**
   * Get user preferences
   */
  async getPreferences(): Promise<UserPreferences> {
    const accessToken = getRbacAccessToken();
    if (!accessToken) throw new ApiError('Not authenticated', 401);

    const response = await fetch(apiUrl('/rbac/user-preferences/preferences'), {
      credentials: 'include',
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        'Authorization': `Bearer ${accessToken}`,
      },
    });

    const data = await response.json();
    if (!response.ok) {
      throw new ApiError(data.error?.message || 'Failed to fetch preferences', response.status);
    }
    return data.preferences || {};
  },

  /**
   * Update user preferences
   */
  async updatePreferences(preferences: Partial<UserPreferences>): Promise<UserPreferences> {
    const accessToken = getRbacAccessToken();
    if (!accessToken) throw new ApiError('Not authenticated', 401);

    const response = await fetch(apiUrl('/rbac/user-preferences/preferences'), {
      credentials: 'include',
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify(preferences),
    });

    const data = await response.json();
    if (!response.ok) {
      throw new ApiError(data.error?.message || 'Failed to update preferences', response.status);
    }
    return data.preferences || {};
  },

  /** Get role-independent progress and fresh-install requirements for this user. */
  async getOnboarding(signal?: AbortSignal): Promise<OnboardingResponse> {
    return fetchOnboarding(
      (requestSignal) => rbacFetch<OnboardingResponse>(
        '/user-preferences/preferences/onboarding',
        { method: 'GET', signal: requestSignal, unwrapData: false },
      ),
      signal,
    );
  },

  /** Merge onboarding progress without replacing other workspace preferences. */
  async updateOnboarding(patch: OnboardingProgressPatch, signal?: AbortSignal): Promise<OnboardingResponse> {
    return fetchOnboarding(
      (requestSignal) => rbacFetch<OnboardingResponse>(
        '/user-preferences/preferences/onboarding',
        { method: 'PATCH', body: patch, signal: requestSignal, unwrapData: false },
      ),
      signal,
    );
  },
};

export const rbacDataAccessApi = {
  /**
   * Check if current user has access to a database/table
   */
  async checkAccess(
    database: string,
    table?: string,
    accessType: AccessType = 'read',
    connectionId?: string
  ): Promise<AccessCheckResult> {
    return rbacFetch('/data-access/check', {
      method: 'POST',
      body: JSON.stringify({ database, table, accessType, connectionId }),
    });
  },

  /**
   * Filter databases for current user
   */
  async filterDatabases(
    databases: string[],
    connectionId?: string
  ): Promise<string[]> {
    return rbacFetch('/data-access/filter/databases', {
      method: 'POST',
      body: JSON.stringify({ databases, connectionId }),
    });
  },

  /**
   * Filter tables for current user
   */
  async filterTables(
    database: string,
    tables: string[],
    connectionId?: string
  ): Promise<string[]> {
    return rbacFetch('/data-access/filter/tables', {
      method: 'POST',
      body: JSON.stringify({ database, tables, connectionId }),
    });
  },
};

// ============================================
// Data Access Policies API
// ============================================

export const rbacDataAccessPoliciesApi = {
  /** List all data access policies */
  async list(): Promise<DataAccessPolicy[]> {
    return rbacFetch('/data-access-policies');
  },

  /** Get a policy by id */
  async get(id: string): Promise<DataAccessPolicy> {
    return rbacFetch(`/data-access-policies/${id}`);
  },

  /** Create a policy */
  async create(input: CreateDataAccessPolicyInput): Promise<DataAccessPolicy> {
    return rbacFetch('/data-access-policies', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  /** Update a policy */
  async update(id: string, input: UpdateDataAccessPolicyInput): Promise<DataAccessPolicy> {
    return rbacFetch(`/data-access-policies/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  /** Delete a policy */
  async delete(id: string): Promise<void> {
    await rbacFetch(`/data-access-policies/${id}`, { method: 'DELETE' });
  },

  /** Policies attached to a role */
  async getForRole(roleId: string): Promise<DataAccessPolicy[]> {
    return rbacFetch(`/data-access-policies/role/${roleId}`);
  },

  /** Replace the set of policies attached to a role */
  async setForRole(roleId: string, policyIds: string[]): Promise<DataAccessPolicy[]> {
    return rbacFetch(`/data-access-policies/role/${roleId}`, {
      method: 'POST',
      body: JSON.stringify({ policyIds }),
    });
  },

  /** Role ids that use a policy */
  async getRolesForPolicy(id: string): Promise<string[]> {
    return rbacFetch(`/data-access-policies/${id}/roles`);
  },

  /** Browse databases on a connection (for building policies) */
  async listDatabases(connectionId: string): Promise<string[]> {
    return rbacFetch(`/data-access-policies/schema/${connectionId}/databases`);
  },

  /** Browse tables in a database on a connection (lazy, per-database) */
  async listTables(connectionId: string, database: string): Promise<string[]> {
    return rbacFetch(`/data-access-policies/schema/${connectionId}/tables?database=${encodeURIComponent(database)}`);
  },
};

// ============================================
// Health Check
// ============================================

export async function checkRbacHealth(): Promise<{
  status: 'healthy' | 'unhealthy';
  database: string;
}> {
  const response = await fetch(apiUrl('/rbac/health'), {
    credentials: 'include',
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
  });
  const data = await response.json();
  return data.data;
}

// ============================================
// SSO Admin API
// ============================================

export interface SsoAdminSettings {
  enabled: boolean;
  baseUrl: string | null;
  defaultRole: string;
  autoLinkByEmail: boolean;
  // 'config' → env/YAML-defined, read-only; 'database' → editable DB row;
  // 'default' → nothing configured yet (editable, creates the first row).
  source: 'config' | 'database' | 'default';
}

export interface SsoAdminProvider {
  id: string;
  type: 'oidc' | 'oauth2' | 'saml';
  displayName: string;
  source: 'config' | 'database';
  enabled: boolean;
  hasSecret: boolean;
  issuer?: string | null;
  authorizationEndpoint?: string | null;
  tokenEndpoint?: string | null;
  userinfoEndpoint?: string | null;
  clientId?: string;
  scopes?: string;
  claimMapping?: string | null;
  roleMappingClaim?: string | null;
  roleMapping?: string | null;
  authParams?: string | null;
  samlIdpEntityId?: string | null;
  samlIdpSsoUrl?: string | null;
  samlIdpCertificate?: string | null;
  samlSpEntityId?: string | null;
  samlNameIdFormat?: string | null;
  samlAllowIdpInitiated?: boolean | null;
  samlTrustEmailVerified?: boolean | null;
  linkedUserCount?: number;
}

export interface SsoTestResult {
  ok: boolean;
  err?: string;
  code?: string;
  oauthError?: string;
  oauthErrorDescription?: string;
  cause?: string;
}

export const rbacSsoAdminApi = {
  async getSettings(): Promise<SsoAdminSettings> {
    return rbacFetch<SsoAdminSettings>('/sso-admin/settings');
  },

  async updateSettings(input: Omit<SsoAdminSettings, 'source'>): Promise<void> {
    await rbacFetch('/sso-admin/settings', { method: 'PUT', body: JSON.stringify(input) });
  },

  async getProviders(): Promise<SsoAdminProvider[]> {
    const r = await rbacFetch<{ providers: SsoAdminProvider[] }>('/sso-admin/providers');
    return r.providers;
  },

  async createProvider(input: Record<string, unknown>): Promise<{ id: string }> {
    return rbacFetch('/sso-admin/providers', { method: 'POST', body: JSON.stringify(input) });
  },

  async updateProvider(id: string, input: Record<string, unknown>): Promise<void> {
    await rbacFetch(`/sso-admin/providers/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) });
  },

  async deleteProvider(id: string): Promise<{ unlinkedUserCount: number }> {
    return rbacFetch(`/sso-admin/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async testProvider(input: Record<string, unknown>): Promise<SsoTestResult> {
    return rbacFetch('/sso-admin/providers/test', { method: 'POST', body: JSON.stringify(input) });
  },

  async parseSamlMetadata(input: { xml: string }): Promise<{ idpEntityId: string; idpSsoUrl: string; idpCertificate: string }> {
    return rbacFetch('/sso-admin/providers/parse-metadata', { method: 'POST', body: JSON.stringify(input) });
  },
};

// ============================================
// SSO API
// ============================================

export interface SsoProviderInfo {
  id: string;
  displayName: string;
}

export interface SsoCallbackResponse extends RbacLoginResponse {
  redirect: string;
}

export const ssoApi = {
  /** Public list of configured SSO providers (empty when SSO is disabled). */
  async getProviders(): Promise<SsoProviderInfo[]> {
    const response = await fetch(apiUrl('/rbac/auth/sso/providers'), {
      credentials: 'include',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    });
    const data = await response.json();
    if (!response.ok) {
      throw new ApiError(
        data.error?.message || 'Failed to load SSO providers',
        response.status,
        data.error?.code
      );
    }
    return data.data.providers;
  },

  /** URL that begins the SSO flow for a provider (server 302s to the IdP). */
  startUrl(providerId: string, redirect: string): string {
    return apiUrl(`/rbac/auth/sso/${encodeURIComponent(providerId)}/start?redirect=${encodeURIComponent(redirect)}`);
  },

  /**
   * Complete the flow: forward the RAW query string the IdP appended to the
   * callback redirect (code, state, iss, ...) so the server can rebuild the
   * authorization response verbatim — openid-client validates parameters
   * like iss, which would fail if we forwarded only code+state.
   * The server identifies the provider from its signed state cookie,
   * so no provider id is needed here.
   */
  async completeCallback(params: string): Promise<SsoCallbackResponse> {
    const response = await fetch(apiUrl('/rbac/auth/sso/callback'), {
      credentials: 'include',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ params }),
    });
    const data = await response.json();
    if (!response.ok) {
      throw new ApiError(
        data.error?.message || 'SSO sign-in failed',
        response.status,
        data.error?.code
      );
    }
    setRbacTokens(data.data.tokens);
    return data.data;
  },

  /**
   * Complete a SAML login via the browser-POST handoff. The SAML ACS redirects
   * the browser to /login/sso-complete?code=<one-time-code>; this exchanges that
   * single-use code for the session (user + tokens) and the post-login redirect.
   * The code is short-lived and server-bound — never log it or put tokens in the URL.
   */
  async samlExchange(code: string): Promise<SsoCallbackResponse> {
    const response = await fetch(apiUrl('/rbac/auth/sso/saml/exchange'), {
      credentials: 'include',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ code }),
    });
    const data = await response.json();
    if (!response.ok) {
      throw new ApiError(
        data.error?.message || 'SSO sign-in failed',
        response.status,
        data.error?.code
      );
    }
    setRbacTokens(data.data.tokens);
    return data.data;
  },
};

export interface AuthConfig {
  passwordLoginEnabled: boolean;
}

export const authConfigApi = {
  /** Public auth configuration for the login page (whether to show the password form). */
  async get(): Promise<AuthConfig> {
    const response = await fetch(apiUrl('/rbac/auth/config'), {
      credentials: 'include',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    });
    const data = await response.json();
    if (!response.ok) {
      throw new ApiError(
        data.error?.message || 'Failed to load auth configuration',
        response.status,
        data.error?.code
      );
    }
    return data.data;
  },
};
