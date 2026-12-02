/**
 * Which CHouse account runs as which ClickHouse user on one connection
 * (ADR 0033): the links, the form that adds one from the ClickHouse users
 * that exist on the connection, the grants to hand to the ClickHouse
 * administrator and what is still in the way of a personal connection. Shown on
 * the Who can query tab of the connection panel. Super admin only; the server
 * refuses everyone else.
 *
 * A link gives an account the grants of a ClickHouse user, so CHouse never
 * runs the grant that makes one usable: the ClickHouse administrator does.
 */

import { useMemo, useState, type FormEvent, type ReactElement } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, AlertTriangle, Check, Loader2, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import ConfirmationDialog from "@/components/common/ConfirmationDialog";
import {
  bindingStateLabel,
  canRecheckBinding,
  confirmBinding,
  createBinding,
  getConnectionBindings,
  getConnectionClickHouseUsers,
  recheckBinding,
  removeBinding,
  type AdminBinding,
  type BindingReadiness,
  type BindingState,
} from "@/api/clickhouseBindings";
import { grantFromApiError, IDENTITY_MODE_PERSONAL, identityKind } from "@/api/connectionIdentity";
import { rbacUsersApi, type ClickHouseConnection, type RbacUser } from "@/api/rbac";
import { useDebounce } from "@/hooks/useDebounce";
import { log } from "@/lib/log";
import { cn } from "@/lib/utils";
import { useRbacStore } from "@/stores";
import { CopyButton } from "./PrivilegeReport";
import { ERROR_CLASS, HELP_CLASS, INPUT_CLASS, LABEL_CLASS, PRIMARY_BUTTON_CLASS, SECONDARY_BUTTON_CLASS } from "./formStyles";
import { errorMessage, Section } from "./panelParts";

interface PersonLinksProps {
  connection: ClickHouseConnection;
  /** A link was added, confirmed, checked or removed: the connection's readiness is stale. */
  onChanged?: () => void;
}

/** Every reader of a person's own links (the selector, Preferences) is stale after a change here. */
const OWN_LINKS_KEY = ["my-clickhouse-links"];

const ACCOUNT_RESULTS = 20;

const STATE_CLASS: Record<BindingState, string> = {
  active: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300",
  pending_grant: "bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300",
  suspended: "bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300",
  disabled: "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300",
};

const ROW_BUTTON_CLASS = cn(SECONDARY_BUTTON_CLASS, "h-7 gap-1.5 px-2 text-[10px]");

export function connectionBindingsKey(connectionId: string): readonly [string, string] {
  return ["clickhouse-bindings", connectionId];
}

export function connectionClickHouseUsersKey(connectionId: string): readonly [string, string] {
  return ["clickhouse-users-for-links", connectionId];
}

function accountLabel(binding: AdminBinding): string {
  return binding.accountName ?? binding.accountEmail ?? "An account that was removed";
}

/** The readiness of a connection's links in one line. */
export function readinessLine(readiness: BindingReadiness): string {
  const { counts, jobsWithoutLink } = readiness;
  const jobs = jobsWithoutLink === 1 ? "1 scheduled query whose owner has no active link" : `${jobsWithoutLink} scheduled queries whose owner has no active link`;
  return `${counts.active} active, ${counts.pending_grant} waiting, ${counts.suspended} suspended, ${counts.disabled} disabled · ${jobs}`;
}

function StateBadge({ state }: { state: BindingState }): ReactElement {
  return (
    <span className={cn("inline-flex whitespace-nowrap rounded-xs px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.1em]", STATE_CLASS[state])}>
      {bindingStateLabel(state)}
    </span>
  );
}

interface LinkRowProps {
  binding: AdminBinding;
  /** The link belongs to the person looking at it. */
  isYou: boolean;
  /** The action running on this row, if any. */
  busy: "recheck" | "confirm" | null;
  disabled: boolean;
  onRecheck: () => void;
  onConfirm: () => void;
  onRemove: () => void;
}

