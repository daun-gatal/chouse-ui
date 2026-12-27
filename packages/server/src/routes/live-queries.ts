/**
 * Live Queries Route
 * 
 * Provides endpoints for viewing and managing running ClickHouse queries.
 * Restricted to super_admin and admin roles only.
 * Operates on the currently active ClickHouse connection.
 */

import { Hono, Context, Next } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { AppError } from "../types";
import { optionalRbacMiddleware } from "../middleware/dataAccess";
import {
  connectionContextMiddleware,
  type ConnectionContextVariables,
} from "../middleware/connectionContext";
import { createAuditLogWithContext, userHasPermission, getUserById } from "../rbac/services/rbac";
import { AUDIT_ACTIONS, PERMISSIONS, SYSTEM_ROLES } from "../rbac/schema/base";
import { getClientIp } from "../rbac/middleware/rbacAuth";
import { requestLogger } from "../utils/logger";
import { quoteStringLiteral } from "../utils/sqlIdentifier";
import { isNonce, makeQueryId, ownerAccount, parseQueryId, personActor } from "../services/chExecutor";

// ============================================
// Types
// ============================================

interface LiveQuery {
    query_id: string;
    user: string;
    query: string;
    elapsed_seconds: number;
    read_rows: number;
    read_bytes: number;
    memory_usage: number;
    is_initial_query: number;
    client_name: string;
    cpu_time_microseconds: number; // ProfileEvents['OSCPUVirtualTimeMicroseconds']
    thread_count: number;          // length(thread_ids)
    rbac_user_id?: string; // Derived from log_comment
    rbac_user?: string; // Resolved from rbac_user_id
    rbac_user_display_name?: string; // Resolved from rbac_user_id
}

type Variables = ConnectionContextVariables;

const liveQueries = new Hono<{ Variables: Variables }>();

// ============================================
// Helper Functions
// ============================================


/**
 * Check if user is super_admin
 */
function isSuperAdmin(rbacRoles: string[] | undefined): boolean {
    if (!rbacRoles) return false;
    return rbacRoles.includes(SYSTEM_ROLES.SUPER_ADMIN);
}

// ============================================
// Auth Middleware for Live Queries
// ============================================

/**
 * Authentication middleware for live queries
 * Requires RBAC authentication and admin role
 * Uses the active ClickHouse connection
 */
async function liveQueriesAuthMiddleware(c: Context<{ Variables: Variables }>, next: Next) {
    // First, apply RBAC middleware
    await optionalRbacMiddleware(c, async () => { });

    const rbacUserId = c.get("rbacUserId");
    const rbacRoles = c.get("rbacRoles");
    const rbacPermissions = c.get("rbacPermissions");

    // Require RBAC authentication
    if (!rbacUserId) {
        throw AppError.unauthorized("RBAC authentication is required. Please login first.");
    }

    // Check for live_queries:view permission (no admin role required)
    const hasViewPermission = rbacPermissions?.includes(PERMISSIONS.LIVE_QUERIES_VIEW) || false;
    if (!hasViewPermission) {
        const hasDbPermission = await userHasPermission(rbacUserId, PERMISSIONS.LIVE_QUERIES_VIEW);
        if (!hasDbPermission) {
            throw AppError.forbidden("Permission 'live_queries:view' is required to access this feature.");
        }
    }

    // Connection resolution is shared and per-request (ADR 0010). The
    // permission gate above runs first so an unauthorised caller is rejected
    // before we pay for it.
    await connectionContextMiddleware(c, next);
}

// Apply auth middleware to all routes
liveQueries.use("*", liveQueriesAuthMiddleware);

// ============================================
// Routes
// ============================================

/**
 * GET /api/live-queries
 * List all running processes from system.processes
 */
