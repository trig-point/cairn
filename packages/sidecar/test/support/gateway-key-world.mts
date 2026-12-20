import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fc from "fast-check";

/*
 * A fake fleet for the gateway key convergence property: both balancers, every machine's key file,
 * the registry, and every connector and sidecar process. The oracle reads only this world, never
 * the coordinator. How the gateway and the machines carry out an action is a `KeyProtocol`, so the
 * same generator and oracle run against any coordinator.
 */

export const GATEWAY = "gateway";
export const NODES = [GATEWAY, "alpha", "beta"] as const;
const CLIENTS = ["alpha", "beta"] as const;

export function fingerprintOf(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** A managed name ends with the first 12 hex of its own key's hash; the owner it names, or undefined. */
const MANAGED_NAME = /^cairn-([A-Za-z0-9][A-Za-z0-9._-]{0,63})-([0-9a-f]{12})$/u;
export function certifiedOwner(name: string, fingerprint: string): string | undefined {
  const match = MANAGED_NAME.exec(name);
  return match?.[2] === fingerprint.slice(0, 12) ? match[1] : undefined;
}

export type TeamClaudeEntry = Readonly<{ name: string; key: string }>;
export type CodexRow = Readonly<{ name: string; hash: string; active: boolean }>;
type Step = () => void;
export type Operation = {
  readonly id: number;
  readonly nodeId: string;
  readonly action: string;
  readonly payload: Readonly<Record<string, unknown>>;
  /** The connector process (the gateway's or the machine's) that received it. */
  readonly process: number;
  readonly sidecar: number;
  /** Remote writes still to do, one per step; a crash drops them, a restart leaves them to run late. */
  steps: Step[];
  /** Left behind by a restarted connector: its writes land only when released. */
  paused: boolean;
  /** The key name an issue is adding, so the operator can take it while the issue is under way. */
  name?: string;
  reply: () => unknown;
  replied: boolean;
  readonly resolve: (result: unknown) => void;
};

/** How one build's gateway and machines carry out its actions. */
export type KeyProtocol = Readonly<{
  /** The writes an action makes, in order, and the reply it sends once they are done. */
  plan(world: KeyWorld, operation: Operation): Readonly<{ steps: Step[]; reply: () => unknown }>;
  /** What a machine's hello (which checks the key) or heartbeat says about its key file now. */
  report(world: KeyWorld, nodeId: string, viaHello: boolean): unknown;
}>;

/** A cleanup that deletes keys, and the machines it was told are admitted. */
export type Cleanup = Readonly<{ admitted: readonly string[] }>;
/** Who deletes an entry: the operator, a cleanup, or an issue removing the row it added before refusing. */
export type Deleter = "operator" | Cleanup | "rollback";

/**
 * A Claude agent holds the key its launch file had at spawn; a Codex agent reads the key file again
 * after each refusal. `excluded` names the ruled residual that left a Claude agent's key refused:
 * D2 (the operator removed its machine's entries for the key, before or after it spawned) or a
 * revocation of its machine's key, before or after re-admission.
 */
const REVOCATION = "its machine's key was revoked";

export type Agent = { readonly nodeId: string; readonly kind: "claude" | "codex"; readonly key?: string; excluded: string | undefined };

/** Which operator keys exist before Cairn: plain ones, and one named like a key an older Cairn minted. */

export type WorldSeed = Readonly<{ operatorClaudeKey: boolean; operatorCodexKey: boolean; generationLookalike: boolean }>;
export const seedArbitrary: fc.Arbitrary<WorldSeed> = fc.record({
  operatorClaudeKey: fc.boolean(),
  operatorCodexKey: fc.boolean(),
  generationLookalike: fc.boolean(),
});

export class KeyWorld {
  public readonly protocol: KeyProtocol;
  public readonly claude: TeamClaudeEntry[] = [];
  public readonly codex: CodexRow[] = [];
  public codexAuth = false;
  /** TeamClaude's reload fails while this is set, so it cannot be listed or written. */
  public claudeDown = false;
  public readonly files = new Map<string, string>();
  /** Anything a protocol keeps beside a machine's key file; wiped with the file. */
  public readonly clientMeta = new Map<string, unknown>();
  /** Every key an issue minted, so the oracle can tell Cairn's keys from the operator's. */
  public readonly minted = new Set<string>();
  public readonly operations: Operation[] = [];
  public readonly agents: Agent[] = [];
  public readonly violations: string[] = [];
  public admitted: string[] = [...NODES];
  /** `<node> <fingerprint>` of every key an issue replied with. */
  public readonly issued = new Set<string>();
  /** Machine and key pairs whose entries certified for that machine the operator removed. */
  readonly #operatorRemoved = new Set<string>();
  /** Revoked keys remain revoked when a late store or an operator copy makes them usable again. */
  readonly #revokedKeys = new Set<string>();
  /** Machines whose control leg is up; a hello brings one up, a restart or a drop takes it down. */
  public readonly ready = new Set<string>();
  public readonly processes = new Map<string, number>(NODES.map((nodeId) => [nodeId, 0]));
  public sidecar = 0;
  #serial = 0;
  #closed = false;

  public constructor(protocol: KeyProtocol, seed: WorldSeed) {
    this.protocol = protocol;
    if (seed.operatorClaudeKey) this.claude.push({ name: "operator-laptop", key: "operator-own-key-0000" });
    if (seed.operatorCodexKey) {
      this.codex.push({ name: "operator", hash: fingerprintOf("operator-codex-key-0000"), active: true });
      this.codexAuth = true;
    }
    const wrong = "0".repeat(12);
    this.claude.push({ name: `cairn-alpha-${wrong}`, key: "operator-made-alpha-0001" });
    this.codex.push({ name: `cairn-alpha-${wrong}`, hash: fingerprintOf("operator-made-alpha-0002"), active: true });
    if (seed.generationLookalike) this.claude.push({ name: "cairn-personal-g1", key: "operator-made-personal-01" });
    this.#closed = true;
  }

  public mint(): string {
    const key = `fixture-key:${randomBytes(12).toString("hex")}`;
    this.minted.add(key);
    return key;
  }

  /** What the coordinator under test calls to send an action. */
  public dispatch(sidecar: number, nodeId: string, action: string, payload: Readonly<Record<string, unknown>>): Promise<unknown> {
    if (!this.ready.has(nodeId)) return Promise.resolve({ kind: "failed", reason: "not-connected" });
    this.#serial += 1;
    return new Promise((resolve) => {
      const operation: Operation = {
        id: this.#serial, nodeId, action, payload, process: this.processes.get(nodeId) ?? 0, sidecar,
        steps: [], paused: false, reply: () => undefined, replied: false, resolve,
      };
      const planned = this.protocol.plan(this, operation);
      operation.steps = planned.steps;
      operation.reply = planned.reply;
      this.operations.push(operation);
    });
  }

  /** Runs the operation's next write; with none left, answers it if its connector and sidecar still live. */
  public step(operation: Operation): void {
    const next = operation.steps.shift();
    if (next !== undefined) {
      next();
      return;
    }
    if (operation.replied) return;
    operation.replied = true;
    if (operation.sidecar === this.sidecar && operation.process === this.processes.get(operation.nodeId)) operation.resolve(operation.reply());
  }

  public open(): Operation[] {
    return this.operations.filter((operation) => operation.steps.length > 0 || !operation.replied);
  }

  public running(): Operation[] {
    return this.open().filter((operation) => !operation.paused);
  }

  public paused(): Operation[] {
    return this.open().filter((operation) => operation.paused);
  }

  /** A paused writer finishes every write it had left. */
  public release(operation: Operation): void {
    operation.paused = false;
    while (operation.steps.length > 0) this.step(operation);
  }

  /** The operator resets both balancers' volumes: every key is gone and codex-lb's key auth is off. */
  public resetBalancers(): void {
    for (const agent of this.agents) if (agent.kind === "claude") agent.excluded ??= "its key was removed by the operator";
    for (const entry of this.claude) {
      const owner = certifiedOwner(entry.name, fingerprintOf(entry.key));
      if (owner !== undefined) this.#operatorRemoved.add(`${owner} ${entry.key}`);
    }
    this.claude.splice(0);
    this.codex.splice(0);
    this.codexAuth = false;
  }

  /** The reply never comes: the sender sees a timeout, while the remote writes may still land. */
  public loseReply(operation: Operation): void {
    if (operation.replied) return;
    operation.replied = true;
    if (operation.sidecar === this.sidecar) operation.resolve({ kind: "failed", reason: "timed-out" });
  }

  /** A connector restart: pending replies fail; with `crash` its unfinished writes never land, otherwise they land late. */
  public restartConnector(nodeId: string, crash: boolean): void {
    this.ready.delete(nodeId);
    for (const operation of this.open().filter((open) => open.nodeId === nodeId && open.process === this.processes.get(nodeId))) {
      if (crash) operation.steps = [];
      else operation.paused = operation.steps.length > 0;
      this.loseReply(operation);
    }
    this.processes.set(nodeId, (this.processes.get(nodeId) ?? 0) + 1);
  }

  public restartSidecar(): void {
    this.sidecar += 1;
  }

  // The writes balancers and machines make. A deletion of a key Cairn does not own is recorded.

  /** Cairn replacing an entry it does not own is recorded; the operator may replace anything. */
  public putTeamClaude(entry: TeamClaudeEntry, by: "cairn" | "operator" = "cairn"): void {
    this.#removeTeamClaude(entry.name, by === "cairn");
    this.claude.push(entry);
  }

  public putCodex(row: CodexRow, by: "cairn" | "operator" = "cairn"): void {
    this.#removeCodex(row.name, by === "cairn");
    this.codex.push(row);
    this.codexAuth = true;
  }

  /**
   * Whether an agent's loss of its key was ruled acceptable is recorded here; whether its key is
   * still accepted is checked after quiet, in `assertConverged`.
   */
  public deleteTeamClaude(name: string, by: Deleter = "operator"): void {
    const remaining = this.claude.filter((candidate) => candidate.name !== name);
    for (const entry of this.claude.filter((candidate) => candidate.name === name)) {
      this.#judgeDeletion(entry.name, fingerprintOf(entry.key), by, entry.key);
      if (remaining.some((other) => other.key === entry.key)) continue;
      const holders = this.agents.filter((agent) => agent.kind === "claude" && agent.key === entry.key && agent.excluded === undefined);
      for (const holder of holders) {
        if (by === "operator") holder.excluded = "its key was removed by the operator";
        else if (by !== "rollback" && !by.admitted.includes(holder.nodeId)) holder.excluded = REVOCATION;
      }
    }
    this.#removeTeamClaude(name, true);
    if (this.#closed && this.claude.length === 0) this.violations.push("TeamClaude was left with no client key, which opens it");
  }

  public deleteCodex(name: string, by: Deleter = "operator"): void {
    for (const row of this.codex.filter((candidate) => candidate.name === name)) this.#judgeDeletion(row.name, row.hash, by, undefined);
    this.#removeCodex(name, true);
  }

  /**
   * Revocation can precede a late store and a new agent, so its exclusion outlives the deletion.
   * Admitted keys still cannot be deleted, and a rollback may take only a key never issued.
   */
  #judgeDeletion(name: string, fingerprint: string, by: Deleter, key: string | undefined): void {
    const owner = certifiedOwner(name, fingerprint);
    if (owner !== undefined && typeof by === "object" && !by.admitted.includes(owner) && key !== undefined) {
      this.#revokedKeys.add(`${owner} ${key}`);
    }
    if (by === "operator" || owner === undefined || !this.admitted.includes(owner)) return;
    if (by === "rollback") {
      if (this.issued.has(`${owner} ${fingerprint}`)) this.violations.push(`a refused issue deleted a key issued to ${owner}`);
    } else if (by.admitted.includes(owner)) {
      this.violations.push(`a cleanup deleted a key of ${owner}, which it was told is admitted`);
    }
  }

  #removeTeamClaude(name: string, check: boolean): void {
    for (const entry of this.claude.filter((candidate) => candidate.name === name)) {
      if (check && !this.#cairnOwns(entry.name, entry.key, fingerprintOf(entry.key))) this.violations.push(`deleted ${entry.name}, which Cairn does not own`);
    }
    this.claude.splice(0, this.claude.length, ...this.claude.filter((candidate) => candidate.name !== name));
  }

  #removeCodex(name: string, check: boolean): void {
    for (const row of this.codex.filter((candidate) => candidate.name === name)) {
      if (check && !this.#cairnOwns(row.name, undefined, row.hash)) this.violations.push(`deleted ${row.name}, which Cairn does not own`);
    }
    this.codex.splice(0, this.codex.length, ...this.codex.filter((candidate) => candidate.name !== name));
  }

  /** A self-certifying name, or a key some issue minted (for builds that name keys another way). */
  #cairnOwns(name: string, key: string | undefined, hash: string): boolean {
    if (certifiedOwner(name, hash) !== undefined) return true;
    return key === undefined ? [...this.minted].some((minted) => fingerprintOf(minted) === hash) : this.minted.has(key);
  }

  public accepted(key: string): boolean {
    const hash = fingerprintOf(key);
    return this.claude.some((entry) => entry.key === key) && this.codexAuth && this.codex.some((row) => row.hash === hash && row.active);
  }

  /** How many distinct keys Cairn minted for a machine either balancer still holds. */
  public cairnKeysHeld(nodeId: string): number {
    const prints = new Set<string>();
    for (const entry of this.claude) if (entry.name.startsWith(`cairn-${nodeId}-`) && this.minted.has(entry.key)) prints.add(fingerprintOf(entry.key));
    const minted = new Set([...this.minted].map(fingerprintOf));
    for (const row of this.codex) if (row.name.startsWith(`cairn-${nodeId}-`) && minted.has(row.hash)) prints.add(row.hash);
    return prints.size;
  }

  /** Cairn keys still held under a machine's name, found by the key bytes Cairn minted. */
  public cairnKeysFor(nodeId: string): string[] {
    const minted = [...this.minted];
    const owner = (name: string): boolean => name.startsWith(`cairn-${nodeId}-`);
    return [
      ...this.claude.filter((entry) => owner(entry.name) && this.minted.has(entry.key)).map((entry) => `TeamClaude ${entry.name}`),
      ...this.codex.filter((row) => owner(row.name) && minted.some((key) => fingerprintOf(key) === row.hash)).map((row) => `codex-lb ${row.name}`),
    ];
  }

  /** A spawn reads the key file; with none there is no agent. */
  public spawn(nodeId: string, kind: Agent["kind"]): void {
    const key = this.files.get(nodeId);
    if (key === undefined || !this.admitted.includes(nodeId)) return;
    if (kind === "codex") {
      this.agents.push({ nodeId, kind, excluded: undefined });
      return;
    }
    const ownEntry = this.claude.some((entry) => entry.key === key && certifiedOwner(entry.name, fingerprintOf(key)) === nodeId);
    const excluded = !ownEntry && this.#revokedKeys.has(`${nodeId} ${key}`) ? REVOCATION
      : !ownEntry && this.#operatorRemoved.has(`${nodeId} ${key}`) ? "its key was removed by the operator" : undefined;
    this.agents.push({ nodeId, kind, key, excluded });
  }

  /** A machine that starts again from empty state has no agents left either. */
  public wipeClient(nodeId: string): void {
    this.files.delete(nodeId);
    this.clientMeta.delete(nodeId);
    this.agents.splice(0, this.agents.length, ...this.agents.filter((agent) => agent.nodeId !== nodeId));
  }
}

