import { compareRoleNumber, roleFaultCaseSchema, type RoleHolder, type RoleReport } from "@cairn/contract/fleet";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { readAnnouncedRole, readClosingGatewayMachine, readMoveRefusal } from "@cairn/contract/host-record";
import type { RoleFaultAskPost, RoleFaultCase } from "./operator-asks.ts";
import { roleFaultAskId } from "./host-ask-id.ts";
import { askDate } from "./role-fault-alerts.ts";

const CERTIFICATE_WAIT_MILLISECONDS = 10 * 60_000;
const RETRY_MILLISECONDS = 60_000;
/** Two names of this length and the words between them fit a title, which takes 120 characters (askLabelField). */
const TITLE_NAME_CHARACTERS = 44;
const FOLLOWED = "followed";
const CASES = roleFaultCaseSchema.options;

type Refusal = NonNullable<RoleReport["refused"]>;

const isSame = (left: RoleHolder, right: RoleHolder) => left.machine === right.machine && left.number === right.number;

type Options = Readonly<{
  asks: Readonly<{
    replaceRoleFaultAsk: (post: RoleFaultAskPost) => string | undefined;
    endRoleFaults: (role: RoleReport["role"], machine: string, faultCase?: RoleFaultCase) => void;
    isRoleFaultOver: (id: string) => boolean;
  }>;
  /** The gateways' machine and number as this host announces them; undefined while it announces none. */
  announced: () => RoleHolder | undefined;
  /** The machine that closes this one's gateways by the host's record; undefined where the record closes nothing, null where the record can't be trusted. */
  closedBy: (nodeId: string, reported: RoleHolder | undefined) => Promise<string | null | undefined>;
  /** The credential a machine is admitted under now, null once it is not, undefined while that can't be told. */
  admission: (nodeId: string) => Readonly<{ owner: string }> | null | undefined;
  nameOf: (nodeId: string) => string;
  onError: (error: Error) => void;
  /** Milliseconds on a monotonic clock. */
  now?: () => number;
  /** Wall time, for the date an ask names. */
  date?: () => Date;
  /** The host's own zone unless a test names one. */
  timeZone?: string;
}>;

/**
 * `closedBy` by the host's record. A host restored from an old copy would close the machine that really runs the
 * gateways, so nothing is judged while any machine, this report included, knows a newer entry or another one of the same number.
 */
export function judgeByHostRecord(statePath: string, environment: ConfigEnvironment, written: () => Promise<void>): Options["closedBy"] {
  return async (nodeId, reported) => {
    // Another machine's newer number may still be on its way to the file that is read next.
    await written();
    if (await readMoveRefusal("gateways", statePath, environment) !== undefined) return null;
    // The report is judged before it is saved, so its own number is counted here.
    if (reported?.number !== undefined && ["newer", "same-number"].includes(compareRoleNumber(await readAnnouncedRole("gateways", environment), reported))) return null;
    return readClosingGatewayMachine(nodeId, environment);
  };
}

/** What a machine reports now, and when it needs work next: never again once its ask is saved or ended. */
type Standing = { readonly key: string; due: number; failure?: string };

/** One operator ask for each case: a machine that did not follow the gateways, offers itself as one, or runs an old one. */
export class GatewayRefusalAlerts {
  private readonly options: Options;
  private readonly standing = new Map<string, Standing>();
  private turn: Promise<void> = Promise.resolve();
  private saidUnjudged: string | undefined;

  public constructor(options: Options) {
    this.options = options;
  }

  public hear(sender: string, reports: readonly RoleReport[]): void {
    const report = reports.find(({ role }) => role === "gateways");
    const admitted = this.options.admission(sender);
    if (admitted === undefined || admitted === null) return;
    this.turn = this.turn.then(() => this.judge(sender, admitted.owner, report))
      .catch((error: unknown) => { this.unjudged(error); });
    if (report === undefined) return;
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
    for (const key of this.standing.keys()) if (this.options.admission(key.split("\0")[0]!) === null) this.standing.delete(key);
  }

  /** Settles once every report heard so far has been judged. */
  public judged(): Promise<void> {
    return this.turn;
  }

