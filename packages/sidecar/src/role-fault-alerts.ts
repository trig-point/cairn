import { createHash } from "node:crypto";
import type { RoleFaultReply, RoleFaultReport } from "@cairn/contract/fleet";
import type { operatorAskDisposition, RoleFaultAsk } from "./operator-asks.ts";

type Options = Readonly<{
  /** This machine's own standing, from its host record. */
  host: Readonly<{ nodeId: string; number: number; since: string }>;
  asks: Readonly<{
    postRoleFaultAsk: ReturnType<typeof operatorAskDisposition>["postRoleFaultAsk"];
    openRoleFaultAsks: () => readonly RoleFaultAsk[];
    withdrawCommandAsk: (id: string) => void;
  }>;
  /** Names the credential a machine is admitted under now; undefined once it is not. */
  owner: (nodeId: string) => string | undefined;
  nameOf: (nodeId: string) => string;
  /** The host's own zone unless a test names one. */
  timeZone?: string;
  onError: (error: Error) => void;
}>;

/** The same for every report of one case, so a repeat finds the ask that is already there. */
function caseId(sender: string, { role, machine, number, at }: RoleFaultReport): string {
  const digest = createHash("sha256").update(JSON.stringify(["role-fault", sender, role, machine, number, at])).digest("hex");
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
    const id = caseId(sender, report);
    if (report.state === "ended") {
      this.withdraw((ask) => ask.id === id);
      return { taken: true };
    }
    if (report.machine !== host.nodeId) return { taken: false, reason: "not-host" };
    if (host.number < report.number) return { taken: false, reason: "older-record" };
    const owner = this.options.owner(sender);
    if (owner === undefined) return { taken: false, reason: "not-saved" };
    const since = new Date(host.since).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
      timeZoneName: "short", timeZone: this.options.timeZone });
    const posted = asks.postRoleFaultAsk({ id, machine: sender, owner, title: `${nameOf(sender)} stopped as host`,
      body: `${nameOf(host.nodeId)} is host since ${since} (number ${host.number}).` });
    if (typeof posted === "object") {
      this.options.onError(new Error(`Stopped host ask not posted: ${posted.refusal}`));
      return { taken: false, reason: "not-saved" };
    }
    // A repeat of an older case must not close the ask of a newer one.
    if (posted === "posted") this.withdraw((ask) => ask.machine === sender && ask.id !== id);
    return { taken: true };
  }

  /** Withdraws the ask of a machine that was removed or joined again: its old case can't report its own end. */
  public keepAdmitted(): void {
    try {
      this.withdraw((ask) => this.options.owner(ask.machine) !== ask.owner);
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
  alerts.keepAdmitted();
  return alerts;
}