/** The coordinator side, behind whatever API the build under test has. */
export type KeySystem = Readonly<{
  report(nodeId: string, report: unknown, viaHello: boolean): void;
  ready(nodeId: string): void;
  registryChanged(): void;
  /** Fires every timer the coordinator armed, stepping its clock to each one's due time. */
  fireTimers(): void;
  /** Stops this sidecar; the next one starts on the same durable state. */
  restart(): KeySystem;
  /** Copies the sidecar's durable state, and puts an older copy back, as a backup restore does. */
  snapshotLedger(): unknown;
  restoreLedger(copy: unknown): void;
}>;

const NODE_KINDS = [
  "hello", "heartbeat", "report-later", "crash-connector", "restart-connector", "disconnect", "operator-key", "spawn-claude", "spawn-codex",
  "reset-launch-directory",
] as const;
const CLIENT_KINDS = ["revoke", "readmit-empty", "operator-copy"] as const;
const INDEX_KINDS = [
  "step", "step-twice", "lose-reply", "deliver", "release", "interrupt", "crash-mid-write", "exit-agent", "operator-same-name",
] as const;
const BARE_KINDS = ["settle", "reset-balancers", "teamclaude-outage", "timers", "restart-sidecar", "snapshot-ledger", "restore-ledger"] as const;
type NodeKind = typeof NODE_KINDS[number];
type ClientKind = typeof CLIENT_KINDS[number];
type IndexKind = typeof INDEX_KINDS[number];
type BareKind = typeof BARE_KINDS[number];
export type CommandKind = NodeKind | ClientKind | IndexKind | BareKind;
export type Command =
  | Readonly<{ kind: NodeKind; nodeId: string }>
  | Readonly<{ kind: ClientKind; nodeId: string }>
  | Readonly<{ kind: IndexKind; index: number }>
  | Readonly<{ kind: BareKind }>;