  private async judge(sender: string, owner: string, report: RoleReport | undefined): Promise<void> {
    // No `runs`: the machine holds nothing of the gateways.
    const runs = report?.runs;
    // Spares a read of the record at each heartbeat of a machine whose two asks are already ended.
    if (runs === undefined && CASES.every((faultCase) => this.isEnded(sender, faultCase))) return;
    const machine = await this.options.closedBy(sender, report);
    this.saidUnjudged = undefined;
    // The machine may have been removed or joined again while the record was read.
    if (machine === null || this.options.admission(sender)?.owner !== owner) return;
    const offers = runs?.gateway === true;
    const containers = runs?.containers;
    if (machine === undefined || !offers) this.end(sender, "gateway-offer");
    if (machine === undefined || runs === undefined || containers?.length === 0) this.end(sender, "gateway-containers");
    if (machine === undefined) return;
    const { nameOf } = this.options;
    if (offers) this.open(sender, owner, "gateway-offer", machine, `${this.short(sender)} offers itself as the gateway machine`,
      () => `The record names ${nameOf(machine)}; seen since ${askDate(this.options.date?.() ?? new Date(), this.options.timeZone)}.`);
    if (containers?.length) this.open(sender, owner, "gateway-containers", machine, `An old gateway runs on ${this.short(sender)}`,
      () => `${containers.join(", ")} still ${containers.length === 1 ? "runs" : "run"} on ${nameOf(sender)}: run cairn model-gateway stop there.`);
  }

  private unjudged(error: unknown): void {
    const said = error instanceof Error ? error.message : String(error);
    if (said === this.saidUnjudged) return;
    this.saidUnjudged = said;
    this.options.onError(new Error(`Gateway ask not judged: ${said}`));
  }

  private isEnded(sender: string, faultCase: RoleFaultCase): boolean {
    const standing = this.standing.get(`${sender}\0${faultCase}`);
    return standing?.key === FOLLOWED && standing.due === Infinity;
  }

  private end(sender: string, faultCase: RoleFaultCase): void {
    this.settle(`${sender}\0${faultCase}`, FOLLOWED, 0, () => { this.options.asks.endRoleFaults("gateways", sender, faultCase); return undefined; });
  }

  private open(sender: string, owner: string, faultCase: RoleFaultCase, recorded: string, title: string, body: () => string): void {
    const parts = [owner, recorded];
    this.settle(`${sender}\0${faultCase}`, JSON.stringify(parts), 0,
      () => this.post([sender, "gateways", faultCase, ...parts], { machine: sender, owner, faultCase, title, body: body() }));
  }

  /** Does the work for what a machine reports once, or once a minute while it fails. */
  private settle(subject: string, key: string, wait: number, work: () => string | undefined): void {
    const now = (this.options.now ?? (() => performance.now()))();
    let standing = this.standing.get(subject);
    if (standing?.key !== key) this.standing.set(subject, standing = { key, due: now + wait });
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
    this.options.onError(new Error(`Gateway ${subject.includes("\0") ? "" : "refusal "}ask not ${key === FOLLOWED ? "ended" : "posted"}: ${failure}`));
  }

  private ask(sender: string, owner: string, parts: readonly unknown[], known: RoleReport, refused: Refusal): string | undefined {
    return this.post([sender, "gateways", ...parts], { machine: sender, owner,
      title: `${this.short(sender)} didn't follow the gateways to ${this.short(refused.machine)}`, body: this.why(known, refused) });
  }

  private post(parts: readonly unknown[], post: Omit<RoleFaultAskPost, "id" | "role">): string | undefined {
    const { asks } = this.options;
    let id = roleFaultAskId(parts);
    // The same case after it ended is a new one. The operator closing the ask does not end it.
    while (asks.isRoleFaultOver(id)) id = roleFaultAskId([id]);
    return asks.replaceRoleFaultAsk({ ...post, id, role: "gateways" });
  }

  private short(machine: string): string {
    const name = this.options.nameOf(machine);
    return name.length > TITLE_NAME_CHARACTERS ? `${name.slice(0, TITLE_NAME_CHARACTERS - 1)}…` : name;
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
