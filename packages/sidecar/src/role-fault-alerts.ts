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

/** The same for every report of one stop to one host, so a repeat finds the ask and a new host raises its own. */
function caseId(sender: string, { role, at }: RoleFaultReport, { nodeId, number }: Options["host"]): string {
  const digest = createHash("sha256").update(JSON.stringify(["role-fault", sender, role, at, nodeId, number])).digest("hex");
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
    const id = caseId(sender, report, host);
    const since = new Date(host.since).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
      timeZoneName: "short", timeZone: this.options.timeZone });
    const refusal = asks.postRoleFaultAsk({ id, machine: sender, owner: admitted.owner, title: `${nameOf(sender)} stopped as host`,
      body: `${nameOf(host.nodeId)} is host since ${since} (number ${host.number}).` });
    if (refusal !== undefined) {
      this.options.onError(new Error(`Stopped host ask not posted: ${refusal}`));
      return { taken: false, reason: "not-saved" };
    }
    // A disk restored to an earlier stop reports that one again, which must not close the ask of the later one.
    if (asks.openRoleFaultAsks().some((ask) => ask.id === id)) this.withdraw((ask) => ask.machine === sender && ask.id !== id);
    return { taken: true, machine: host.nodeId };
  }

  /** Withdraws the ask of a machine that was removed or joined again. */
  public keepAdmitted(): void {
    this.withdrawOrReport((ask) => {
      const admitted = this.options.admission(ask.machine);
      return admitted !== undefined && admitted?.owner !== ask.owner;
    });
  }

  /** Withdraws what was asked before this machine became host. A machine that is still stopped reports again. */
  public dropEarlierHosts(): void {
    const since = Date.parse(this.options.host.since);
    this.withdrawOrReport(({ createdAt }) => Date.parse(createdAt) < since);
  }

  private withdrawOrReport(over: (ask: RoleFaultAsk) => boolean): void {
    try {
      this.withdraw(over);
    } catch (error: unknown) {
      this.options.onError(new Error("Stopped host ask not withdrawn", { cause: error }));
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