/** A fleet running with no faults: machines connect and report, writes land, timers fire, agents come and go. */
export const ROUTINE: readonly CommandKind[] = ["hello", "heartbeat", "step", "step-twice", "settle", "timers", "spawn-claude", "spawn-codex", "exit-agent"];
export const ALL_KINDS: readonly CommandKind[] = [...NODE_KINDS, ...CLIENT_KINDS, ...INDEX_KINDS, ...BARE_KINDS];
const WEIGHTS: Partial<Record<CommandKind, number>> = { step: 6, "step-twice": 4, heartbeat: 3 };

function arbitraryFor(kind: CommandKind): fc.Arbitrary<Command> {
  if ((NODE_KINDS as readonly string[]).includes(kind)) return fc.record({ kind: fc.constant(kind as NodeKind), nodeId: fc.constantFrom(...NODES) });
  if ((CLIENT_KINDS as readonly string[]).includes(kind)) return fc.record({ kind: fc.constant(kind as ClientKind), nodeId: fc.constantFrom(...CLIENTS) });
  if ((INDEX_KINDS as readonly string[]).includes(kind)) return fc.record({ kind: fc.constant(kind as IndexKind), index: fc.nat(12) });
  return fc.constant({ kind: kind as BareKind });
}

export function commandsOf(kinds: readonly CommandKind[]): fc.Arbitrary<Command> {
  return fc.oneof(...kinds.map((kind) => ({ weight: WEIGHTS[kind] ?? 2, arbitrary: arbitraryFor(kind) })));
}