function LinkRow({ binding, isYou, busy, disabled, onRecheck, onConfirm, onRemove }: LinkRowProps): ReactElement {
  const account = accountLabel(binding);
  return (
    <tr className="align-top">
      <td className="px-3 py-2.5">
        <span className="flex min-w-0 flex-col">
          <span className="flex flex-wrap items-center gap-1.5 break-words text-[13px] font-medium text-paper">
            {account}
            {isYou && <span className="rounded-full border border-brand/50 px-1.5 py-px text-[10px] font-normal text-brand">You</span>}
          </span>
          {binding.accountName !== null && binding.accountEmail !== null && (
            <span className="break-all text-[11px] text-paper-faint">{binding.accountEmail}</span>
          )}
        </span>
      </td>
      <td className="break-all px-3 py-2.5 font-mono text-[12px] text-paper">{binding.clickhouseUser}</td>
      <td className="px-3 py-2.5">
        <span className="flex min-w-0 flex-col items-start gap-1">
          <StateBadge state={binding.state} />
          {binding.reason && <span className="break-words text-[11px] leading-[1.45] text-paper-muted">{binding.reason}</span>}
        </span>
      </td>
      <td className="px-3 py-2.5 text-[11px] text-paper-faint">
        {binding.checkedAt !== null ? new Date(binding.checkedAt).toLocaleString() : "Never"}
      </td>
      <td className="px-3 py-2.5">
        <span className="flex flex-wrap justify-end gap-1.5">
          {canRecheckBinding(binding.state) && (
            <Button type="button" variant="outline" onClick={onRecheck} disabled={disabled} aria-label={`Check again: ${account}`} className={ROW_BUTTON_CLASS}>
              {busy === "recheck" ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <RefreshCw className="h-3 w-3" aria-hidden />}
              Check again
            </Button>
          )}
          {binding.state === "suspended" && (
            <Button type="button" variant="outline" onClick={onConfirm} disabled={disabled} aria-label={`Confirm: ${account}`} className={ROW_BUTTON_CLASS}>
              {busy === "confirm" ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <Check className="h-3 w-3" aria-hidden />}
              Confirm
            </Button>
          )}
          <Button type="button" variant="outline" onClick={onRemove} disabled={disabled} aria-label={`Remove: ${account}`} className={ROW_BUTTON_CLASS}>
            <Trash2 className="h-3 w-3" aria-hidden />
            Remove
          </Button>
        </span>
      </td>
    </tr>
  );
}

interface AddLinkFormProps {
  connectionId: string;
  /** Accounts that already have a link here: one link per account and connection. */
  linkedUserIds: ReadonlySet<string>;
  /** ClickHouse users already linked on this connection, mapped to the account label. */
  linkedAccountByChUser: ReadonlyMap<string, string>;
  onAdded: () => void;
}