liveQueries.get("/", async (c) => {
    const service = c.get("service");
    const rbacUserId = c.get("rbacUserId");
    const rbacRoles = c.get("rbacRoles");
    const rbacPermissions = c.get("rbacPermissions") || [];
    const rbacConnectionId = c.get("rbacConnectionId");

    // Determine if user can see all queries
    let hasKillAll = rbacPermissions.includes(PERMISSIONS.LIVE_QUERIES_KILL_ALL);
    if (!hasKillAll && rbacUserId) {
        hasKillAll = await userHasPermission(rbacUserId, PERMISSIONS.LIVE_QUERIES_KILL_ALL);
    }

    try {
        // Query system.processes for running queries
        // Exclude: 
        // 1. Our own SELECT FROM system.processes query (this query itself)
        // 2. Internal/system queries that are short-lived
        // 3. Queries that have already completed (very short elapsed time likely means it's finishing)
        const result = await service.executeSystemQuery(`
      SELECT
        query_id,
        user,
        query,
        elapsed as elapsed_seconds,
        read_rows,
        read_bytes,
        memory_usage,
        is_initial_query,
        client_name,
        ProfileEvents['OSCPUVirtualTimeMicroseconds'] as cpu_time_microseconds,
        length(thread_ids) as thread_count,
        Settings['log_comment'] as log_comment_json
      FROM system.processes
      WHERE is_initial_query = 1
        AND query NOT LIKE '%FROM system.processes%'
        AND query NOT LIKE 'KILL QUERY%'
      ORDER BY elapsed DESC
    `, "JSON");

        const rawQueries = (result.data || []) as any[];
        // Whose query it is comes from the query id the executor made (ADR 0033 §2);
        // a statement can set its own log_comment, so that never decides it.
        const login = service.loginUser;
        let queries: LiveQuery[] = rawQueries.map(q => ({
            ...q,
            rbac_user_id: ownerAccount({ queryId: q.query_id, logComment: q.log_comment_json, user: q.user }, login) ?? undefined,
        }));

        // SECURITY: Filter queries by ownership for non-admin users
        // Users without live_queries:kill_all can only see their own queries
        if (!hasKillAll && rbacUserId) {
            queries = queries.filter(q => q.rbac_user_id === rbacUserId);
        }

        // Fetch RBAC user details for the queries
        const userIds = new Set<string>();
        queries.forEach(q => {
            if (q.rbac_user_id) {
                userIds.add(q.rbac_user_id);
            }
        });

        if (userIds.size > 0) {
            // Fetch users in parallel
            // Note: In a large-scale system, we might want to use a batched getAllUsersByIds 
            // query, but for live queries (usually < 100), individual selects are acceptable
            // or we could use listUsers if we implement array filtering there.
            // For now, Promise.all with getUserById is simplest and sufficient.
            const userMap = new Map<string, { username: string; displayName?: string }>();
            await Promise.all(
                Array.from(userIds).map(async (id) => {
                    try {
                        const user = await getUserById(id);
                        if (user) {
                            userMap.set(id, {
                                username: user.username,
                                displayName: user.displayName || undefined
                            });
                        }
                    } catch (e) {
                        // Ignore errors fetching user
                    }
                })
            );

            // Attach usernames to queries
            queries.forEach(q => {
                if (q.rbac_user_id && userMap.has(q.rbac_user_id)) {
                    const userInfo = userMap.get(q.rbac_user_id);
                    q.rbac_user = userInfo?.username;
                    q.rbac_user_display_name = userInfo?.displayName;
                }
            });
        }

        return c.json({
            success: true,
            data: {
                queries,
                connectionId: rbacConnectionId,
                total: queries.length,
            },
        });
    } catch (error) {
        requestLogger(c.get("requestId")).error({ module: "LiveQueries", err: error instanceof Error ? error.message : String(error) }, "Failed to fetch processes");
        throw AppError.internal("Failed to fetch running queries.");
    }
});

/**
 * ClickHouse lets a user stop its own queries with no grant, and refuses one
 * started by another user (497, "User a attempts to kill query created by b")
 * unless it holds KILL QUERY. That refusal is turned into a message that names
 * the grant and the user to give it to. Null for any other error.
 */
export function killGrantError(error: unknown): AppError | null {
    if (!(error instanceof AppError) || error.code !== "CLICKHOUSE_ACCESS_DENIED") return null;
    const refused = /User (\S+) attempts to kill query created by (\S+?)\.(?:\s|$)/.exec(error.message);
    if (!refused) return null;
    // ClickHouse names the user the statement ran as, which is who needs the grant.
    const grantee = refused[1];
    return new AppError(
        `ClickHouse did not stop this query: it was started by the ClickHouse user ${refused[2]}, and ${grantee} may only stop its own. A ClickHouse administrator can allow it with: GRANT KILL QUERY ON *.* TO ${grantee}`,
        "CLICKHOUSE_ACCESS_DENIED",
        "permission",
        403,
        { grant: "KILL QUERY ON *.*" },
    );
}

/**
 * POST /api/live-queries/kill
 * Kill a running query by query_id
 */
const killQuerySchema = z.object({
    queryId: z.string().min(1, "Query ID is required").max(256),
});