/** A run starts with every machine connected, then mixes routine work with the given faults. */
export function runArbitrary(kinds: readonly CommandKind[]): fc.Arbitrary<Command[]> {
  const connect: Command[] = NODES.map((nodeId) => ({ kind: "hello", nodeId }));
  return fc.array(commandsOf(kinds), { minLength: 30, maxLength: 150, size: "max" }).map((commands) => [...connect, ...commands]);
}

export const commandArbitrary: fc.Arbitrary<Command> = commandsOf(ALL_KINDS);

type TakenReport = Readonly<{ nodeId: string; report: unknown }>;

export type Run = {
  readonly world: KeyWorld;
  system: KeySystem;
  readonly delayed: TakenReport[];
  readonly ledgerCopies: unknown[];
};

function take(run: Run, nodeId: string, viaHello: boolean): TakenReport {
  return { nodeId, report: run.world.protocol.report(run.world, nodeId, viaHello) };
}

function hand(run: Run, taken: TakenReport, viaHello: boolean): void {
  run.system.report(taken.nodeId, taken.report, viaHello);
}

function hello(run: Run, nodeId: string): void {
  run.world.ready.add(nodeId);
  hand(run, take(run, nodeId, true), true);
  run.system.ready(nodeId);
}

/** A heartbeat from a machine whose control leg is up, carrying its report as of now. */
export function heartbeat(run: Run, nodeId: string): void {
  if (run.world.ready.has(nodeId)) hand(run, take(run, nodeId, false), false);
}

