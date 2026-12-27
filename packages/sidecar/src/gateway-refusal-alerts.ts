import type { RoleHolder, RoleReport } from "@cairn/contract/fleet";
import type { RoleFaultAsk, RoleFaultAskPost } from "./operator-asks.ts";
import { roleFaultAskId } from "./role-fault-alerts.ts";

const CERTIFICATE_WAIT_MILLISECONDS = 10 * 60_000;

type Refusal = NonNullable<RoleReport["refused"]>;

type Options = Readonly<{
  asks: Readonly<{
    postRoleFaultAsk: (post: RoleFaultAskPost) => string | undefined;
    openRoleFaultAsks: () => readonly RoleFaultAsk[];
    endRoleFaults: (role: RoleReport["role"], machine: string) => void;
    isRoleFaultOver: (id: string) => boolean;
    withdrawCommandAsk: (id: string) => void;
  }>;
  /** The gateways' machine and number as this host announces them; undefined while it announces none. */
  announced: () => RoleHolder | undefined;
  /** The credential a machine is admitted under now, null once it is not, undefined while that can't be told. */
  admission: (nodeId: string) => Readonly<{ owner: string }> | null | undefined;
  nameOf: (nodeId: string) => string;
  onError: (error: Error) => void;
  /** Milliseconds on a monotonic clock. */
  now?: () => number;
}>;

/** What a machine refuses now. `asked` is set once its ask is saved; `failure` is the last reason it wasn't. */
type Standing = { readonly key: string; readonly since: number; asked: boolean; failure?: string };

/** One operator ask for each machine that did not follow the gateways to where the host's record says they are. */
export class GatewayRefusalAlerts {
  private readonly options: Options;
  private readonly standing = new Map<string, Standing>();
  /** The machines known to have no open ask here, so their reports skip the store lookup. */
  private readonly settled = new Set<string>();

  public constructor(options: Options) {
    this.options = options;
  }

  public hear(sender: string, reports: readonly RoleReport[]): void {
    const report = reports.find(({ role }) => role === "gateways");
    const admitted = this.options.admission(sender);
    if (report === undefined || admitted === undefined || admitted === null) return;
    if (report.refused === undefined) this.hearKnown(sender, report);
    else this.hearRefusal(sender, admitted.owner, report, report.refused);
  }

  /** A greeting carries no refusal either, so only a machine that names what is announced has followed. */
  private hearKnown(sender: string, { machine, number }: RoleReport): void {
    if (this.settled.has(sender)) return;
    const announced = this.options.announced();
    if (announced?.machine !== machine || announced.number !== number) return;
    try {
      this.options.asks.endRoleFaults("gateways", sender);
      this.standing.delete(sender);
      this.settled.add(sender);
    } catch (error: unknown) {
      this.options.onError(new Error("Gateway refusal ask not ended", { cause: error }));
    }
  }

  private hearRefusal(sender: string, owner: string, known: RoleReport, refused: Refusal): void {
    const now = (this.options.now ?? (() => performance.now()))();
    const key = JSON.stringify([owner, refused.machine, refused.number, refused.reason]);
    let standing = this.standing.get(sender);
    if (standing?.key !== key) this.standing.set(sender, standing = { key, since: now, asked: false });
    this.settled.delete(sender);
    // A move sends its certificate shortly after, so a missing one is no alarm at first.
    if (standing.asked || refused.reason === "no-certificate" && now - standing.since < CERTIFICATE_WAIT_MILLISECONDS) return;
    const failure = this.ask(sender, owner, known, refused);
    standing.asked = failure === undefined;
    if (failure !== undefined && failure !== standing.failure) this.options.onError(new Error(`Gateway refusal ask not posted: ${failure}`));
    if (failure !== undefined) standing.failure = failure;
  }

  private ask(sender: string, owner: string, known: RoleReport, refused: Refusal): string | undefined {
    const { asks, nameOf } = this.options;
    try {
      let id = roleFaultAskId([sender, "gateways", owner, refused.machine, refused.number, refused.reason]);
      // The same refusal after it ended is a new case. The operator closing the ask does not end it.
      while (asks.isRoleFaultOver(id)) id = roleFaultAskId([id]);
      const refusal = asks.postRoleFaultAsk({ id, role: "gateways", machine: sender, owner,
        title: `${nameOf(sender)} didn't follow the gateways to ${nameOf(refused.machine)}`, body: this.why(known, refused) });
      if (refusal === undefined) this.withdraw(sender, id);
      return refusal;
    } catch (error: unknown) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  private why(known: RoleReport, refused: Refusal): string {
    const named = ({ machine, number }: RoleHolder) => `${this.options.nameOf(machine)} (${number === undefined ? "no number" : `number ${number}`})`;
    switch (refused.reason) {
      case "older": return `It already follows ${named(known)}, newer than ${named(refused)}.`;
      case "same-number": return `It follows ${named(known)}, which has the same number.`;
      case "no-certificate": return "The new gateway's certificate is still missing after 10 minutes.";
      case "relay-address": return "The relay address changed. Rerun its install.";
      case "not-saved": return "It couldn't save the change. Its connector log says why.";
    }
  }

  private withdraw(sender: string, except: string): void {
    for (const { id, role, machine } of this.options.asks.openRoleFaultAsks()) {
      if (role === "gateways" && machine === sender && id !== except) this.options.asks.withdrawCommandAsk(id);
    }
  }
}