function AddLinkForm({ connectionId, linkedUserIds, linkedAccountByChUser, onAdded }: AddLinkFormProps): ReactElement {
  const [search, setSearch] = useState("");
  const [account, setAccount] = useState<RbacUser | null>(null);
  const [chUserSearch, setChUserSearch] = useState("");
  const [clickhouseUser, setClickhouseUser] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const debouncedSearch = useDebounce(search.trim(), 250);

  const accounts = useQuery({
    queryKey: ["rbac", "users", "for-clickhouse-links", debouncedSearch],
    queryFn: () => rbacUsersApi.list({ limit: ACCOUNT_RESULTS, search: debouncedSearch || undefined }),
    enabled: account === null,
    retry: false,
  });

  const chUsers = useQuery({
    queryKey: connectionClickHouseUsersKey(connectionId),
    queryFn: () => getConnectionClickHouseUsers(connectionId),
    retry: false,
  });

  const add = useMutation({
    mutationFn: (input: { userId: string; clickhouseUser: string }) => createBinding(connectionId, input),
    onSuccess: (binding) => {
      toast.success(`Linked ${accountLabel(binding)} to ${binding.clickhouseUser}`, {
        description: binding.state === "pending_grant" ? "It is waiting for the grant below." : undefined,
      });
      setAccount(null);
      setSearch("");
      setClickhouseUser(null);
      setChUserSearch("");
      setFormError(null);
      onAdded();
    },
    onError: (error) => {
      const message = errorMessage(error, "Couldn't add the link");
      log.error("[PersonLinks] Failed to add a link", { errorMessage: message });
      setFormError(message);
      toast.error("Couldn't add the link", { description: message });
    },
  });

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const problem = account === null ? "Choose the account." : clickhouseUser === null ? "Choose the ClickHouse user." : null;
    setFormError(problem);
    if (problem || account === null || clickhouseUser === null) return;
    add.mutate({ userId: account.id, clickhouseUser });
  };

  const results = accounts.data?.users ?? [];
  const allChUsers = chUsers.data?.users ?? [];
  const term = chUserSearch.trim().toLowerCase();
  const filteredChUsers = term ? allChUsers.filter((entry) => entry.name.toLowerCase().includes(term)) : allChUsers;
  const selectedChOption = clickhouseUser !== null ? allChUsers.find((entry) => entry.name === clickhouseUser) : undefined;
  const chUsersGrant = chUsers.isError ? grantFromApiError(chUsers.error) : null;

  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col gap-3 rounded-xs border border-ink-500 bg-ink-100 px-3 py-3" noValidate>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor="link-account" className={LABEL_CLASS}>Account</Label>
          {account ? (
            <div className="flex h-9 items-center justify-between gap-2 rounded-xs border border-ink-500 bg-ink-200 px-3">
              <span className="min-w-0 truncate text-[12px] text-paper">
                {account.displayName || account.username} <span className="text-paper-faint">{account.email}</span>
              </span>
              <button
                type="button"
                id="link-account"
                onClick={() => { setAccount(null); setFormError(null); }}
                aria-label="Choose another account"
                className="shrink-0 text-paper-faint hover:text-paper"
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            </div>
          ) : (
            <>
              <Input
                id="link-account"
                value={search}
                onChange={(event) => { setSearch(event.target.value); setFormError(null); }}
                autoComplete="off"
                spellCheck={false}
                placeholder="Search by name or email"
                className={INPUT_CLASS}
              />
              {accounts.isError ? (
                <p role="alert" className={ERROR_CLASS}>{errorMessage(accounts.error, "Couldn't load the accounts")}</p>
              ) : accounts.isPending ? (
                <p className={HELP_CLASS}>Loading accounts</p>
              ) : results.length === 0 ? (
                <p className={HELP_CLASS}>No account matches.</p>
              ) : (
                <ul aria-label="Accounts" className="max-h-44 divide-y divide-ink-500 overflow-y-auto rounded-xs border border-ink-500 bg-ink-200">
                  {results.map((user) => {
                    const linked = linkedUserIds.has(user.id);
                    return (
                      <li key={user.id}>
                        <button
                          type="button"
                          disabled={linked}
                          onClick={() => { setAccount(user); setFormError(null); }}
                          className="flex w-full min-w-0 flex-col px-3 py-1.5 text-left hover:bg-ink-300 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent"
                        >
                          <span className="truncate text-[12px] text-paper">{user.displayName || user.username}</span>
                          <span className="truncate text-[11px] text-paper-faint">{linked ? `${user.email} · already linked here` : user.email}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="link-clickhouse-user" className={LABEL_CLASS}>ClickHouse user</Label>
            <button
              type="button"
              onClick={() => void chUsers.refetch()}
              disabled={chUsers.isFetching}
              aria-label="Refresh ClickHouse users"
              className="inline-flex items-center gap-1 font-mono text-[10px] uppercase tracking-[0.12em] text-paper-faint hover:text-paper disabled:opacity-50"
            >
              {chUsers.isFetching ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <RefreshCw className="h-3 w-3" aria-hidden />}
              Refresh
            </button>
          </div>
          {clickhouseUser !== null ? (
            <div className="flex h-9 items-center justify-between gap-2 rounded-xs border border-ink-500 bg-ink-200 px-3">
              <span className="flex min-w-0 items-center gap-2">
                <span className="truncate font-mono text-[12px] text-paper">{clickhouseUser}</span>
                {selectedChOption && (
                  <span
                    className={cn(
                      "shrink-0 font-mono text-[10px] uppercase tracking-[0.1em]",
                      selectedChOption.impersonateGranted ? "text-emerald-700 dark:text-emerald-300" : "text-paper-faint",
                    )}
                  >
                    {selectedChOption.impersonateGranted ? "IMPERSONATE ready" : "Needs GRANT"}
                  </span>
                )}
              </span>
              <button
                type="button"
                id="link-clickhouse-user"
                onClick={() => { setClickhouseUser(null); setFormError(null); }}
                aria-label="Choose another ClickHouse user"
                className="shrink-0 text-paper-faint hover:text-paper"
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            </div>
          ) : (
            <>
              <Input
                id="link-clickhouse-user"
                value={chUserSearch}
                onChange={(event) => { setChUserSearch(event.target.value); setFormError(null); }}
                autoComplete="off"
                spellCheck={false}
                placeholder="Search ClickHouse users"
                className={INPUT_CLASS}
              />
              {chUsers.isError ? (
                <div role="alert" className="flex flex-col gap-2 rounded-xs border border-red-200 bg-red-50 px-2.5 py-2 dark:border-red-500/40 dark:bg-red-950/30">
                  <div className="flex items-center justify-between gap-2">
                    <p className={ERROR_CLASS}>{errorMessage(chUsers.error, "Couldn't load ClickHouse users")}</p>
                    <Button type="button" variant="outline" onClick={() => void chUsers.refetch()} className={cn(SECONDARY_BUTTON_CLASS, "h-7 shrink-0 px-2 text-[10px]")}>
                      <RefreshCw className="h-3 w-3" aria-hidden />
                      Try again
                    </Button>
                  </div>
                  {chUsersGrant && (
                    <div className="flex items-start justify-between gap-2 rounded-xs border border-ink-500 bg-ink-200 px-2.5 py-1.5">
                      <pre className="min-w-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.5] text-paper">{chUsersGrant}</pre>
                      <CopyButton text={chUsersGrant} label="Copy" />
                    </div>
                  )}
                </div>
              ) : chUsers.isPending ? (
                <p className={HELP_CLASS}>Loading ClickHouse users</p>
              ) : allChUsers.length === 0 ? (
                <p className={HELP_CLASS}>No ClickHouse users found on this connection.</p>
              ) : filteredChUsers.length === 0 ? (
                <p className={HELP_CLASS}>No ClickHouse user matches.</p>
              ) : (
                <ul aria-label="ClickHouse users" className="max-h-44 divide-y divide-ink-500 overflow-y-auto rounded-xs border border-ink-500 bg-ink-200">
                  {((): ReactElement[] => {
                    const ready: typeof filteredChUsers = [];
                    const needsGrant: typeof filteredChUsers = [];
                    const unavailable: Array<{ name: string; reason: string | null }> = [];
                    for (const entry of filteredChUsers) {
                      const liveAccount = linkedAccountByChUser.get(entry.name);
                      const effectiveLinkable = entry.linkable && liveAccount === undefined;
                      const effectiveReason = !entry.linkable
                        ? entry.reason
                        : liveAccount !== undefined
                          ? `Already linked to ${liveAccount}`
                          : null;
                      if (!effectiveLinkable) unavailable.push({ name: entry.name, reason: effectiveReason });
                      else if (entry.impersonateGranted) ready.push(entry);
                      else needsGrant.push(entry);
                    }
                    const items: ReactElement[] = [];
                    const pushHeader = (key: string, label: string): void => {
                      items.push(
                        <li key={`hdr-${key}`} role="presentation" className="bg-ink-100 px-3 py-1 font-mono text-[10px] uppercase tracking-[0.12em] text-paper-faint">
                          {label}
                        </li>,
                      );
                    };
                    if (ready.length > 0) {
                      pushHeader("ready", "Ready to link");
                      for (const entry of ready) {
                        items.push(
                          <li key={entry.name}>
                            <button
                              type="button"
                              onClick={() => { setClickhouseUser(entry.name); setFormError(null); }}
                              className="flex w-full min-w-0 flex-col px-3 py-1.5 text-left hover:bg-ink-300"
                            >
                              <span className="truncate font-mono text-[12px] text-paper">{entry.name}</span>
                              <span className="truncate text-[11px] text-emerald-700 dark:text-emerald-300">IMPERSONATE granted</span>
                            </button>
                          </li>,
                        );
                      }
                    }
                    if (needsGrant.length > 0) {
                      pushHeader("needs-grant", "On server · needs GRANT IMPERSONATE");
                      for (const entry of needsGrant) {
                        items.push(
                          <li key={entry.name}>
                            <button
                              type="button"
                              onClick={() => { setClickhouseUser(entry.name); setFormError(null); }}
                              className="flex w-full min-w-0 flex-col px-3 py-1.5 text-left hover:bg-ink-300"
                            >
                              <span className="truncate font-mono text-[12px] text-paper">{entry.name}</span>
                              <span className="truncate text-[11px] text-paper-faint">Needs GRANT IMPERSONATE</span>
                            </button>
                          </li>,
                        );
                      }
                    }
                    if (unavailable.length > 0) {
                      pushHeader("unavailable", "Unavailable");
                      for (const entry of unavailable) {
                        items.push(
                          <li key={entry.name}>
                            <button
                              type="button"
                              disabled
                              className="flex w-full min-w-0 cursor-not-allowed flex-col px-3 py-1.5 text-left opacity-60"
                            >
                              <span className="truncate font-mono text-[12px] text-paper">{entry.name}</span>
                              <span className="truncate text-[11px] text-paper-faint">{entry.reason}</span>
                            </button>
                          </li>,
                        );
                      }
                    }
                    return items;
                  })()}
                </ul>
              )}
              {chUsers.data?.truncated && <p className={HELP_CLASS}>Showing the first 1,000 ClickHouse users.</p>}
            </>
          )}
        </div>
      </div>

      {formError && <p role="alert" className={ERROR_CLASS}>{formError}</p>}

      <div className="flex justify-end">
        <Button type="submit" disabled={add.isPending} className={PRIMARY_BUTTON_CLASS}>
          {add.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <Plus className="h-3.5 w-3.5" aria-hidden />}
          Add link
        </Button>
      </div>
    </form>
  );
}

export function PersonLinks({ connection, onChanged }: PersonLinksProps): ReactElement {
  const connectionId = connection.id;
  const queryClient = useQueryClient();
  const viewerId = useRbacStore((state) => state.user?.id ?? null);
  const [removing, setRemoving] = useState<AdminBinding | null>(null);

  const listing = useQuery({
    queryKey: connectionBindingsKey(connectionId),
    queryFn: () => getConnectionBindings(connectionId),
    retry: false,
  });

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: connectionBindingsKey(connectionId) });
    void queryClient.invalidateQueries({ queryKey: connectionClickHouseUsersKey(connectionId) });
    void queryClient.invalidateQueries({ queryKey: OWN_LINKS_KEY });
    onChanged?.();
  };

  const failed = (what: string) => (error: unknown): void => {
    const message = errorMessage(error, what);
    log.error(`[PersonLinks] ${what}`, { errorMessage: message });
    toast.error(what, { description: message });
  };

  const recheck = useMutation({
    mutationFn: (id: string) => recheckBinding<AdminBinding>(id),
    onSuccess: (binding) => {
      refresh();
      if (binding.state === "active") toast.success(`${binding.clickhouseUser} is active`);
      else toast.warning(`${binding.clickhouseUser}: ${bindingStateLabel(binding.state).toLowerCase()}`, { description: binding.reason ?? undefined });
    },
    onError: failed("Couldn't check the link"),
  });

  const confirm = useMutation({
    mutationFn: (id: string) => confirmBinding(id),
    onSuccess: (binding) => {
      refresh();
      toast.success(`Confirmed the link to ${binding.clickhouseUser}`);
    },
    onError: failed("Couldn't confirm the link"),
  });

  const remove = useMutation({
    mutationFn: (id: string) => removeBinding(id),
    onSuccess: () => {
      refresh();
      toast.success("Link removed");
    },
    onError: failed("Couldn't remove the link"),
    onSettled: () => setRemoving(null),
  });

  const bindings = listing.data?.bindings;
  const linkedUserIds = useMemo((): ReadonlySet<string> => new Set((bindings ?? []).map((binding) => binding.userId)), [bindings]);
  const linkedAccountByChUser = useMemo((): ReadonlyMap<string, string> => {
    const map = new Map<string, string>();
    for (const binding of bindings ?? []) map.set(binding.clickhouseUser, accountLabel(binding));
    return map;
  }, [bindings]);

  if (listing.isError) {
    return (
      <div role="alert" className="flex items-center justify-between gap-3 rounded-xs border border-red-200 bg-red-50 px-3 py-2.5 dark:border-red-500/40 dark:bg-red-950/30">
        <p className="flex items-center gap-2 text-[12px] text-red-800 dark:text-red-200">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />
          {errorMessage(listing.error, "Couldn't load this connection's links")}
        </p>
        <Button type="button" variant="outline" onClick={() => void listing.refetch()} className={cn(SECONDARY_BUTTON_CLASS, "h-7 px-2")}>
          <RefreshCw className="h-3 w-3" aria-hidden />
          Try again
        </Button>
      </div>
    );
  }

  if (!listing.data) {
    return (
      <p className="flex items-center gap-2 text-[12px] text-paper-muted">
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
        Loading
      </p>
    );
  }

  const { grants, unbound, readiness } = listing.data;
  const personalBlock = listing.data.personalSupport?.state === "unavailable" ? listing.data.personalSupport.reason : null;
  const rows = listing.data.bindings;
  const working = recheck.isPending || confirm.isPending || remove.isPending;
  const grantScript = grants.join("\n");
  const revokeScript = unbound.map((entry) => entry.revoke).join("\n");

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {personalBlock ? (
        <p role="alert" className="flex items-start gap-2 rounded-xs border border-amber-200 bg-amber-50 px-3 py-2.5 text-[12px] leading-[1.5] text-amber-800 dark:border-amber-500/40 dark:bg-amber-950/30 dark:text-amber-200">
          <AlertTriangle className="mt-[3px] h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>This connection's server cannot be a personal connection, so links here cannot be used until the server is upgraded. {personalBlock}</span>
        </p>
      ) : identityKind(connection.identityMode) !== IDENTITY_MODE_PERSONAL && (
        <p role="note" className="flex items-start gap-2 rounded-xs border border-ink-500 bg-ink-200 px-3 py-2.5 text-[12px] leading-[1.5] text-paper-muted">
          <AlertCircle className="mt-[3px] h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>Links are not in use until this connection is switched to Personal.</span>
        </p>
      )}

      <Section title="Person links">
        <p className={cn(HELP_CLASS, "leading-[1.5]")}>{readinessLine(readiness)}</p>
        {rows.length === 0 ? (
          <p className="rounded-xs border border-ink-500 bg-ink-100 px-3 py-2.5 text-[12px] text-paper-muted">
            No account is linked to a ClickHouse user on this connection yet.
          </p>
        ) : (
          // The table scrolls inside its own box, so a phone never scrolls the page sideways.
          <div className="overflow-x-auto rounded-xs border border-ink-500 bg-ink-100">
            <table className="w-full min-w-[620px] border-collapse text-left">
              <thead>
                <tr className="border-b border-ink-500">
                  {["Account", "ClickHouse user", "State", "Last checked"].map((heading) => (
                    <th key={heading} scope="col" className={cn(LABEL_CLASS, "px-3 py-2 font-normal")}>{heading}</th>
                  ))}
                  <th scope="col" className="px-3 py-2"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-500">
                {rows.map((binding) => (
                  <LinkRow
                    key={binding.id}
                    binding={binding}
                    isYou={viewerId !== null && binding.userId === viewerId}
                    busy={recheck.isPending && recheck.variables === binding.id ? "recheck" : confirm.isPending && confirm.variables === binding.id ? "confirm" : null}
                    disabled={working}
                    onRecheck={() => recheck.mutate(binding.id)}
                    onConfirm={() => confirm.mutate(binding.id)}
                    onRemove={() => setRemoving(binding)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section title="Link a person">
        <AddLinkForm
          connectionId={connectionId}
          linkedUserIds={linkedUserIds}
          linkedAccountByChUser={linkedAccountByChUser}
          onAdded={refresh}
        />
      </Section>

      {grants.length > 0 && (
        <Section title="Send this to your ClickHouse admin">
          <p className={cn(HELP_CLASS, "leading-[1.5]")}>
            Hand this to your ClickHouse administrator. CHouse cannot run it. Once it has run, use Check again on each waiting link.
          </p>
          <div className="flex items-start justify-between gap-2 rounded-xs border border-ink-500 bg-ink-200 px-3 py-2.5">
            <pre className="min-w-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.6] text-paper">{grantScript}</pre>
            <CopyButton text={grantScript} label="Copy" />
          </div>
        </Section>
      )}

      {unbound.length > 0 && (
        <Section title="ClickHouse users without a link">
          <div className="rounded-xs border border-amber-200 bg-amber-50 px-3 py-2.5 dark:border-amber-500/40 dark:bg-amber-950/30">
            <p className="flex items-start gap-2 text-[12px] leading-[1.5] text-amber-800 dark:text-amber-200">
              <AlertTriangle className="mt-[3px] h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>
                This connection may still act as {unbound.length === 1 ? "this ClickHouse user" : "these ClickHouse users"}, although no link uses {unbound.length === 1 ? "it" : "them"}:{" "}
                <span className="break-all font-mono">{unbound.map((entry) => entry.user).join(", ")}</span>. Ask the ClickHouse administrator to revoke what is no longer needed.
              </span>
            </p>
          </div>
          <div className="flex items-start justify-between gap-2 rounded-xs border border-ink-500 bg-ink-200 px-3 py-2.5">
            <pre className="min-w-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.6] text-paper">{revokeScript}</pre>
            <CopyButton text={revokeScript} label="Copy" />
          </div>
        </Section>
      )}

      <ConfirmationDialog
        isOpen={removing !== null}
        onClose={() => setRemoving(null)}
        onConfirm={() => { if (removing) remove.mutate(removing.id); }}
        title="Remove this link?"
        description={
          removing ? (
            <p className="leading-[1.5]">
              <span className="font-medium text-paper">{accountLabel(removing)}</span> can no longer run statements as{" "}
              <span className="font-mono text-paper">{removing.clickhouseUser}</span> on this connection. The ClickHouse user itself is not changed; ask the ClickHouse administrator to revoke its grant.
            </p>
          ) : ""
        }
        confirmText="Remove"
        variant="danger"
        isLoading={remove.isPending}
      />
    </div>
  );
}