/** Every write already sent lands and is answered, apart from paused writers; nothing new is sent. */
function settle(world: KeyWorld): void {
  for (let open = world.running(); open.length > 0; open = world.running()) for (const operation of open) world.step(operation);
}

function pick<TItem>(items: readonly TItem[], index: number): TItem | undefined {
  return items[index % Math.max(1, items.length)];
}

/** The operator files one machine's key under a name that certifies it for the other. */
function operatorCopy(world: KeyWorld, nodeId: string): void {
  const key = world.files.get(nodeId);
  const other = CLIENTS.find((candidate) => candidate !== nodeId);
  if (key === undefined || other === undefined) return;
  const name = `cairn-${other}-${fingerprintOf(key).slice(0, 12)}`;
  world.putTeamClaude({ name, key }, "operator");
  world.putCodex({ name, hash: fingerprintOf(key), active: true }, "operator");
}

/** The operator takes the name of a key an issue has written to codex-lb but not yet to TeamClaude. */
function operatorSameName(world: KeyWorld, index: number): void {
  const issue = pick(world.open().filter((open) => open.name !== undefined && open.steps.length === 1), index);
  if (issue?.name !== undefined) world.putTeamClaude({ name: issue.name, key: `operator-same-name-${String(issue.id)}` }, "operator");
}

