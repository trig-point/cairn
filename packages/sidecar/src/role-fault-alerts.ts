import { createHash } from "node:crypto";
import type { RoleFaultReply, RoleFaultReport } from "@cairn/contract/fleet";
import type { RoleFaultAsk, RoleFaultAskPost } from "./operator-asks.ts";

type Options = Readonly<{
  /** This machine's own standing, from its host record. */
  host: Readonly<{ nodeId: string; number: number; since: string }>;
  asks: Readonly<{
    postRoleFaultAsk: (post: RoleFaultAskPost) => string | undefined;
    openRoleFaultAsks: () => readonly RoleFaultAsk[];
    withdrawCommandAsk: (id: string) => void;
  }>;
  /** The credential a machine is admitted under now, null once it is not, undefined while that can't be told. */
  admission: (nodeId: string) => Readonly<{ owner: string }> | null | undefined;
  nameOf: (nodeId: string) => string;
  /** The host's own zone unless a test names one. */
  timeZone?: string;
  onError: (error: Error) => void;
}>;

/** A date as an ask's text names it; in the host's own zone without `timeZone`. */
export function askDate(date: Date, timeZone: string | undefined): string {
  return date.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short", timeZone });
}

/** The same ID for the same case, so a repeated report finds the ask that is already there. */
export function roleFaultAskId(parts: readonly unknown[]): string {
  const digest = createHash("sha256").update(JSON.stringify(["role-fault", ...parts])).digest("hex");
  return [digest.slice(0, 8), digest.slice(8, 12), digest.slice(12, 16), digest.slice(16, 20), digest.slice(20, 32)].join("-");
}

/** One operator ask for each machine that stopped as host because this one is. It decides and repairs nothing. */
export class RoleFaultAlerts {
  private readonly options: Options;

  public constructor(options: Options) {
    this.options = options;
  }

  public take(sender: string, report: RoleFaultReport): RoleFaultReply {
    const { host, asks, nameOf } = this.options;
    if (report.role !== "host") return { taken: false, reason: "role-not-handled" };
    if (host.number < report.number) return { taken: false, reason: "older-record" };
    // A higher number followed the machine the report names; the same number under another name did not.
    if (host.number === report.number && host.nodeId !== report.machine) return { taken: false, reason: "not-host" };
    const admitted = this.options.admission(sender);
    if (admitted === undefined || admitted === null) return { taken: false, reason: "not-saved" };
    // The host is part of the case, so a new host raises its own ask.
    const id = roleFaultAskId([sender, report.role, report.at, host.nodeId, host.number]);
    const since = askDate(new Date(host.since), this.options.timeZone);
    const refusal = asks.postRoleFaultAsk({ id, role: "host", machine: sender, owner: admitted.owner, hostNumber: host.number, title: `${nameOf(sender)} stopped as host`,
      body: `${nameOf(host.nodeId)} is host since ${since} (number ${host.number}).` });
    if (refusal !== undefined) {
      this.options.onError(new Error(`Stopped host ask not posted: ${refusal}`));
      return { taken: false, reason: "not-saved" };
    }
    // A disk restored to an earlier stop reports it again, which must not close the later stop's ask.
    if (asks.openRoleFaultAsks().some((ask) => ask.id === id)) this.withdraw((ask) => ask.role === "host" && ask.machine === sender && ask.id !== id);
    return { taken: true, machine: host.nodeId };
  }

  /** Withdraws the ask of a machine that was removed or joined again. */
  public keepAdmitted(): void {
    this.withdrawOrReport((ask) => {
      const admitted = this.options.admission(ask.machine);
      return admitted !== undefined && admitted?.owner !== ask.owner;
    });
  }

  /** Withdraws what was asked under another host number. A machine that is still stopped reports again. */
  public dropEarlierHosts(): void {
    this.withdrawOrReport(({ role, hostNumber }) => role === "host" && hostNumber !== this.options.host.number);
  }

  private withdrawOrReport(over: (ask: RoleFaultAsk) => boolean): void {
    try {
      this.withdraw(over);
    } catch (error: unknown) {
      this.options.onError(new Error("Host or gateway ask not withdrawn", { cause: error }));
    }
  }

  private withdraw(over: (ask: RoleFaultAsk) => boolean): void {
    for (const ask of this.options.asks.openRoleFaultAsks()) if (over(ask)) this.options.asks.withdrawCommandAsk(ask.id);
  }
}

/** Undefined for a sidecar started without a host record, as a test does. */
export function startRoleFaultAlerts({ nodeId, number, since }: Readonly<{ nodeId: string; number: number | undefined; since: string | undefined }>,
  options: Omit<Options, "host">): RoleFaultAlerts | undefined {
  if (number === undefined || since === undefined) return undefined;
  const alerts = new RoleFaultAlerts({ ...options, host: { nodeId, number, since } });
  alerts.dropEarlierHosts();
  alerts.keepAdmitted();
  return alerts;
}
