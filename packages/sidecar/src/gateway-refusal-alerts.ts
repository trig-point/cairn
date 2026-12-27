import type { RoleHolder, RoleReport } from "@cairn/contract/fleet";
import type { RoleFaultAskPost } from "./operator-asks.ts";
import { roleFaultAskId } from "./role-fault-alerts.ts";

const CERTIFICATE_WAIT_MILLISECONDS = 10 * 60_000;
const RETRY_MILLISECONDS = 60_000;
/** Two names of this length and the words between them fit a title, which takes 120 characters (askLabelField). */
const TITLE_NAME_CHARACTERS = 44;
const FOLLOWED = "followed";

type Refusal = NonNullable<RoleReport["refused"]>;

const isSame = (left: RoleHolder, right: RoleHolder) => left.machine === right.machine && left.number === right.number;

type Options = Readonly<{
  asks: Readonly<{
    replaceRoleFaultAsk: (post: RoleFaultAskPost) => string | undefined;
    endRoleFaults: (role: RoleReport["role"], machine: string) => void;
    isRoleFaultOver: (id: string) => boolean;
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

/** What a machine reports now, and when it needs work next: never again once its ask is saved or ended. */
type Standing = { readonly key: string; due: number; failure?: string };

/** One operator ask for each machine that did not follow the gateways to where the host's record says they are. */
export class GatewayRefusalAlerts {
  private readonly options: Options;
  private readonly standing = new Map<string, Standing>();

  public constructor(options: Options) {
    this.options = options;
  }

  public hear(sender: string, reports: readonly RoleReport[]): void {
    const report = reports.find(({ role }) => role === "gateways");
    const admitted = this.options.admission(sender);
    if (report === undefined || admitted === undefined || admitted === null) return;
    const { refused } = report;
    const standing = this.standing.get(sender);
    if (refused === undefined && standing?.key === FOLLOWED && standing.due === Infinity) return;
    const announced = this.options.announced();
    if (announced === undefined) return;
    // A machine that names what is announced has followed, even if it can't save a new certificate.
    if (isSame(report, announced)) this.settle(sender, FOLLOWED, 0, () => { this.options.asks.endRoleFaults("gateways", sender); return undefined; });
    // A refusal of anything else is about an earlier move.
    else if (refused !== undefined && isSame(refused, announced)) {
      const parts = [admitted.owner, refused.machine, refused.number, refused.reason];
      // A move sends its certificate shortly after, so a missing one is no alarm at first.
      this.settle(sender, JSON.stringify(parts), refused.reason === "no-certificate" ? CERTIFICATE_WAIT_MILLISECONDS : 0,
        () => this.ask(sender, admitted.owner, parts, report, refused));
    }
  }

  /** Forgets a machine that was removed, so its refusal asks again if it comes back. */
  public keepAdmitted(): void {
    for (const sender of this.standing.keys()) if (this.options.admission(sender) === null) this.standing.delete(sender);
  }

  /** Does the work for what a machine reports once, or once a minute while it fails. */
  private settle(sender: string, key: string, wait: number, work: () => string | undefined): void {
    const now = (this.options.now ?? (() => performance.now()))();
    let standing = this.standing.get(sender);
    if (standing?.key !== key) this.standing.set(sender, standing = { key, due: now + wait });
    if (now < standing.due) return;
    let failure: string | undefined;
    try {
      failure = work();
    } catch (error: unknown) {
      failure = error instanceof Error ? error.message : String(error);
    }
    standing.due = failure === undefined ? Infinity : now + RETRY_MILLISECONDS;
    if (failure === undefined || failure === standing.failure) return;
    standing.failure = failure;
    this.options.onError(new Error(`Gateway refusal ask not ${key === FOLLOWED ? "ended" : "posted"}: ${failure}`));
  }

  private ask(sender: string, owner: string, parts: readonly unknown[], known: RoleReport, refused: Refusal): string | undefined {
    const { asks, nameOf } = this.options;
    let id = roleFaultAskId([sender, "gateways", ...parts]);
    // The same refusal after it ended is a new case. The operator closing the ask does not end it.
    while (asks.isRoleFaultOver(id)) id = roleFaultAskId([id]);
    const short = (machine: string) => {
      const name = nameOf(machine);
      return name.length > TITLE_NAME_CHARACTERS ? `${name.slice(0, TITLE_NAME_CHARACTERS - 1)}…` : name;
    };
    return asks.replaceRoleFaultAsk({ id, role: "gateways", machine: sender, owner,
      title: `${short(sender)} didn't follow the gateways to ${short(refused.machine)}`, body: this.why(known, refused) });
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
}