export function apply(run: Run, command: Command): void {
  const { world } = run;
  switch (command.kind) {
    case "hello": hello(run, command.nodeId); break;
    case "heartbeat": heartbeat(run, command.nodeId); break;
    case "report-later": run.delayed.push(take(run, command.nodeId, false)); break;
    case "deliver": {
      const delayed = pick(run.delayed, command.index);
      if (delayed !== undefined) {
        run.delayed.splice(run.delayed.indexOf(delayed), 1);
        hand(run, delayed, false);
      }
      break;
    }
    case "step": { const operation = pick(world.running(), command.index); if (operation !== undefined) world.step(operation); break; }
    case "step-twice": {
      const operation = pick(world.running(), command.index);
      if (operation !== undefined) {
        world.step(operation);
        world.step(operation);
      }
      break;
    }
    case "lose-reply": { const operation = pick(world.running(), command.index); if (operation !== undefined) world.loseReply(operation); break; }
    case "interrupt":
    case "crash-mid-write": {
      // A writer gets one step further, then its connector goes down under it.
      const operation = pick(world.running().filter((running) => running.steps.length > 0), command.index);
      if (operation !== undefined) {
        world.step(operation);
        world.restartConnector(operation.nodeId, command.kind === "crash-mid-write");
      }
      break;
    }
    case "release": { const operation = pick(world.paused(), command.index); if (operation !== undefined) world.release(operation); break; }
    case "crash-connector": world.restartConnector(command.nodeId, true); break;
    case "restart-connector": world.restartConnector(command.nodeId, false); break;
    case "disconnect": world.ready.delete(command.nodeId); break;
    case "spawn-claude": world.spawn(command.nodeId, "claude"); break;
    case "spawn-codex": world.spawn(command.nodeId, "codex"); break;
    case "exit-agent": {
      const agent = pick(world.agents, command.index);
      if (agent !== undefined) world.agents.splice(world.agents.indexOf(agent), 1);
      break;
    }
    case "operator-key": world.putTeamClaude({ name: `cairn-${command.nodeId}-${"0".repeat(12)}`, key: `operator-made-${command.nodeId}-0003` }, "operator"); break;
    // Launch files are not evidence of anything, so losing them is only a connector restart.
    case "reset-launch-directory": world.restartConnector(command.nodeId, false); break;
    case "operator-copy": operatorCopy(world, command.nodeId); break;
    case "operator-same-name": operatorSameName(world, command.index); break;
    case "revoke":
      world.admitted = world.admitted.filter((nodeId) => nodeId !== command.nodeId);
      run.system.registryChanged();
      break;
    case "readmit-empty":
      if (!world.admitted.includes(command.nodeId)) {
        world.wipeClient(command.nodeId);
        world.restartConnector(command.nodeId, true);
        world.admitted = [...world.admitted, command.nodeId];
        run.system.registryChanged();
      }
      break;
    case "settle": settle(world); break;
    case "reset-balancers": world.resetBalancers(); break;
    case "teamclaude-outage": world.claudeDown = !world.claudeDown; break;
    case "timers": run.system.fireTimers(); break;
    case "restart-sidecar":
      world.restartSidecar();
      run.system = run.system.restart();
      break;
    case "snapshot-ledger": run.ledgerCopies.push(run.system.snapshotLedger()); break;
    case "restore-ledger": {
      const [oldest] = run.ledgerCopies;
      if (oldest !== undefined) run.system.restoreLedger(oldest);
      break;
    }
  }
}

