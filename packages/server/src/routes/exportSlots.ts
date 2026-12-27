/**
 * How many whole-result downloads (`POST /query/export`) may run at once. A
 * download holds a ClickHouse query and a streamed response open for up to
 * `EXPORT_MAX_SECONDS`, so without a bound one account, or a script holding its
 * token, could keep as many of both open as it cared to start.
 *
 * The count lives in this process: with several replicas each pod allows this
 * many, so the bound across a deployment is these numbers times the pod count.
 * It is a guard for one server's memory and sockets, not a quota.
 */

export const EXPORTS_PER_ACCOUNT = 2;
/** For every account together, on this pod. */
export const EXPORTS_PER_POD = 8;

export type ExportRefusal = "account" | "pod";

export class ExportSlots {
  private readonly byAccount = new Map<string, number>();
  private total = 0;

  constructor(
    private readonly perAccount: number = EXPORTS_PER_ACCOUNT,
    private readonly perPod: number = EXPORTS_PER_POD,
  ) {}

  /**
   * Take a slot for an account. Returns the function that gives it back, which
   * does so once however often it is called, or which bound refused it.
   */
  acquire(accountId: string): (() => void) | ExportRefusal {
    const held = this.byAccount.get(accountId) ?? 0;
    if (held >= this.perAccount) return "account";
    if (this.total >= this.perPod) return "pod";
    this.byAccount.set(accountId, held + 1);
    this.total += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const now = (this.byAccount.get(accountId) ?? 1) - 1;
      if (now <= 0) this.byAccount.delete(accountId);
      else this.byAccount.set(accountId, now);
      this.total -= 1;
    };
  }

  /** Downloads running now, for one account or for all. */
  running(accountId?: string): number {
    return accountId === undefined ? this.total : this.byAccount.get(accountId) ?? 0;
  }
}

/** The slots of this process. */
export const exportSlots = new ExportSlots();

/** What a person is told when a download is refused for want of a slot. */
export function exportRefusalMessage(refusal: ExportRefusal): string {
  return refusal === "account"
    ? `You already have ${EXPORTS_PER_ACCOUNT} whole-result downloads running. Wait for one to finish, or cancel it, then try again.`
    : "The server is running as many whole-result downloads as it allows at once. Try again in a moment.";
}