liveQueries.post("/kill", zValidator("json", killQuerySchema), async (c) => {
    const { queryId } = c.req.valid("json");
    const service = c.get("service");
    const rbacUserId = c.get("rbacUserId");
    const rbacPermissions = c.get("rbacPermissions") || [];
    const rbacConnectionId = c.get("rbacConnectionId");


    // Check permissions
    // 1. Check for kill_all (admin-level) permission
    let hasKillAll = rbacPermissions.includes(PERMISSIONS.LIVE_QUERIES_KILL_ALL);
    if (!hasKillAll && rbacUserId) {
        hasKillAll = await userHasPermission(rbacUserId, PERMISSIONS.LIVE_QUERIES_KILL_ALL);
    }

    // 2. Check for basic kill (own queries) permission
    let hasKillOwn = rbacPermissions.includes(PERMISSIONS.LIVE_QUERIES_KILL);
    if (!hasKillOwn && rbacUserId) {
        hasKillOwn = await userHasPermission(rbacUserId, PERMISSIONS.LIVE_QUERIES_KILL);
    }

    if (!hasKillAll && !hasKillOwn) {
        throw AppError.forbidden("Permission 'live_queries:kill' is required to kill queries.");
    }

    // Initialize currentUsername (empty as we don't fetch full user details for performance/simplicity)
    const currentUsername = "";

    // The editor knows its statement by the random part it sent; the executor
    // put that inside an id for the caller's own account (ADR 0033 §2). Look
    // for both, so a caller can never reach someone else's id this way.
    const ownId = rbacUserId && !parseQueryId(queryId) && isNonce(queryId) ? makeQueryId(personActor(rbacUserId), queryId) : null;
    const candidates = [queryId, ...(ownId ? [ownId] : [])].map(quoteStringLiteral).join(", ");

    try {
        // Get query info FIRST to verify ownership and for audit logging
        let queryInfo: LiveQuery | undefined;
        try {
            const checkResult = await service.executeSystemQuery(`
              SELECT 
                query_id, 
                user, 
                query, 
                elapsed as elapsed_seconds,
                Settings['log_comment'] as log_comment_json
              FROM system.processes
              WHERE query_id IN (${candidates})
              LIMIT 1
            `, "JSON");
            const rawInfo = ((checkResult.data || [])[0]) as any;
            if (rawInfo) {
                const rbac_user_id = ownerAccount({ queryId: rawInfo.query_id, logComment: rawInfo.log_comment_json, user: rawInfo.user }, service.loginUser) ?? undefined;
                queryInfo = { ...rawInfo, rbac_user_id } as LiveQuery;
            }
        } catch {
            // Check failed
        }

        // SECURITY: Ownership check for non-admin users
        // Users with only live_queries:kill can only kill their own queries
        if (!hasKillAll) {
            // A query that cannot be looked up cannot be shown to be the caller's.
            if (!queryInfo) {
                throw AppError.notFound("That query is not running, or its owner could not be confirmed.");
            }
            if (!rbacUserId || queryInfo.rbac_user_id !== rbacUserId) {
                throw AppError.forbidden("You can only kill your own queries. Permission 'live_queries:kill_all' is required to kill other users' queries.");
            }
        }

        // Execute KILL QUERY command
        try {
            await service.executeSystemQuery(
                `KILL QUERY WHERE query_id = ${quoteStringLiteral(queryInfo?.query_id ?? ownId ?? queryId)}`,
                "JSON"
            );
        } catch (killError) {
            throw killGrantError(killError) ?? killError;
        }

        // Create audit log
        try {
            await createAuditLogWithContext(
                c,
                AUDIT_ACTIONS.LIVE_QUERY_KILL,
                rbacUserId!,
                {
                    resourceType: 'live_query',
                    resourceId: queryId,
                    details: {
                        killedQueryId: queryId,
                        killedQueryUser: queryInfo?.user || 'unknown',
                        killedQueryPreview: queryInfo?.query?.substring(0, 500) || 'Query already completed',
                        elapsedSeconds: queryInfo?.elapsed_seconds,
                        connectionId: rbacConnectionId,
                        killType: hasKillAll ? 'global' : 'own_query',
                        requestUsername: currentUsername
                    },
                    ipAddress: getClientIp(c),
                    status: 'success',
                }
            );
        } catch (auditError) {
            requestLogger(c.get("requestId")).error({ module: "LiveQueries", err: auditError instanceof Error ? auditError.message : String(auditError) }, "Failed to create audit log");
        }

        return c.json({
            success: true,
            data: {
                message: queryInfo
                    ? "Query killed successfully."
                    : "Kill command sent. Query may have already completed.",
                queryId,
            },
        });
    } catch (error) {
        requestLogger(c.get("requestId")).error({ module: "LiveQueries", err: error instanceof Error ? error.message : String(error) }, "Failed to kill query");

        // Create failed audit log
        try {
            await createAuditLogWithContext(
                c,
                AUDIT_ACTIONS.LIVE_QUERY_KILL,
                rbacUserId!,
                {
                    resourceType: 'live_query',
                    resourceId: queryId,
                    details: {
                        queryId,
                        connectionId: rbacConnectionId,
                        error: error instanceof Error ? error.message : String(error),
                    },
                    ipAddress: getClientIp(c),
                    status: 'failure',
                }
            );
        } catch (auditError) {
            requestLogger(c.get("requestId")).error({ module: "LiveQueries", err: auditError instanceof Error ? auditError.message : String(auditError) }, "Failed to create failure audit log");
        }

        if (error instanceof AppError) {
            throw error;
        }
        throw AppError.internal("Failed to kill query. Please try again.");
    }
});

export default liveQueries;