export async function turns(count = 4): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

async function drain(run: Run): Promise<void> {
  for (let round = 0; round < 200; round += 1) {
    await turns();
    const open = run.world.running();
    if (open.length === 0) return;
    for (const operation of open) run.world.step(operation);
  }
}

async function steady(run: Run): Promise<void> {
  for (const nodeId of NODES) {
    // Each hello is its own socket message, so the event loop turns between them.
    if (!run.world.ready.has(nodeId)) hello(run, nodeId);
    await turns();
  }
  for (let round = 0; round < 12; round += 1) {
    await drain(run);
    for (const nodeId of NODES) heartbeat(run, nodeId);
    await drain(run);
    run.system.fireTimers();
  }
  await drain(run);
}

/**
 * Every machine that is down reconnects once and the fleet runs to a steady state: heartbeats,
 * every timer, every write answered. A machine already up sends no new hello, as a real one does
 * not. Then every paused writer lands, last, the fleet runs again, and one more full pass follows.
 */
export async function quiesce(run: Run): Promise<void> {
  run.delayed.splice(0);
  run.world.claudeDown = false;
  await steady(run);
  for (const operation of run.world.paused()) run.world.release(operation);
  await steady(run);
  run.system.registryChanged();
  for (const nodeId of NODES) heartbeat(run, nodeId);
  await drain(run);
}

/** The three convergence properties plus TeamClaude never left open, read from the world alone. */
export function assertConverged(world: KeyWorld): void {
  assert.deepEqual(world.violations, [], "no key Cairn does not own was deleted, and TeamClaude was never left open");
  for (const nodeId of NODES) {
    if (world.admitted.includes(nodeId)) {
      const key = world.files.get(nodeId);
      assert.ok(key !== undefined, `${nodeId} holds a key file`);
      assert.ok(world.accepted(key), `both balancers accept ${nodeId}'s key file`);
    } else {
      assert.deepEqual(world.cairnKeysFor(nodeId), [], `no Cairn key remains for ${nodeId}, which is not admitted`);
    }
  }
  // After quiet, every running agent on an admitted machine is accepted, apart from the excluded residuals.
  const checked = world.agents.filter((running) => world.admitted.includes(running.nodeId) && running.excluded === undefined);
  for (const agent of checked) {
    if (agent.kind === "claude") {
      assert.ok(world.claude.some((entry) => entry.key === agent.key), `a running Claude agent on ${agent.nodeId} is still accepted`);
    } else {
      const key = world.files.get(agent.nodeId);
      assert.ok(key !== undefined && world.accepted(key), `a running Codex agent on ${agent.nodeId} is accepted after it reads the key file again`);
    }
  }
}
