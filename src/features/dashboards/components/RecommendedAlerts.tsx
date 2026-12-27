/**
 * Recommended alerts of a dashboard made from a shipped template: a strip
 * above the panels says how many there are and how many are set up, and a
 * dialog creates the chosen ones as ordinary panel alerts — through the same
 * request the panel's bell uses, one per alert, so one that is refused does
 * not undo the others. Nothing is created without a channel, and the offer can
 * be dismissed per viewer and dashboard.
 */

import React, { useMemo, useState } from "react";
import { Link } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { BellPlus, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { listChannels } from "@/api/alerting";
import { createAlert, type DashboardDetail, type PanelAlertWithStatus, type RecommendedAlert } from "@/api/dashboards";
import { log } from "@/lib/log";
import { RBAC_PERMISSIONS, useRbacStore } from "@/stores";
import { BTN_ICON, BTN_INLINE, BTN_OUTLINE, BTN_PRIMARY, FIELD_LABEL } from "@/components/charts/controlStyles";

import { alertedPanelIds, dismiss, isDismissed, pendingPresets, presetInput, presetSummary, presetText } from "../alertPresets";
import { dashboardKeys } from "../hooks";
import type { ViewState } from "../urlState";

/** Where notification channels are created. */
const CHANNELS_PATH = "/admin/alerting?view=channels";

interface Props {
  detail: DashboardDetail;
  /** The dashboard's alerts when the viewer may list them; otherwise the counts on `detail` are used. */
  alerts: PanelAlertWithStatus[] | undefined;
  view: ViewState;
  /** The connection the alerts will watch: the one the dashboard is being viewed on. */
  connectionId: string | null;
}

export function RecommendedAlertsBanner({ detail, alerts, view, connectionId }: Props): React.ReactElement | null {
  const canCreate = useRbacStore((s) => s.hasPermission(RBAC_PERMISSIONS.ALERTING_EDIT)) && detail.access.edit;
  const userId = useRbacStore((s) => s.user?.id ?? null);
  const dashboardId = detail.dashboard.id;
  // Dismissals made here, for when the browser would not store one.
  const [dismissedHere, setDismissedHere] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const total = detail.recommendedAlerts?.length ?? 0;
  const pending = useMemo(
    () => pendingPresets(detail.recommendedAlerts ?? [], alertedPanelIds(alerts, detail.alertCounts)),
    [detail.recommendedAlerts, detail.alertCounts, alerts],
  );

  if (!canCreate || pending.length === 0) return null;
  if (!open && (dismissedHere.includes(dashboardId) || isDismissed(userId, dashboardId))) return null;

  return (
    <>
      <div role="status" className="flex items-center gap-3 border-b border-ink-500 px-4 py-2 text-xs text-paper-dim" data-testid="recommended-alerts">
        <BellPlus className="h-3.5 w-3.5 shrink-0 text-paper-faint" aria-hidden />
        <span className="flex-1">{presetSummary(total, pending.length)}</span>
        <Button variant="outline" className={BTN_INLINE} onClick={() => setOpen(true)}>Set up alerts</Button>
        <Button
          variant="ghost"
          size="icon"
          className={BTN_ICON}
          aria-label="Dismiss recommended alerts"
          onClick={() => { dismiss(userId, dashboardId); setDismissedHere((ids) => [...ids, dashboardId]); }}
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>
      {open && <RecommendedAlertsDialog detail={detail} presets={pending} view={view} connectionId={connectionId} onClose={() => setOpen(false)} />}
    </>
  );
}

interface DialogProps {
  detail: DashboardDetail;
  /** The recommended alerts not set up yet. */
  presets: RecommendedAlert[];
  view: ViewState;
  connectionId: string | null;
  onClose: () => void;
}

export function RecommendedAlertsDialog({ detail, presets, view, connectionId, onClose }: DialogProps): React.ReactElement {
  const queryClient = useQueryClient();
  const channels = useQuery({ queryKey: ["alerting", "channels"], queryFn: listChannels });
  const dashboardId = detail.dashboard.id;
  // The list as it was when the dialog opened: a created alert leaves `presets` once the dashboard is re-read, but its row stays to say so.
  const [rows] = useState<RecommendedAlert[]>(presets);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [channelIds, setChannelIds] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<string[]>([]);
  const [failures, setFailures] = useState<Record<string, string>>({});

  const chosen = rows.filter((preset) => !skipped.includes(preset.panelId) && !created.includes(preset.panelId));
  const noChannels = channels.isSuccess && channels.data.length === 0;
  const blocked = chosen.length === 0 || channelIds.length === 0 || connectionId === null || creating;

  const create = async (): Promise<void> => {
    if (connectionId === null) return;
    setCreating(true);
    const done: string[] = [];
    const failed: Record<string, string> = {};
    // One request per alert, in turn: each is refused or created by itself, and the list says which.
    for (const preset of chosen) {
      try {
        await createAlert(dashboardId, preset.panelId, presetInput(preset, connectionId, channelIds, view.values));
        done.push(preset.panelId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.error("[Dashboards] Recommended alert was not created", { dashboardId, panelId: preset.panelId, err: message });
        failed[preset.panelId] = message;
      }
    }
    setCreated((ids) => [...ids, ...done]);
    setFailures(failed);
    setCreating(false);
    if (done.length > 0) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: dashboardKeys.alerts(dashboardId) }),
        queryClient.invalidateQueries({ queryKey: dashboardKeys.detail(dashboardId) }),
      ]);
    }
    if (Object.keys(failed).length === 0) {
      toast.success(`Created ${done.length} alert${done.length === 1 ? "" : "s"}`);
      onClose();
    }
  };

  const failedCount = Object.keys(failures).length;
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Set up recommended alerts</DialogTitle>
          <DialogDescription>
            Each one becomes an ordinary alert on its panel, at the threshold the panel already draws. It runs on the current connection, with your access, and can be edited or deleted from the panel's bell.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2 text-sm">
          {rows.map((preset) => {
            const panel = detail.panels.find((p) => p.id === preset.panelId);
            const isCreated = created.includes(preset.panelId);
            return (
              <div key={preset.panelId} className="flex flex-col gap-1 rounded-xs border border-ink-500 p-3" data-testid="preset-row">
                <label className="flex items-start gap-2">
                  <Checkbox
                    className="mt-0.5"
                    checked={isCreated || !skipped.includes(preset.panelId)}
                    disabled={isCreated || creating}
                    onCheckedChange={(c) => setSkipped((ids) => (c === true ? ids.filter((id) => id !== preset.panelId) : [...ids, preset.panelId]))}
                    aria-label={`Create the alert on ${preset.panelTitle}`}
                  />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-paper">{preset.panelTitle}</span>
                    <span className="text-xs text-paper-dim">{presetText(preset, panel?.kind === "chart" ? panel.viz : { unit: "none", decimals: null })}</span>
                  </span>
                  {isCreated && <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-emerald-300">Created</span>}
                </label>
                {failures[preset.panelId] && <p role="alert" className="text-xs text-red-300">Not created: {failures[preset.panelId]}</p>}
              </div>
            );
          })}
          <div className="flex flex-col gap-1">
            <span className={FIELD_LABEL}>Notify (required)</span>
            {channels.isPending && <p className="text-xs text-paper-faint">Loading channels…</p>}
            {channels.isError && <p role="alert" className="text-xs text-red-300">{channels.error.message}</p>}
            {noChannels && (
              <p className="text-xs text-paper-faint">
                There is no notification channel yet, and an alert needs one. <Link to={CHANNELS_PATH} className="text-paper underline underline-offset-2">Add a channel in Admin › Alerting</Link>, then come back.
              </p>
            )}
            <div className="flex flex-wrap gap-3">
              {(channels.data ?? []).map((ch) => (
                <label key={ch.id} className="flex items-center gap-1.5 text-xs">
                  <Checkbox
                    checked={channelIds.includes(ch.id)}
                    disabled={creating}
                    onCheckedChange={(c) => setChannelIds((ids) => (c === true ? [...ids, ch.id] : ids.filter((id) => id !== ch.id)))}
                    aria-label={`Notify ${ch.name}`}
                  />
                  {ch.name}{ch.enabled ? "" : " (disabled)"}
                </label>
              ))}
            </div>
          </div>
          {connectionId === null && <p role="alert" className="text-xs text-red-300">Choose a connection first: an alert watches one connection.</p>}
          {failedCount > 0 && (
            <p role="alert" className="text-xs text-red-300" data-testid="preset-result">
              {created.length} created, {failedCount} not created. The ones created stay; fix what is said above and try the rest again.
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" className={BTN_OUTLINE} onClick={onClose}>{created.length > 0 ? "Close" : "Cancel"}</Button>
          <Button className={BTN_PRIMARY} onClick={() => void create()} disabled={blocked}>
            {creating ? "Creating…" : `Create ${chosen.length} alert${chosen.length === 1 ? "" : "s"}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
