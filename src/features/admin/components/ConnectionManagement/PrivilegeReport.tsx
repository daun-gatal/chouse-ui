/**
 * What a connection's ClickHouse user is missing for each CHouse UI feature,
 * with the GRANT statements that fix it. Shown after Test connection, and in
 * place of the save when the server refused it (PRIVILEGES_MISSING). Only
 * required features block a save; optional ones only warn (ADR 0031), and say
 * what a person cannot do without them. A shared login also gets a note when
 * its profile is read-only, and a script for a role that can only read.
 *
 * On a connection kind other than a shared login (`report.kind`, ADR 0033) the
 * checked privileges are the system role's, and features that depend on each
 * person's own ClickHouse role, or that the kind does not offer, say so
 * instead of granted/missing.
 */

import { useEffect, useRef, useState, type ReactElement } from "react";
import { AlertTriangle, Check, CheckCircle2, ChevronDown, ChevronUp, Copy, Info, Lock, Minus, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { ConnectionPrivilegeReport, OtherDatabasesReport, PrivilegeFeatureReport } from "@/api/rbac";

interface PrivilegeReportProps {
  report: ConnectionPrivilegeReport;
  /** The save was refused: say so, and open every failing feature. */
  blocked: boolean;
  /** "Can't create this connection yet" vs "Can't save these changes yet". */
  isEditing: boolean;
  version?: string;
  latencyMs?: number;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Who the checked privileges belong to: the login, or the system role on a kind that has one. */
function holder(report: ConnectionPrivilegeReport): string {
  return report.kind ? "the system role" : report.username;
}

function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** One sentence on what blocks the save (required features only), for the banner. */
export function privilegeSummary(report: ConnectionPrivilegeReport): string {
  const failing = report.features.filter((f) => f.required && f.status === "missing").length;
  const who = holder(report);
  // A ClickHouse user name is case-sensitive, so only the system-role wording is capitalised.
  const subject = report.kind ? sentenceCase(who) : who;
  if (report.missingCount === 0) {
    return failing === 0
      ? `${subject} has every privilege CHouse UI needs.`
      : `Some privileges for ${who} couldn't be checked. Check again.`;
  }
  return `${subject} is missing ${plural(report.missingCount, "privilege", "privileges")} across ${plural(failing, "feature", "features")}.`;
}

/** One sentence on the optional features that won't work, or null when they all do. */
export function optionalSummary(report: ConnectionPrivilegeReport): string | null {
  const failing = report.features.filter((f) => !f.required && f.status === "missing");
  if (failing.length === 0) return null;
  const names = failing.map((f) => f.name).join(", ");
  const unchecked = failing.every((f) => f.missing.length === 0);
  return unchecked
    ? `${names} couldn't be checked for ${holder(report)}; it may not work.`
    : `${names} won't work: ${holder(report)} is missing ${plural(report.optionalMissingCount, "optional privilege", "optional privileges")}.`;
}

export function CopyButton({ text, label }: { text: string; label: string }): ReactElement {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Couldn't copy to the clipboard", { description: "Select the statements and copy them instead." });
    }
  };

  return (
    <Button
      type="button"
      variant="outline"
      onClick={() => void copy()}
      className="h-7 shrink-0 gap-1.5 rounded-xs border-ink-500 bg-ink-100 px-2 font-mono text-[10px] uppercase tracking-[0.12em] text-paper hover:border-ink-700 hover:bg-ink-200"
    >
      {copied ? <Check className="h-3 w-3" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
      {copied ? "Copied" : label}
    </Button>
  );
}

/** What a feature says in place of granted/missing when the checked role does not decide it. */
const SOURCE_LABELS = {
  mapped_role: "From each person's ClickHouse role",
  person: "From each person's own ClickHouse user",
  unavailable: "Not available on this kind",
} as const;

/** A feature the system role does not hold: nothing was checked, so it neither passes nor fails. */
function UncheckedFeatureRow({ feature, label }: { feature: PrivilegeFeatureReport; label: string }): ReactElement {
  return (
    <div className="flex items-center gap-2.5 px-3 py-2">
      <Minus className="h-3.5 w-3.5 shrink-0 text-paper-dim" aria-hidden />
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span className="text-[13px] font-medium text-paper">{feature.name}</span>
        <span className="break-words text-[11px] leading-[1.45] text-paper-faint">{feature.description}</span>
      </span>
      <span className="shrink-0 rounded-xs bg-ink-200 px-1.5 py-0.5 text-right font-mono text-[10px] uppercase tracking-[0.1em] text-paper-muted">
        {label}
      </span>
    </div>
  );
}

interface FeatureRowProps {
  feature: PrivilegeFeatureReport;
  /** The report is for a kind other than a shared login, so a feature's `source` applies. */
  byKind: boolean;
  open: boolean;
  onToggle: () => void;
}

function FeatureRow({ feature, byKind, open, onToggle }: FeatureRowProps): ReactElement {
  if (byKind && (feature.source === "mapped_role" || feature.source === "person" || feature.source === "unavailable")) {
    return <UncheckedFeatureRow feature={feature} label={SOURCE_LABELS[feature.source]} />;
  }
  const failing = feature.status === "missing";
  // A missing optional feature is a warning, not a blocker.
  const warning = failing && !feature.required;
  const count = feature.missing.length;
  const note = feature.unavailable.length > 0 ? `${feature.unavailable.join(", ")} not available on this server` : feature.description;
  const header = (
    <>
      {warning ? (
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
      ) : failing ? (
        <X className="h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400" aria-hidden />
      ) : (
        <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
      )}
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span className="flex flex-wrap items-center gap-x-1.5 text-[13px] font-medium text-paper">
          {feature.name}
          {!feature.required && (
            <span className="font-mono text-[10px] font-normal uppercase tracking-[0.1em] text-paper-faint">Optional</span>
          )}
        </span>
        <span className="break-words text-[11px] leading-[1.45] text-paper-faint">{note}</span>
      </span>
      <span
        className={cn(
          "shrink-0 rounded-xs px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.1em]",
          warning
            ? "bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300"
            : failing
              ? "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300"
              : "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300",
        )}
      >
        {failing ? (count > 0 ? `${count} missing` : "Not checked") : "Granted"}
      </span>
    </>
  );

  if (!failing) {
    return <div className="flex items-center gap-2.5 px-3 py-2">{header}</div>;
  }

  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center gap-2.5 px-3 py-2 hover:bg-ink-200"
      >
        {header}
        {open ? <ChevronUp className="h-3.5 w-3.5 shrink-0 text-paper-dim" aria-hidden /> : <ChevronDown className="h-3.5 w-3.5 shrink-0 text-paper-dim" aria-hidden />}
      </button>
      {open && (
        <div className="flex flex-col gap-2 border-t border-ink-500 bg-ink-200 py-2 pl-9 pr-3">
          {warning && feature.withoutIt && feature.withoutIt.length > 0 && (
            <div className="flex flex-col gap-1">
              <p className="text-[11px] leading-[1.5] text-paper-faint">You can save without it. Until it is granted, this won't work:</p>
              <ul className="flex list-disc flex-col gap-0.5 pl-4 text-[11px] leading-[1.5] text-paper-muted">
                {feature.withoutIt.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          {feature.grants.length > 0 && (
            <div className="flex items-start justify-between gap-2">
              <pre className="min-w-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.6] text-paper">{feature.grants.join("\n")}</pre>
              <CopyButton text={feature.grants.join("\n")} label="Copy" />
            </div>
          )}
          {feature.errors.map((error) => (
            <p key={error} className={cn("font-mono text-[11px] leading-[1.5]", warning ? "text-amber-700 dark:text-amber-300" : "text-red-700 dark:text-red-300")}>Couldn't check {error}</p>
          ))}
        </div>
      )}
    </div>
  );
}

/** One line on the other databases, e.g. "4 other databases: change tables in 1, query only 2, some tables 1." */
export function otherDatabasesSummary(other: OtherDatabasesReport): string {
  const total = other.total ?? 0;
  const edit = other.databases.filter((db) => db.edit).length;
  const queryOnly = other.databases.filter((db) => !db.edit && db.query === "all").length;
  const some = other.databases.filter((db) => !db.edit && db.query === "some").length;
  const parts = [
    edit > 0 ? `change tables in ${edit}` : "",
    queryOnly > 0 ? `query only ${queryOnly}` : "",
    some > 0 ? `some tables only ${some}` : "",
  ].filter(Boolean);
  const shown = other.databases.length < total ? ` (first ${other.databases.length} shown)` : "";
  return `${plural(total, "other database", "other databases")}${shown}: ${parts.join(", ")}.`;
}

function accessLabel(db: OtherDatabasesReport["databases"][number]): string {
  if (db.edit) return db.query === "all" ? "Query and change" : "Change, some tables queryable";
  return db.query === "all" ? "Query only" : "Some tables";
}

/**
 * Information only: data editing is checked on the default database, so say
 * what the user can do in the others, with grants if more is wanted.
 */
function OtherDatabasesRow({ other, username, database, open, onToggle }: {
  other: OtherDatabasesReport;
  username: string;
  database: string;
  open: boolean;
  onToggle: () => void;
}): ReactElement {
  return (
    <div>
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex w-full items-center gap-2.5 px-3 py-2 hover:bg-ink-200">
        <Info className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden />
        <span className="flex min-w-0 flex-1 flex-col text-left">
          <span className="flex flex-wrap items-center gap-x-1.5 text-[13px] font-medium text-paper">
            Other databases
            <span className="font-mono text-[10px] font-normal uppercase tracking-[0.1em] text-paper-faint">Info</span>
          </span>
          <span className="break-words text-[11px] leading-[1.45] text-paper-faint">{otherDatabasesSummary(other)}</span>
        </span>
        {open ? <ChevronUp className="h-3.5 w-3.5 shrink-0 text-paper-dim" aria-hidden /> : <ChevronDown className="h-3.5 w-3.5 shrink-0 text-paper-dim" aria-hidden />}
      </button>
      {open && (
        <div className="flex flex-col gap-2 border-t border-ink-500 bg-ink-200 py-2 pl-9 pr-3">
          <p className="text-[11px] leading-[1.5] text-paper-faint">
            Data editing is only checked on the default database ({database}). If people should query or change tables in others, grant {username} the same there.
          </p>
          <ul className="flex flex-col gap-1">
            {other.databases.map((db) => (
              <li key={db.name} className="flex items-center justify-between gap-2 text-[12px]">
                <span className="min-w-0 break-all font-mono text-paper">{db.name}</span>
                <span className={cn("shrink-0 font-mono text-[10px] uppercase tracking-[0.1em]", db.edit && db.query === "all" ? "text-emerald-700 dark:text-emerald-300" : "text-paper-dim")}>
                  {accessLabel(db)}
                </span>
              </li>
            ))}
          </ul>
          {other.grantScript && (
            <div className="flex items-start justify-between gap-2">
              <pre className="min-w-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.6] text-paper">{other.grantScript}</pre>
              <CopyButton text={other.grantScript} label="Copy" />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Information only: the login's profile is read-only, which no grant changes. */
function ProfileNoteRow({ note }: { note: string }): ReactElement {
  return (
    <div className="flex items-start gap-2.5 px-3 py-2">
      <Info className="mt-[3px] h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden />
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span className="flex flex-wrap items-center gap-x-1.5 text-[13px] font-medium text-paper">
          Read-only profile
          <span className="font-mono text-[10px] font-normal uppercase tracking-[0.1em] text-paper-faint">Info</span>
        </span>
        <span className="break-words text-[11px] leading-[1.45] text-paper-faint">{note}</span>
      </span>
    </div>
  );
}

/** Information only: a script for a role that holds just what saving requires. */
function ReadOnlyRoleRow({ script, open, onToggle }: { script: string; open: boolean; onToggle: () => void }): ReactElement {
  return (
    <div>
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex w-full items-center gap-2.5 px-3 py-2 hover:bg-ink-200">
        <Info className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden />
        <span className="flex min-w-0 flex-1 flex-col text-left">
          <span className="flex flex-wrap items-center gap-x-1.5 text-[13px] font-medium text-paper">
            Read-only role
            <span className="font-mono text-[10px] font-normal uppercase tracking-[0.1em] text-paper-faint">Info</span>
          </span>
          <span className="break-words text-[11px] leading-[1.45] text-paper-faint">A script for a role that can read and change nothing: the least a shared login needs to be saved.</span>
        </span>
        {open ? <ChevronUp className="h-3.5 w-3.5 shrink-0 text-paper-dim" aria-hidden /> : <ChevronDown className="h-3.5 w-3.5 shrink-0 text-paper-dim" aria-hidden />}
      </button>
      {open && (
        <div className="flex items-start justify-between gap-2 border-t border-ink-500 bg-ink-200 py-2 pl-9 pr-3">
          <pre className="min-w-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.6] text-paper">{script}</pre>
          <CopyButton text={script} label="Copy" />
        </div>
      )}
    </div>
  );
}

export function PrivilegeReport({ report, blocked, isEditing, version, latencyMs }: PrivilegeReportProps): ReactElement {
  const [open, setOpen] = useState<Set<string>>(() =>
    new Set(blocked ? report.features.filter((f) => f.required && f.status === "missing").map((f) => f.id) : []),
  );

  const toggle = (id: string): void => {
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const connected = version ? `Connected to ClickHouse ${version}${latencyMs !== undefined ? ` in ${latencyMs}ms` : ""}` : "Connected";
  const optional = optionalSummary(report);

  return (
    <section className="flex flex-col gap-2" aria-label="ClickHouse privileges">
      {blocked && !report.ok ? (
        <div role="alert" className="rounded-xs border border-red-200 bg-red-50 px-3 py-2.5 dark:border-red-500/40 dark:bg-red-950/30">
          <p className="flex items-center gap-2 text-[13px] font-medium text-red-800 dark:text-red-200">
            <Lock className="h-3.5 w-3.5" aria-hidden />
            {isEditing ? "Can't save these changes yet" : "Can't create this connection yet"}
          </p>
          <p className="mt-0.5 pl-[22px] text-[12px] leading-[1.5] text-red-700 dark:text-red-300">
            {privilegeSummary(report)}
            {report.missingCount > 0 && " Run the grants below as a ClickHouse admin, then save again."}
          </p>
        </div>
      ) : report.ok && !optional ? (
        <p className="flex items-center gap-2 text-[12px] text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden />
          {connected}. Every feature is available.
        </p>
      ) : report.ok ? (
        <p className="flex items-start gap-2 text-[12px] leading-[1.5] text-amber-700 dark:text-amber-300">
          <AlertTriangle className="mt-[3px] h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>{connected}. You can save it. {optional}</span>
        </p>
      ) : (
        <p className="flex items-start gap-2 text-[12px] leading-[1.5] text-amber-700 dark:text-amber-300">
          <AlertTriangle className="mt-[3px] h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>{connected}, but {privilegeSummary(report).replace(/\.$/, "")}. Saving needs every required feature granted.</span>
        </p>
      )}

      {report.kind && (
        <p className="text-[11px] leading-[1.5] text-paper-faint">
          Checked on the system role.
        </p>
      )}

      <div className="divide-y divide-ink-500 rounded-xs border border-ink-500 bg-ink-100">
        {report.features.map((feature) => (
          <FeatureRow key={feature.id} feature={feature} byKind={Boolean(report.kind)} open={open.has(feature.id)} onToggle={() => toggle(feature.id)} />
        ))}
        {report.otherDatabases && (report.otherDatabases.total ?? 0) > 0 && (
          <OtherDatabasesRow
            other={report.otherDatabases}
            username={report.username}
            database={report.database}
            open={open.has("other_databases")}
            onToggle={() => toggle("other_databases")}
          />
        )}
        {report.profileNote && <ProfileNoteRow note={report.profileNote} />}
        {report.readOnlyRoleScript && (
          <ReadOnlyRoleRow script={report.readOnlyRoleScript} open={open.has("read_only_role")} onToggle={() => toggle("read_only_role")} />
        )}
      </div>

      {(report.grantScript || report.optionalGrantScript) && (
        <div className="flex items-center justify-between gap-3">
          <p className="text-[11px] leading-[1.5] text-paper-faint">
            {report.kind
              ? `Grant these to the system role, not to ${report.username}.`
              : `If ${report.username} gets its access through a role, grant these to the role instead.`}
          </p>
          {report.grantScript && (
            <CopyButton text={report.grantScript} label={report.optionalGrantScript ? "Copy required grants" : "Copy all grants"} />
          )}
        </div>
      )}
    </section>
  );
}
