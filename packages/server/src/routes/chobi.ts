/**
 * /api/chobi — Chobi, the CHouse buddy (ADR 0025 §6).
 *
 *   GET /briefing   the Now tab: what needs a look across the viewer's connections (ai:chat)
 *   GET /settings   plain mode, nudges and Need You alerts for the organization (ai:chat)
 *   PUT /settings   change them (ai_agents:manage, audited)
 */

import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";

import { getRbacUser, isAdmin, rbacAuthMiddleware, requirePermission } from "../rbac/middleware/rbacAuth";
import { AUDIT_ACTIONS, PERMISSIONS, SYSTEM_ROLES } from "../rbac/schema/base";
import { createAuditLogWithContext } from "../rbac/services/rbac";
import { extractTokenFromHeader } from "../rbac/services/jwt";
import { loadBriefing } from "../services/chobi/briefingCache";
import { chobiSettingsUpdateSchema, getChobiSettings, saveChobiSettings, type StoredChobiSettings } from "../services/chobi/settings";
import { getChannel } from "../services/alerting/store";
import { publicBaseUrl } from "../services/alerting/notify/links";
import { AppError } from "../types";

export { resetBriefingCache } from "../services/chobi/briefingCache";

const chobi = new Hono();
chobi.use("*", rbacAuthMiddleware);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function ok(c: Context, data: unknown): any {
  return c.json({ success: true, data });
}

function settingsView(settings: StoredChobiSettings): Pick<StoredChobiSettings, "plainMode" | "nudges" | "alerts" | "memorySuggestions" | "updatedAt"> & { publicBaseUrl: boolean } {
  return { plainMode: settings.plainMode, nudges: settings.nudges, alerts: settings.alerts, memorySuggestions: settings.memorySuggestions, updatedAt: settings.updatedAt, publicBaseUrl: publicBaseUrl() !== null };
}

chobi.get("/briefing", requirePermission(PERMISSIONS.AI_CHAT), async (c) => {
  const user = getRbacUser(c);
  const token = extractTokenFromHeader(c.req.header("Authorization"));
  if (!token) throw AppError.unauthorized("Sign in again to load the briefing.");
  return ok(c, await loadBriefing({
    userId: user.sub,
    permissions: c.get("rbacPermissions") ?? [],
    superAdmin: user.roles.includes(SYSTEM_ROLES.SUPER_ADMIN),
    admin: isAdmin(c) && c.get("tokenScoped") !== true,
    token,
    fresh: c.req.query("fresh") === "1",
  }));
});

chobi.get("/settings", requirePermission(PERMISSIONS.AI_CHAT), async (c) => {
  return ok(c, settingsView(await getChobiSettings()));
});

chobi.put("/settings", requirePermission(PERMISSIONS.AI_AGENTS_MANAGE), zValidator("json", chobiSettingsUpdateSchema), async (c) => {
  const update = c.req.valid("json");
  const user = getRbacUser(c);
  for (const target of update.alerts?.channels ?? []) {
    if (!(await getChannel(target.channelId))) throw AppError.badRequest(`Channel ${target.channelId} not found`);
  }
  if (update.alerts && new Set(update.alerts.channels.map((t) => t.channelId)).size !== update.alerts.channels.length) {
    throw AppError.badRequest("A channel is listed twice");
  }
  const saved = await saveChobiSettings(update, user.sub);
  await createAuditLogWithContext(c, AUDIT_ACTIONS.CHOBI_SETTINGS_UPDATE, user.sub, {
    resourceType: "chobi_settings",
    details: { ...update },
  });
  return ok(c, settingsView(saved));
});

export default chobi;
