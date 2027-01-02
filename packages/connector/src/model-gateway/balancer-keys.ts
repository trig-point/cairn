import { createHash } from "node:crypto";
import { MODEL_BALANCER_IDS, type ModelBalancerId } from "@cairn/contract/config";
import { ConfigPublicationError } from "@cairn/contract/config-writer";
import {
  GATEWAY_KEY_PLACEHOLDER_PREFIX,
  MODEL_GATEWAY_CONTAINER_NAMES,
  MODEL_GATEWAY_VOLUME_NAMES,
  gatewayKeyName,
  gatewayMoveOpen,
  isAcceptedGatewayImage,
  isGatewayKeyFingerprint,
  isGatewayKeyNodeId,
  managedGatewayKeyOwner,
  type GatewayBalancerListing,
  type GatewayKeyRemoval,
  type GatewayKeysReconcileActionResult,
} from "@cairn/contract/fleet";
import type { UplinkRefusalCode } from "@cairn/contract/fleet";
import type { RelayClock } from "@cairn/model-relay";
import { withWindowsScriptSignal } from "@cairn/host-service";
import { generatedGatewayKey, GENERATED_GATEWAY_KEY_PATTERN } from "./client-key.ts";
import { systemKeyAcceptanceProbes, systemKeyVerdictProbes, type KeyAcceptanceProbes, type KeyVerdict, type KeyVerdictProbes } from "./acceptance.ts";
import type { DockerRunner } from "./docker-exec.ts";
import type { FindGemini, GeminiInstall } from "./gemini-keys.ts";
import { GatewayKeyRecords, type GatewayKeyRecord, type GatewayKeyRecordOptions } from "./key-records.ts";
import { CODEX_LB_KEYS_SCRIPT } from "./scripts/codex-lb-keys.ts";
import { TEAMCLAUDE_KEYS_SCRIPT } from "./scripts/teamclaude-keys.ts";

type Balancer = "claude" | "codex";

export type GatewayKeyActionDeadline = Readonly<{ remainingMs(): number; replyExpired(): boolean }>;
type GatewayKeyRefusal = Extract<UplinkRefusalCode, `gateway-${string}` | "not-gateway">;

export type BalancerKeyOutcome<TValue> =
  | Readonly<{ kind: "ok"; value: TValue }>
  | Readonly<{ kind: "refused"; code: GatewayKeyRefusal; publication?: ConfigPublicationError }>;

export type BalancerKeyAdminOptions = Readonly<{
  docker: DockerRunner;
  /** The balancers this gateway serves, by their loopback host port. */
  ports: Partial<Record<Balancer, number>>;
  clock: RelayClock;
  containers?: Readonly<Record<Balancer, string>>;
  /** The codex-lb image ID the gateway's owner named, accepted beside the pin. */
  codexImage?: string;
  probes?: KeyAcceptanceProbes;
  acceptancePollMilliseconds?: number;
  generateKey?: () => string;
  keyRecords?: GatewayKeyRecordOptions;
  rejectionProbes?: Partial<KeyVerdictProbes>;
  findGemini?: FindGemini;
  onDiagnostic?: (message: string) => void;
  confirmationTime?: () => string;
}>;

const TEAMCLAUDE_CONFIG_MODULE = "/app/src/config.js";
const TEAMCLAUDE_CONFIG_PATH = "/data/teamclaude.json";
const TEAMCLAUDE_RELOAD_URL = "http://127.0.0.1:3456/teamclaude/reload";
/** The whole of one issue or cleanup, inside the sidecar's 50 s action deadline. */
export const KEY_ACTION_BUDGET_MILLISECONDS = 45_000;
const INSPECT_CAP_MILLISECONDS = 5_000;
const SCRIPT_CAP_MILLISECONDS = 10_000;
const ACCEPTANCE_CAP_MILLISECONDS = 20_000;
const PROBE_CAP_MILLISECONDS = 5_000;
const POOL_QUOTA_CAP_MILLISECONDS = 5_000;
const GEMINI_ISSUE_CAP_MILLISECONDS = 10_000;
const GEMINI_RECONCILE_CAP_MILLISECONDS = 4_000;
const DEFAULT_ACCEPTANCE_POLL_MILLISECONDS = 500;
// Leave time for the Gemini store after probing the legacy gateways.
const SWEEP_GEMINI_RESERVE_MILLISECONDS = 5_000;
// The owner recorded for a generated key that only CLIProxyAPI still holds.
const UNRECORDED_OWNER = "earlier-install";
const GENERATED_KEY = new RegExp(`^(?:${GENERATED_GATEWAY_KEY_PATTERN.source})$`);
const DOCKER_MISSING_EXIT = 127;
const DOCKER_KILLED_EXIT = 124;
// codex-lb first: it refuses a name that does not certify its key before TeamClaude is written.
const ISSUE_ORDER: readonly Balancer[] = ["codex", "claude"];

type ContainerIds = Readonly<Partial<Record<Balancer, string>>>;
type ListedEntry = Readonly<{ name: string; fingerprint: string; accepted: boolean }>;
type Listing = Readonly<{ available: true; entries: readonly ListedEntry[] }> | Readonly<{ available: false }>;
type KeyTarget = Pick<GatewayKeyRecord, "nodeId" | "fingerprint">;
type IssueMaterial = Readonly<{ key: string; reused: boolean; pending?: GatewayKeyRecord; previous?: readonly KeyTarget[] }>;
type ReconcileStores = {
  ids: Partial<Record<Balancer, string>>;
  listings: Partial<Record<ModelBalancerId, Listing>>;
  result: Partial<Record<ModelBalancerId, GatewayBalancerListing>>;
};
type CleanupEvidence = Readonly<{
  former: readonly GatewayKeyRecord[];
  targets: readonly KeyTarget[];
  confirmations: Map<GatewayKeyRecord, ModelBalancerId[]>;
}>;
type RemovalProof = CleanupEvidence & Readonly<{
  balancer: ModelBalancerId;
  reappeared: ReadonlySet<GatewayKeyRecord>;
  reject: (key: string) => Promise<KeyVerdict>;
  foreign?: readonly string[];
}>;
type RemovalContext = CleanupEvidence & Readonly<{
  balancer: Balancer; ids: ContainerIds; budget: Budget; listings: ReconcileStores["listings"];
  reappeared: Set<GatewayKeyRecord>;
}>;

/** What one take-over keeps between its passes: a key refused once is not asked again. */
type Sweep = { readonly remote: boolean; readonly refused: Set<string>; readonly geminiCapMilliseconds: number; geminiUnread: boolean };
/** A balancer's entries that are not Cairn's. `keyless` means it lets requests in without a key. */
export type HandMadeKeys = Readonly<{ names: readonly string[]; unnamed: number; keyless: boolean; cairn: readonly string[] }>;
export type MachineKeySweep = Readonly<{
  passes: readonly BalancerKeyOutcome<GatewayKeysReconcileActionResult>[];
  expiredAt?: ModelBalancerId;
  inventory: Readonly<Partial<Record<ModelBalancerId, "absent" | "gateway-volume-without-container" | "gateway-volumes-unreadable"
    | "gateway-containers-unreadable" | "gateway-transition-container-present">>>;
  left: Readonly<Partial<Record<Balancer, HandMadeKeys | undefined>>>;
}>;

/** Time left for one action; each step takes at most its own cap and never more than what remains. */
class Budget {
  readonly #clock: RelayClock;
  readonly #deadline: number;

  public constructor(clock: RelayClock, total: number) {
    this.#clock = clock;
    this.#deadline = clock.now() + total;
  }

  public async run<Value>(work: (signal: AbortSignal) => Promise<Value>): Promise<Value> {
    const remaining = Math.floor(this.allow(Infinity));
    if (remaining <= 0) throw new Error("Gateway key action timed out.");
    const controller = new AbortController();
    const expired = Promise.withResolvers<never>();
    const timer = this.#clock.setTimeout(() => {
      controller.abort();
      expired.reject(new Error("Gateway key action timed out."));
    }, remaining);
    try { return await Promise.race([work(controller.signal), expired.promise]); }
    finally { this.#clock.clearTimeout(timer); }
  }

  public allow(cap: number): number {
    return Math.min(cap, this.#deadline - this.#clock.now());
  }
}

/**
 * Legacy issuance keeps admitted machines' previous keys. Gemini replaces the machine's previous
 * entry in one write when the member reports adopting a new key. Each write targets a verified
 * container ID so a replacement under the same name fails closed.
 * Key values travel through stdin or the member delivery action.
 */
export class BalancerKeyAdmin {
  readonly #options: BalancerKeyAdminOptions;
  readonly #containers: Readonly<Record<Balancer, string>>;
  readonly #pinnedIds: Partial<Record<Balancer, string>> = {};
  #queue: Promise<unknown> = Promise.resolve();
  #geminiQueue: Promise<unknown> = Promise.resolve();
  #geminiJobs = 0;
  #geminiWrite: Promise<unknown> | undefined;
  #recordWrite: Promise<void> | undefined;
  #stopped = false;
  /** The TeamClaude container whose last listing found no pool-quota marker. */
  #poolQuotaUnmarked: string | undefined;
  #poolQuotaFailing = false;
  readonly #waiting = new Set<() => void>();

  public constructor(options: BalancerKeyAdminOptions) {
    this.#options = options;
    this.#containers = options.containers ?? MODEL_GATEWAY_CONTAINER_NAMES;
  }

  /** Reuses an unadopted issue or adds a legacy key. Gemini enrollment replaces the prior entry. */
  public async issue(nodeId: string, inUseFingerprint?: string, deadline?: GatewayKeyActionDeadline, only?: "gemini"): Promise<BalancerKeyOutcome<string>> {
    if (!isGatewayKeyNodeId(nodeId)) return refused("not-gateway");
    if (only === "gemini" || this.#served().length === 0) {
      return await this.#serially(budget => this.#issueGemini(nodeId, inUseFingerprint, budget, deadline), deadline, true);
    }
    return await this.#serially(budget => this.#issue(nodeId, budget, inUseFingerprint), deadline);
  }

  /** Deletes non-admitted machines' managed keys; store absence and live rejection are separate observations. */
  public async reconcile(admitted: readonly string[], ownNodeId: string, generation?: number, deadline?: GatewayKeyActionDeadline): Promise<BalancerKeyOutcome<GatewayKeysReconcileActionResult>> {
    return await this.#serially(async budget => {
      this.#poolQuotaUnmarked = undefined;
      const outcome = await this.#reconcile(admitted, ownNodeId, budget, generation);
      // After the listing and inside this action, so the listing never depends on it and a move still waits for it.
      await this.#markPoolQuota(budget);
      return outcome;
    }, deadline);
  }

  /**
   * Deletes the key of every machine, this one included, in passes for as long as one makes progress.
   * Only a take-over before the connector starts may call this.
   */
  public async removeAllMachineKeys(limitMilliseconds: number, remote: boolean): Promise<MachineKeySweep> {
    const limit = new Budget(this.#options.clock, limitMilliseconds);
    const deadline = { remainingMs: () => limit.allow(Infinity), replyExpired: () => false };
    const sweep: Sweep = { remote, refused: new Set(), geminiCapMilliseconds: ACCEPTANCE_CAP_MILLISECONDS, geminiUnread: false };
    const passes: BalancerKeyOutcome<GatewayKeysReconcileActionResult>[] = [];
    const gone = new Set<string>();
    for (let progressed = true; progressed && limit.allow(Infinity) > 0;) {
      const before = gone.size + sweep.refused.size;
      sweep.geminiUnread = false;
      const pass = await this.#serially(budget => this.#retainedReconcile([], 1, budget, sweep), deadline);
      passes.push(pass);
      if (pass.kind !== "ok") break;
      const open = noteRemovals(pass.value, gone) || sweep.geminiUnread;
      progressed = open && gone.size + sweep.refused.size > before;
    }
    const left: Partial<Record<Balancer, HandMadeKeys | undefined>> = {};
    const served = this.#served();
    for (const balancer of served) {
      const read = await this.#serially(budget => this.#handMade(balancer, budget), deadline);
      left[balancer] = read.kind === "ok" ? read.value : undefined;
    }
    const last = passes.at(-1);
    const unchecked = MODEL_BALANCER_IDS.filter(balancer => balancer === "gemini"
      ? last?.kind === "ok" && last.value.expected !== undefined && !last.value.expected.includes("gemini")
      : this.#options.ports[balancer] === undefined);
    const inventory = await this.#uncheckedInventory(unchecked, limit);
    const expiredAt = limit.allow(Infinity) <= 0 ? unchecked.at(-1) ?? served.at(-1) ?? "gemini" : undefined;
    return { passes, left, inventory, ...(expiredAt === undefined ? {} : { expiredAt }) };
  }

  async #uncheckedInventory(unchecked: readonly ModelBalancerId[], budget: Budget): Promise<MachineKeySweep["inventory"]> {
    const containers = await this.#inventoryNames("container", ["--all"], budget);
    type Entry = NonNullable<MachineKeySweep["inventory"][ModelBalancerId]>;
    if (containers === undefined) return Object.fromEntries<Entry>(MODEL_BALANCER_IDS.map(kind => [kind, "gateway-containers-unreadable"]));
    const name = (kind: ModelBalancerId) => kind === "gemini" ? MODEL_GATEWAY_CONTAINER_NAMES.gemini : this.#containers[kind];
    const transitioning = MODEL_BALANCER_IDS.filter(kind => ["-moving", "-previous"].some(suffix => containers.has(name(kind) + suffix)));
    const absent = unchecked.filter(kind => !transitioning.includes(kind) && !containers.has(name(kind)));
    const volumes = absent.length === 0 ? undefined : await this.#inventoryNames("volume", [], budget);
    return Object.fromEntries<Entry>([...transitioning.map(kind => [kind, "gateway-transition-container-present"] as const), ...absent.map(kind => [kind,
      volumes === undefined ? "gateway-volumes-unreadable" : volumes.has(MODEL_GATEWAY_VOLUME_NAMES[kind]) ? "gateway-volume-without-container" : "absent"] as const)]);
  }

  async #inventoryNames(resource: "container" | "volume", flags: readonly string[], budget: Budget): Promise<ReadonlySet<string> | undefined> {
    const field = resource === "container" ? "{{.Names}}" : "{{.Name}}";
    const listed = await this.#docker([resource, "ls", ...flags, "--format", field], undefined, budget, INSPECT_CAP_MILLISECONDS);
    if (listed?.exitCode !== 0) return undefined;
    const names = listed.stdout.trim().split(/\s+/u).filter(Boolean);
    return names.every(name => /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(name)) ? new Set(names) : undefined;
  }

  async #handMade(balancer: Balancer, budget: Budget): Promise<BalancerKeyOutcome<HandMadeKeys>> {
    const verified = await this.#verifyContainers([balancer], budget);
    if ("refusal" in verified) return refused(verified.refusal);
    const listed = await this.#run(balancer, verified.ids, { op: "list", others: true }, budget);
    if (listed.kind === "refused") return listed;
    const { entries, others, unnamed, keyless } = listed.value as Readonly<Record<string, unknown>>;
    if (!Array.isArray(entries) || !Array.isArray(others) || !others.every((name): name is string => typeof name === "string")) {
      return refused("gateway-container-mismatch");
    }
    const cairn = entries.map((entry) => parseListedEntry(entry, balancer)?.name);
    if (!cairn.every((name): name is string => name !== undefined)) return refused("gateway-container-mismatch");
    return { kind: "ok", value: { names: others, unnamed: Number(unnamed) || 0, keyless: keyless === true, cairn } };
  }

  public stop(): Promise<void> {
    this.#stopped = true;
    for (const refuse of this.#waiting) refuse();
    this.#waiting.clear();
    return this.whenIdle();
  }

  public async whenIdle(): Promise<void> {
    for (;;) {
      const legacy = this.#queue;
      const gemini = this.#geminiQueue;
      await Promise.all([legacy, gemini]);
      if (legacy === this.#queue && gemini === this.#geminiQueue) return;
    }
  }

  async #serially<TValue>(work: (budget: Budget) => Promise<BalancerKeyOutcome<TValue>>, deadline?: GatewayKeyActionDeadline, gemini = false): Promise<BalancerKeyOutcome<TValue>> {
    if (this.#stopped) return refused("gateway-unreachable");
    let cancel!: () => void;
    const cancelled = new Promise<BalancerKeyOutcome<TValue>>((resolve) => { cancel = () => resolve(refused("gateway-unreachable")); });
    this.#waiting.add(cancel);
    const queue = gemini ? this.#geminiQueue : this.#queue;
    const run = queue.then(async () => {
      this.#waiting.delete(cancel);
      if (this.#stopped) return refused("gateway-unreachable");
      const remaining = Math.min(KEY_ACTION_BUDGET_MILLISECONDS, deadline?.remainingMs() ?? Infinity);
      if (remaining <= 0 || deadline?.replyExpired()) return refused("gateway-unreachable");
      return await work(new Budget(this.#options.clock, remaining));
    });
    // A timeout can return a receipt while the cancelled write still owns the record file.
    const settled = run.catch(() => undefined);
    if (gemini) {
      this.#trackGemini(settled);
    } else this.#queue = settled.then(() => this.#recordWrite).catch(() => undefined);
    return await Promise.race([run, cancelled]);
  }

  async #markPoolQuota(budget: Budget): Promise<void> {
    const claude = this.#poolQuotaUnmarked;
    if (claude === undefined) return;
    let cause: string;
    try {
      const window = new Budget(this.#options.clock, budget.allow(POOL_QUOTA_CAP_MILLISECONDS));
      const marked = await window.run(async () => await this.#run("claude", { claude }, { op: "pool-quota" }, window));
      const reply = marked.kind === "ok" ? marked.value as Readonly<{ done?: unknown; failed?: unknown }> : undefined;
      if (reply?.done === true) {
        this.#poolQuotaFailing = false;
        return;
      }
      cause = marked.kind === "refused" ? marked.code : String(reply?.failed);
    } catch (error) { cause = error instanceof Error ? error.message : String(error); }
    if (!this.#poolQuotaFailing) this.#options.onDiagnostic?.(`TeamClaude's pooled quota headers could not be switched on (${cause}). Each key pass tries again.`);
    this.#poolQuotaFailing = true;
  }

  async #issue(nodeId: string, budget: Budget, inUseFingerprint?: string): Promise<BalancerKeyOutcome<string>> {
    const served = this.#served();
    const verified = await this.#verifyContainers(served, budget, true);
    if ("refusal" in verified) return refused(verified.refusal);
    const material = await this.#issueMaterial(nodeId, inUseFingerprint, budget);
    if (material.kind === "refused") return material;
    const { key, reused } = material.value;
    const name = gatewayKeyName(nodeId, fingerprintOf(key));
    const prepared = await this.#prepareIssueStores(material.value, verified.ids, budget);
    if (prepared.kind === "refused") return prepared;
    for (const balancer of ISSUE_ORDER.filter((candidate) => served.includes(candidate))) {
      const added = await this.#run(balancer, verified.ids, { op: "add", name, key }, budget);
      if (added.kind === "refused") return await this.#failedIssue(nodeId, key, verified.ids, budget, added, reused);
      if ((added.value as Readonly<{ done?: unknown }>).done !== true) return await this.#failedIssue(nodeId, key, verified.ids, budget, refused("gateway-container-mismatch"), reused);
    }
    if (!await this.#awaitAcceptance(served, key, budget)) {
      return await this.#failedIssue(nodeId, key, verified.ids, budget, refused("gateway-key-not-accepted"), reused);
    }
    return { kind: "ok", value: key };
  }

  async #issueGemini(nodeId: string, fingerprint: string | undefined, budget: Budget, deadline?: GatewayKeyActionDeadline): Promise<BalancerKeyOutcome<string>> {
    const find = this.#options.findGemini;
    if (find === undefined || this.#options.keyRecords === undefined) return refused("not-gateway");
    const window = new Budget(this.#options.clock, budget.allow(GEMINI_ISSUE_CAP_MILLISECONDS));
    try {
      const gemini = await window.run(find);
      if (gemini?.selected !== true) return refused("not-gateway");
      if (gemini.writeRefusal !== undefined) {
        return refused(gemini.writeRefusal === "gateway-update-open" ? gemini.writeRefusal : "gateway-container-unreachable");
      }
      const keys = await window.run(signal => gemini.open(signal, () => window.allow(INSPECT_CAP_MILLISECONDS)));
      const material = await this.#serially(async recordBudget => {
        const candidate = await this.#issueMaterial(nodeId, fingerprint, recordBudget, "gemini");
        if (candidate.kind === "refused") return candidate;
        const prepared = await this.#prepareIssueStores(candidate.value, undefined, recordBudget);
        return prepared.kind === "ok" ? candidate : prepared;
      }, { remainingMs: () => window.allow(Infinity), replyExpired: () => deadline?.replyExpired() ?? false });
      if (material.kind === "refused") return material;
      const { key, previous } = material.value;
      // The saved key survives a PUT whose reply or readback was lost.
      await this.#writeGemini(window, signal => keys.ensure({ nodeId, fingerprint: fingerprintOf(key) }, key, signal, previous));
      return await this.#pollVerdict(() => this.#geminiVerdict(gemini.port, key, window), "accepted", window) === "accepted"
        ? { kind: "ok", value: key } : refused("gateway-key-not-accepted");
    } catch { return refused("gateway-container-unreachable"); }
  }

  async #issueMaterial(nodeId: string, inUseFingerprint: string | undefined, budget: Budget, only?: "gemini"): Promise<BalancerKeyOutcome<IssueMaterial>> {
    if (this.#options.keyRecords === undefined) return { kind: "ok", value: { key: (this.#options.generateKey ?? generatedGatewayKey)(), reused: false } };
    try {
      const storage = new GatewayKeyRecords(this.#options.keyRecords);
      const records = await this.#recordOperation(budget, () => storage.read());
      const owned = records.filter(entry => entry.nodeId === nodeId);
      const previous = only === "gemini" ? owned.map(({ nodeId, fingerprint }) => ({ nodeId, fingerprint })) : undefined;
      if (previous !== undefined && inUseFingerprint !== undefined) {
        const existing = owned.find(entry => entry.fingerprint === inUseFingerprint);
        if (existing !== undefined && "key" in existing) return { kind: "ok", value: { key: existing.key, reused: true, previous } };
        if (this.#served().length > 0) return refused("gateway-key-unwritable");
      }
      const ownership = previous === undefined ? {} : { previous };
      let newest: { key: string; issuedAt: string } | undefined;
      for (const entry of owned) if ("key" in entry && entry.issuedAt !== undefined
        && (newest === undefined || entry.issuedAt > newest.issuedAt)) newest = { key: entry.key, issuedAt: entry.issuedAt };
      if (newest !== undefined && inUseFingerprint !== fingerprintOf(newest.key)) return { kind: "ok", value: { key: newest.key, reused: true, ...ownership } };
      const key = (this.#options.generateKey ?? generatedGatewayKey)();
      const fingerprint = fingerprintOf(key);
      if (records.some((entry) => entry.fingerprint === fingerprint)) return refused("gateway-key-unwritable");
      const issuedAt = new Date(Math.max(Date.now(), newest === undefined ? 0 : Date.parse(newest.issuedAt) + 1)).toISOString();
      return { kind: "ok", value: { key, reused: false, pending: { nodeId, fingerprint, key, issuedAt }, ...ownership } };
    } catch { return refused("gateway-key-unwritable"); }
  }

  async #prepareIssueStores(material: IssueMaterial, ids: ContainerIds | undefined, budget: Budget): Promise<BalancerKeyOutcome<undefined>> {
    if (this.#options.keyRecords === undefined) return { kind: "ok", value: undefined };
    if (ids !== undefined) for (const balancer of this.#served()) {
      const listing = await this.#list(balancer, ids, budget);
      if ("refusal" in listing) return refused(listing.refusal);
      if (!listing.available) return refused("gateway-container-unreachable");
    }
    if (material.pending !== undefined) try {
      const storage = new GatewayKeyRecords(this.#options.keyRecords);
      const records = [...await this.#recordOperation(budget, () => storage.read()), material.pending];
      if (ids === undefined) await budget.run(signal => this.#persistGeminiRecords(storage, records, signal));
      else await this.#recordOperation(budget, signal => storage.replace(records, signal));
    } catch (error) { return recordWriteRefusal(error); }
    return { kind: "ok", value: undefined };
  }

  async #failedIssue(nodeId: string, key: string, ids: ContainerIds, budget: Budget, outcome: BalancerKeyOutcome<string>, reused: boolean): Promise<BalancerKeyOutcome<string>> {
    // A retry may reuse a key already handed to a member.
    if (reused || this.#options.keyRecords === undefined) return outcome;
    const fingerprint = fingerprintOf(key);
    for (const balancer of this.#served()) {
      const listing = await this.#list(balancer, ids, budget);
      if ("refusal" in listing || !listing.available || listing.entries.some((entry) => entry.fingerprint === fingerprint)) return outcome;
    }
    try {
      const storage = new GatewayKeyRecords(this.#options.keyRecords);
      await this.#recordOperation(budget, async signal => {
        await storage.replace((await storage.read()).filter((entry) => entry.nodeId !== nodeId || entry.fingerprint !== fingerprint), signal);
      });
    } catch (error) { return recordWriteRefusal(error); }
    return outcome;
  }

  async #reconcile(admitted: readonly string[], ownNodeId: string, budget: Budget, generation?: number): Promise<BalancerKeyOutcome<GatewayKeysReconcileActionResult>> {
    if (!admitted.every(isGatewayKeyNodeId) || !admitted.includes(ownNodeId)) return refused("gateway-reconcile-refused");
    if (this.#options.keyRecords !== undefined) return await this.#retainedReconcile(admitted, generation, budget);
    const served = this.#served();
    if (served.length === 0) return refused("not-gateway");
    const verified = await this.#verifyContainers(served, budget);
    if ("refusal" in verified) return refused(verified.refusal);
    const listings: Partial<Record<Balancer, Listing>> = {};
    for (const balancer of served) {
      const listing = await this.#list(balancer, verified.ids, budget);
      if ("refusal" in listing) return refused(listing.refusal);
      listings[balancer] = listing;
    }
    const kept = new Set(admitted);
    const result: { claude?: GatewayBalancerListing; codex?: GatewayBalancerListing } = {};
    for (const balancer of served) {
      const listing = listings[balancer];
      if (listing?.available !== true) {
        result[balancer] = { available: false };
        continue;
      }
      const going = (entry: ListedEntry): boolean => {
        const owner = managedGatewayKeyOwner(entry.name, entry.fingerprint);
        return owner !== undefined && !kept.has(owner);
      };
      const names = listing.entries.filter(going).map((entry) => entry.name);
      if (names.length > 0) {
        const deleted = await this.#run(balancer, verified.ids, { op: "delete", names }, budget);
        if (deleted.kind === "refused") return deleted;
        if ((deleted.value as Readonly<{ done?: unknown }>).done !== true) return refused("gateway-container-mismatch");
      }
      result[balancer] = {
        available: true,
        keys: listing.entries.filter((entry) => !going(entry)).map((entry) => ({
          nodeId: managedGatewayKeyOwner(entry.name, entry.fingerprint) ?? "",
          fingerprint: entry.fingerprint,
          accepted: entry.accepted,
        })),
      };
    }
    return { kind: "ok", value: result };
  }

  async #retainedReconcile(admitted: readonly string[], generation: number | undefined, budget: Budget, sweep?: Sweep): Promise<BalancerKeyOutcome<GatewayKeysReconcileActionResult>> {
    if (generation === undefined || !Number.isSafeInteger(generation) || generation < 1) return refused("gateway-reconcile-refused");
    const served = this.#served();
    const install = this.#findGemini(budget);
    const storage = new GatewayKeyRecords(this.#options.keyRecords!);
    let records: readonly GatewayKeyRecord[];
    try { records = await this.#recordOperation(budget, () => storage.read()); } catch { return refused("gateway-key-unwritable"); }
    const { ids, listings, result } = await this.#reconcileStores(served, budget);
    const invalidated = invalidateTombstones(records, listings);
    if (JSON.stringify(records) !== JSON.stringify(invalidated)) {
      try { await this.#recordOperation(budget, signal => storage.replace(invalidated, signal)); records = invalidated; } catch (error) { return recordWriteRefusal(error); }
    }
    const captured = await this.#captureLegacy(records, ids, budget, listings.claude);
    const captureFailure = captured.kind === "refused" ? containerFailure(captured.code) : undefined;
    const capturedRecords = captured.kind === "ok" ? captured.value : records;
    if (JSON.stringify(capturedRecords) !== JSON.stringify(records)) {
      try { await this.#recordOperation(budget, signal => storage.replace(capturedRecords, signal)); records = capturedRecords; } catch (error) { return recordWriteRefusal(error); }
    }
    records = await this.#recordForSweep(records, sweep, install, storage, budget);
    const former = records.filter((entry) => !admitted.includes(entry.nodeId));
    const targets = cleanupTargets(former, listings, admitted);
    const confirmations = new Map(former.map((entry) => [entry, "key" in entry ? [] : [...entry.confirmed]]));
    if (captureFailure !== undefined) { delete listings.claude; result.claude = captureFailure; }
    const removals = await this.#deleteAndList(served, { ids, budget, former, targets, confirmations, listings }, result);
    await this.#proveRemovals(removals, result, sweep);
    const target = await install;
    if (target === null) return { kind: "ok", value: cleanupResult(served, result, targets, false) };
    const window = new Budget(this.#options.clock, budget.allow(sweep?.geminiCapMilliseconds ?? GEMINI_RECONCILE_CAP_MILLISECONDS));
    const gemini: GatewayBalancerListing | undefined = target === undefined ? undefined
      : sweep?.geminiUnread ? { available: false, failure: "store-unreadable" }
        : await this.#reconcileGemini(() => this.#observeGemini(
          { budget: window, former, targets, confirmations, listings }, admitted, records, target,
          (value, signal) => this.#persistGeminiRecords(storage, value, signal), sweep));
    const expected: readonly ModelBalancerId[] = gemini === undefined ? served : [...served, "gemini"];
    if (expected.length === 0 && sweep === undefined) return refused("not-gateway");
    if (gemini !== undefined) result.gemini = gemini;
    const receipt = cleanupResult(expected, result, targets);
    if (sweep !== undefined) return { kind: "ok", value: receipt };
    return await this.#finishReconcile({ records, admitted, listings, expected, confirmations, generation },
      receipt, storage, gemini, budget);
  }

  async #recordForSweep(records: readonly GatewayKeyRecord[], sweep: Sweep | undefined, install: Promise<GeminiInstall | null | undefined>,
    storage: GatewayKeyRecords, budget: Budget): Promise<readonly GatewayKeyRecord[]> {
    if (sweep === undefined) return records;
    const found = await install;
    if (!found || found.writeRefusal !== undefined) return records;
    try { return await this.#recordGeminiKeys(records, found, storage, budget); }
    catch (error) {
      sweep.geminiUnread = true;
      const failure = recordWriteRefusal(error);
      this.#options.onDiagnostic?.(failure.publication === undefined
        ? "CLIProxyAPI client keys could not be read." : "CLIProxyAPI key ownership could not be saved.");
      return records;
    }
  }

  async #recordGeminiKeys(records: readonly GatewayKeyRecord[], gemini: GeminiInstall, storage: GatewayKeyRecords, budget: Budget): Promise<readonly GatewayKeyRecord[]> {
    const keys = await budget.run(signal => gemini.open(signal, () => budget.allow(INSPECT_CAP_MILLISECONDS)));
    const nextByFingerprint = new Map(records.map(entry => [entry.fingerprint, entry]));
    let changed = false;
    for (const key of await budget.run(signal => keys.generated(GENERATED_KEY, signal))) {
      const fingerprint = fingerprintOf(key);
      const previous = nextByFingerprint.get(fingerprint);
      if (previous !== undefined && "key" in previous) continue;
      nextByFingerprint.set(fingerprint, { nodeId: previous?.nodeId ?? UNRECORDED_OWNER, fingerprint, key });
      changed = true;
    }
    if (!changed) return records;
    const next = [...nextByFingerprint.values()];
    await this.#recordOperation(budget, signal => storage.replace(next, signal));
    return next;
  }

  #recordOperation<Value>(budget: Budget, work: (signal?: AbortSignal) => Promise<Value>): Promise<Value> {
    if ((this.#options.keyRecords?.platform ?? process.platform) !== "win32") return work();
    const remaining = Math.floor(budget.allow(Infinity));
    if (remaining <= 0) return Promise.reject(new Error("Gateway key action timed out."));
    // Keep the queue with the native operation until its process exits.
    const signal = AbortSignal.timeout(remaining);
    return withWindowsScriptSignal(signal, () => work(signal));
  }

  async #reconcileGemini(work: () => Promise<GatewayBalancerListing>): Promise<GatewayBalancerListing> {
    if (this.#geminiJobs > 0) return { available: false, failure: "store-unreadable" };
    const running = work();
    this.#trackGemini(running);
    return await running;
  }

  #persistGeminiRecords(storage: GatewayKeyRecords, records: readonly GatewayKeyRecord[], signal: AbortSignal): Promise<void> {
    this.#recordWrite = storage.replace(records, signal).finally(() => { this.#recordWrite = undefined; });
    return this.#recordWrite;
  }

  #trackGemini(running: Promise<unknown>): void {
    this.#geminiJobs++;
    this.#geminiQueue = running.catch(() => undefined).then(() => this.#geminiWrite).finally(() => { this.#geminiJobs--; });
  }

  async #writeGemini(budget: Budget, write: (signal: AbortSignal) => Promise<void>): Promise<void> {
    await budget.run(signal => {
      const pending = write(signal);
      this.#geminiWrite = pending.catch(() => undefined);
      void this.#geminiWrite.then(() => { this.#geminiWrite = undefined; });
      return pending;
    });
  }

  async #finishReconcile(
    context: { records: readonly GatewayKeyRecord[]; admitted: readonly string[]; listings: ReconcileStores["listings"];
      expected: readonly ModelBalancerId[]; confirmations: CleanupEvidence["confirmations"]; generation: number },
    result: GatewayKeysReconcileActionResult, storage: GatewayKeyRecords, gemini: GatewayBalancerListing | undefined, budget: Budget,
  ): Promise<BalancerKeyOutcome<GatewayKeysReconcileActionResult>> {
    if (gemini?.failure === "delete-unconfirmed") return { kind: "ok", value: result };
    const { records, admitted, listings, expected, confirmations, generation } = context;
    const next = this.#tombstones(pruneAbsent(records, admitted, listings, expected), confirmations, expected, generation);
    if (JSON.stringify(records) !== JSON.stringify(next)) {
      try { await this.#recordOperation(budget, signal => storage.replace(next, signal)); } catch (error) { return recordWriteRefusal(error); }
    }
    return { kind: "ok", value: result };
  }

  async #findGemini(budget: Budget): Promise<GeminiInstall | null | undefined> {
    const find = this.#options.findGemini;
    if (find === undefined) return undefined;
    const window = new Budget(this.#options.clock, budget.allow(INSPECT_CAP_MILLISECONDS));
    return await window.run(find).catch((error: unknown) => {
      const timedOut = error instanceof Error && error.message === "Gateway key action timed out.";
      this.#options.onDiagnostic?.(timedOut ? "Gateway install lookup timed out." : "Gateway install record unavailable or invalid. Cleanup unconfirmed.");
      return null;
    });
  }

  async #observeGemini(
    context: CleanupEvidence & Pick<RemovalContext, "budget" | "listings">,
    admitted: readonly string[], records: readonly GatewayKeyRecord[], gemini: GeminiInstall,
    persist: (records: readonly GatewayKeyRecord[], signal: AbortSignal) => Promise<void>, sweep?: Sweep,
  ): Promise<GatewayBalancerListing> {
    const { budget, former, confirmations, listings } = context;
    if (former.length > 0 || sweep !== undefined) {
      if (gemini.writeRefusal === "gateway-update-open") return { available: false, writeRefusal: gatewayMoveOpen("gemini").message };
      if (gemini.writeRefusal === "read-failed") return { available: false, failure: "store-unreadable" };
    }
    let failure: GatewayBalancerListing["failure"] = "container-unreachable";
    try {
      const keys = await budget.run(signal => gemini.open(signal, () => budget.allow(GEMINI_RECONCILE_CAP_MILLISECONDS)));
      failure = "store-unreadable";
      const list = () => budget.run(signal => keys.list(records, signal));
      let live = await list();
      const stale = former.filter(entry => live.keys.some(key => key.fingerprint === entry.fingerprint));
      const reappeared = new Set(stale.filter(entry => !("key" in entry)));
      if (stale.length > 0) {
        failure = "delete-unconfirmed";
        if (reappeared.size > 0) {
          await budget.run(signal => persist(records.map(entry => reappeared.has(entry) ? withoutGeminiConfirmation(entry) : entry), signal));
          for (const entry of reappeared) confirmations.set(entry, (confirmations.get(entry) ?? []).filter(balancer => balancer !== "gemini"));
        }
        await this.#writeGemini(budget, async signal => { live = await keys.remove(stale, signal, records); });
      }
      const probe = async (key: string): Promise<KeyVerdict> => sweep?.remote ? "unknown" : await this.#geminiVerdict(gemini.port, key, budget);
      const entries = await Promise.all(live.keys.map(async key => {
        const owner = records.find(entry => entry.nodeId === key.nodeId && entry.fingerprint === key.fingerprint);
        return { ...key, accepted: owner !== undefined && "key" in owner && await probe(owner.key) === "accepted" };
      }));
      listings.gemini = { available: true, entries };
      const hasKeptKey = entries.some(entry => admitted.includes(entry.nodeId) && entry.accepted);
      const control = hasKeptKey || (entries.length === 0 && former.some(entry => "key" in entry)
        && await budget.run(signal => keys.checkPlaceholder(async key => await probe(key) === "accepted", signal)).catch(() => false));
      for (const entry of former) if (!("key" in entry) && entries.some(key => key.fingerprint === entry.fingerprint)) {
        reappeared.add(entry);
        confirmations.set(entry, (confirmations.get(entry) ?? []).filter(balancer => balancer !== "gemini"));
      }
      const reject = (key: string) => this.#refusedOnce(sweep, "gemini", key,
        () => control ? this.#pollVerdict(() => probe(key), "rejected", budget) : Promise.resolve<KeyVerdict>("unknown"));
      const proof: RemovalProof = { ...context, balancer: "gemini", reappeared, reject, foreign: live.foreign };
      const cleanup: GatewayKeyRemoval[] = [];
      for (const target of context.targets) cleanup.push(await this.#removalProof(proof, target, entries));
      return { available: true, keys: entries.map(({ nodeId, fingerprint, accepted }) => ({ nodeId, fingerprint, accepted })), cleanup, foreign: live.foreign };
    } catch { return { available: false, failure }; }
  }

  async #geminiVerdict(port: number, key: string, budget: Budget): Promise<KeyVerdict> {
    const allowed = budget.allow(PROBE_CAP_MILLISECONDS);
    if (allowed <= 0) return "unknown";
    const probe = this.#options.rejectionProbes?.gemini ?? systemKeyVerdictProbes.gemini;
    const window = new Budget(this.#options.clock, allowed);
    try { return await window.run(async () => await probe(port, key, allowed)); } catch { return "unknown"; }
  }

  async #deleteAndList(served: readonly Balancer[], context: Omit<RemovalContext, "balancer" | "reappeared">, result: ReconcileStores["result"]): Promise<RemovalContext[]> {
    const removals: RemovalContext[] = [];
    let deletionAttempted = false;
    // Relists and probes must not spend another balancer's deletion budget.
    for (const balancer of served) {
      const before = context.listings[balancer];
      if (before?.available !== true) continue;
      const removal = { ...context, balancer, reappeared: new Set<GatewayKeyRecord>() };
      removals.push(removal);
      const deletion = await this.#deleteFromBalancer(removal, before.entries);
      if (deletion === "skipped") continue;
      deletionAttempted = true;
      if (deletion === "unconfirmed") result[balancer] = { available: false, failure: "delete-unconfirmed" };
    }
    for (const removal of removals) {
      if (result[removal.balancer]?.available !== false) result[removal.balancer] = await this.#finishListing(removal, deletionAttempted);
    }
    return removals;
  }

  async #refusedOnce(sweep: Sweep | undefined, balancer: ModelBalancerId, key: string, probe: () => Promise<KeyVerdict>): Promise<KeyVerdict> {
    if (sweep?.remote) return "unknown";
    const asked = `${balancer}:${fingerprintOf(key)}`;
    if (sweep?.refused.has(asked)) return "rejected";
    const verdict = await probe();
    if (verdict === "rejected") sweep?.refused.add(asked);
    return verdict;
  }

  async #proveRemovals(removals: readonly RemovalContext[], result: ReconcileStores["result"], sweep?: Sweep): Promise<void> {
    const proving = sweep === undefined ? undefined : new Budget(this.#options.clock, (removals[0]?.budget.allow(Infinity) ?? 0) - SWEEP_GEMINI_RESERVE_MILLISECONDS);
    for (const removal of removals) {
      const { listings, targets } = removal;
      const after = listings[removal.balancer];
      if (after?.available !== true) continue;
      const cleanup: GatewayKeyRemoval[] = [];
      const reject = (key: string) => this.#refusedOnce(sweep, removal.balancer, key,
        () => this.#awaitRejection(removal.balancer, key, proving ?? removal.budget));
      for (const target of targets) cleanup.push(await this.#removalProof({ ...removal, reject }, target, after.entries));
      result[removal.balancer] = { ...result[removal.balancer]!, cleanup };
    }
  }

  async #reconcileStores(served: readonly Balancer[], budget: Budget): Promise<ReconcileStores> {
    const stores: ReconcileStores = { ids: {}, listings: {}, result: {} };
    for (const balancer of served) {
      const verified = await this.#verifyContainers([balancer], budget);
      if ("refusal" in verified) { stores.result[balancer] = { available: false, failure: verified.refusal === "gateway-container-unreachable" ? "container-unreachable" : "container-mismatch" }; continue; }
      stores.ids[balancer] = verified.ids[balancer]!;
      const listing = await this.#list(balancer, stores.ids, budget);
      if ("refusal" in listing || !listing.available) { stores.result[balancer] = { available: false, failure: "store-unreadable" }; continue; }
      stores.listings[balancer] = listing;
    }
    return stores;
  }

  async #captureLegacy(records: readonly GatewayKeyRecord[], ids: ContainerIds, budget: Budget, listing: Listing | undefined): Promise<BalancerKeyOutcome<readonly GatewayKeyRecord[]>> {
    if (listing?.available !== true) return { kind: "ok", value: records };
    const captured = await this.#run("claude", ids, { op: "retain" }, budget);
    if (captured.kind === "refused") return captured;
    const entries = (captured.value as { entries?: unknown }).entries;
    if (!Array.isArray(entries)) return refused("gateway-container-mismatch");
    const next = [...records];
    for (const value of entries as unknown[]) {
      if (typeof value !== "object" || value === null) return refused("gateway-container-mismatch");
      const { name, key } = value as { name?: unknown; key?: unknown };
      if (typeof name !== "string" || typeof key !== "string") return refused("gateway-container-mismatch");
      const fingerprint = fingerprintOf(key);
      const nodeId = managedGatewayKeyOwner(name, fingerprint);
      if (nodeId === undefined) return refused("gateway-container-mismatch");
      const previous = next.findIndex((entry) => entry.fingerprint === fingerprint);
      if (previous < 0) next.push({ nodeId, fingerprint, key });
      else {
        const prior = next[previous]!;
        if (prior.nodeId !== nodeId && prior.nodeId !== UNRECORDED_OWNER) return refused("gateway-container-mismatch");
        if (prior.nodeId === UNRECORDED_OWNER || !("key" in prior)) next[previous] = { nodeId, fingerprint, key };
      }
    }
    return { kind: "ok", value: next };
  }

  async #deleteFromBalancer(context: RemovalContext, before: readonly ListedEntry[]): Promise<"skipped" | "deleted" | "unconfirmed"> {
    const { balancer, ids, budget, former, targets, confirmations, reappeared } = context;
    for (const entry of former) if (!("key" in entry) && before.some((listed) => listed.fingerprint === entry.fingerprint)) reappeared.add(entry);
    for (const entry of reappeared) confirmations.set(entry, (confirmations.get(entry) ?? []).filter((confirmed) => confirmed !== balancer));
    const names = before.filter((listed) => targets.some((entry) => listed.fingerprint === entry.fingerprint
      && managedGatewayKeyOwner(listed.name, listed.fingerprint) === entry.nodeId)).map((entry) => entry.name);
    if (names.length === 0) return "skipped";
    delete context.listings[balancer];
    const deleted = await this.#run(balancer, ids, { op: "delete", names }, budget);
    return deleted.kind === "ok" && (deleted.value as { done?: unknown }).done === true ? "deleted" : "unconfirmed";
  }

  async #finishListing(context: RemovalContext, relist: boolean): Promise<GatewayBalancerListing> {
    const { balancer, ids, budget, former, confirmations, reappeared } = context;
    const after = relist ? await this.#list(balancer, ids, budget) : context.listings[balancer];
    if (after === undefined || "refusal" in after || !after.available) {
      delete context.listings[balancer];
      return { available: false, failure: "store-unreadable" };
    }
    context.listings[balancer] = after;
    for (const entry of former) if (!("key" in entry) && after.entries.some((listed) => listed.fingerprint === entry.fingerprint)) {
      reappeared.add(entry);
      confirmations.set(entry, (confirmations.get(entry) ?? []).filter((confirmed) => confirmed !== balancer));
    }
    return { available: true, keys: after.entries.map((entry) => ({
      nodeId: managedGatewayKeyOwner(entry.name, entry.fingerprint)!, fingerprint: entry.fingerprint, accepted: entry.accepted,
    })) };
  }

  async #removalProof(context: RemovalProof, target: KeyTarget, after: readonly ListedEntry[]): Promise<GatewayKeyRemoval> {
    const { balancer, former, confirmations, reappeared, reject } = context;
    const entry = former.find((candidate) => candidate.nodeId === target.nodeId && candidate.fingerprint === target.fingerprint);
    const storeAbsent = !context.foreign?.includes(target.fingerprint) && !after.some((listed) => listed.fingerprint === target.fingerprint);
    let reason: GatewayKeyRemoval["reason"];
    let liveRejected: boolean | undefined;
    if (entry !== undefined && reappeared.has(entry)) reason = "fingerprint-reappeared";
    else if (!storeAbsent) reason = "key-present";
    else if (entry === undefined) reason = "raw-key-unavailable";
    else if (!("key" in entry)) {
      if ((confirmations.get(entry) ?? []).includes(balancer)) liveRejected = true;
      else reason = "raw-key-unavailable";
    } else {
      const verdict = await reject(entry.key);
      if (verdict === "unknown") reason = "probe-unknown";
      else liveRejected = verdict === "rejected";
      if (liveRejected) confirmations.get(entry)?.push(balancer);
      else if (verdict === "accepted") reason = "key-accepted";
    }
    return { ...target, storeAbsent, ...(liveRejected === undefined ? {} : { liveRejected }), ...(reason === undefined ? {} : { reason }) };
  }

  #tombstones(records: readonly GatewayKeyRecord[], confirmations: ReadonlyMap<GatewayKeyRecord, ModelBalancerId[]>, served: readonly ModelBalancerId[], generation: number): readonly GatewayKeyRecord[] {
    return records.map((entry): GatewayKeyRecord => {
      const confirmed = confirmations.get(entry);
      if (confirmed === undefined) return entry;
      if (!("key" in entry)) return { ...entry, confirmed };
      return served.every((balancer) => confirmed.includes(balancer))
        ? { nodeId: entry.nodeId, fingerprint: entry.fingerprint, confirmed, generation, confirmedAt: (this.#options.confirmationTime ?? (() => new Date().toISOString()))() }
        : entry;
    });
  }

  async #awaitRejection(balancer: Balancer, key: string, budget: Budget): Promise<"accepted" | "rejected" | "unknown"> {
    const window = new Budget(this.#options.clock, budget.allow(ACCEPTANCE_CAP_MILLISECONDS));
    const probe = this.#options.rejectionProbes?.[balancer] ?? systemKeyVerdictProbes[balancer];
    return await this.#pollVerdict(async () => {
      try { return await probe(this.#options.ports[balancer]!, key, window.allow(PROBE_CAP_MILLISECONDS)); }
      catch { return "unknown"; }
    }, "rejected", window);
  }

  async #pollVerdict(probe: () => Promise<KeyVerdict>, target: KeyVerdict, budget: Budget): Promise<KeyVerdict> {
    let verdict: KeyVerdict = "unknown";
    while (budget.allow(Infinity) > 0) {
      verdict = await probe();
      if (verdict === target || (target === "rejected" && verdict === "unknown")) break;
      const pause = budget.allow(this.#options.acceptancePollMilliseconds ?? DEFAULT_ACCEPTANCE_POLL_MILLISECONDS);
      if (pause <= 0) break;
      await new Promise<void>(wake => this.#options.clock.setTimeout(wake, pause));
    }
    return verdict;
  }

  /** A balancer's Cairn keys; TeamClaude's only once the live proxy has loaded them. */
  async #list(balancer: Balancer, ids: ContainerIds, budget: Budget): Promise<Listing | Readonly<{ refusal: GatewayKeyRefusal }>> {
    const listed = await this.#run(balancer, ids, { op: "list" }, budget);
    if (listed.kind === "refused") return { refusal: listed.code };
    const reply = listed.value as Readonly<{ entries?: unknown; unavailable?: unknown; poolQuotaUnmarked?: unknown }>;
    if (reply.poolQuotaUnmarked === true) this.#poolQuotaUnmarked = ids.claude;
    else if (balancer === "claude") this.#poolQuotaFailing &&= reply.unavailable === true;
    if (balancer === "claude" && reply.unavailable === true) return { available: false };
    if (!Array.isArray(reply.entries)) return { refusal: "gateway-container-mismatch" };
    const entries: ListedEntry[] = [];
    for (const value of reply.entries as readonly unknown[]) {
      const entry = parseListedEntry(value, balancer);
      if (entry === undefined) return { refusal: "gateway-container-mismatch" };
      if (managedGatewayKeyOwner(entry.name, entry.fingerprint) !== undefined) entries.push(entry);
    }
    return { available: true, entries };
  }

  #served(): readonly Balancer[] {
    return (["claude", "codex"] as const).filter((balancer) => this.#options.ports[balancer] !== undefined);
  }

  async #verifyContainers(served: readonly Balancer[], budget: Budget, refresh = false): Promise<Readonly<{ ids: ContainerIds }> | Readonly<{ refusal: GatewayKeyRefusal }>> {
    const ids: Partial<Record<Balancer, string>> = {};
    for (const balancer of served) {
      const pinnedId = this.#pinnedIds[balancer];
      if (!refresh && pinnedId !== undefined) {
        ids[balancer] = pinnedId;
        continue;
      }
      delete this.#pinnedIds[balancer];
      const container = await this.#docker(["container", "inspect", "--format",
        "{{json .Id}} {{json .State.Running}} {{json .Config.Image}} {{json .Image}}", this.#containers[balancer]], undefined, budget, INSPECT_CAP_MILLISECONDS);
      if (container === undefined || unreachable(container.exitCode)) return { refusal: "gateway-container-unreachable" };
      const [containerId, running, reference, imageId] = parseJsonFields(container.stdout);
      if (container.exitCode !== 0 || typeof containerId !== "string" || !/^[a-f0-9]{64}$/u.test(containerId) || running !== true
        || typeof imageId !== "string") {
        return { refusal: "gateway-container-mismatch" };
      }
      const named = balancer === "codex" ? this.#options.codexImage : undefined;
      if (!isAcceptedGatewayImage(balancer, { reference, imageId, repoDigests: [] }, named)) {
        const image = await this.#docker(["image", "inspect", "--format", "{{json .RepoDigests}}", imageId], undefined, budget, INSPECT_CAP_MILLISECONDS);
        if (image === undefined || unreachable(image.exitCode)) return { refusal: "gateway-container-unreachable" };
        const repoDigests: unknown = parseJsonFields(image.stdout)[0];
        if (image.exitCode !== 0 || !Array.isArray(repoDigests) || !isAcceptedGatewayImage(balancer, { reference, imageId, repoDigests }, named)) {
          return { refusal: "gateway-container-mismatch" };
        }
      }
      this.#pinnedIds[balancer] = containerId;
      ids[balancer] = containerId;
    }
    return { ids };
  }

  async #run(balancer: Balancer, ids: ContainerIds, input: Readonly<Record<string, unknown>>, budget: Budget): Promise<BalancerKeyOutcome<unknown>> {
    const id = ids[balancer];
    if (id === undefined) return refused("gateway-container-mismatch");
    if (balancer === "codex") {
      const header = `import json as _json\nINPUT = _json.loads(${JSON.stringify(JSON.stringify(input))})\n`;
      return await this.#runScript(balancer, ["exec", "-i", "-w", "/app", id, "python3", "-"], header + CODEX_LB_KEYS_SCRIPT, budget);
    }
    const fullInput = {
      ...input,
      configModule: TEAMCLAUDE_CONFIG_MODULE,
      configPath: TEAMCLAUDE_CONFIG_PATH,
      reloadUrl: TEAMCLAUDE_RELOAD_URL,
      placeholderPrefix: GATEWAY_KEY_PLACEHOLDER_PREFIX,
    };
    const header = `const INPUT = ${JSON.stringify(fullInput)};\n`;
    return await this.#runScript(balancer, ["exec", "-i", "--user", "1000:1000", id, "node", "--input-type=module", "-"], header + TEAMCLAUDE_KEYS_SCRIPT, budget);
  }

  async #runScript(balancer: Balancer, argumentsList: readonly string[], source: string, budget: Budget): Promise<BalancerKeyOutcome<unknown>> {
    const run = await this.#docker(argumentsList, source, budget, SCRIPT_CAP_MILLISECONDS);
    if (run !== undefined && run.exitCode !== 0) delete this.#pinnedIds[balancer];
    if (run === undefined || unreachable(run.exitCode)) return refused("gateway-container-unreachable");
    let reply: unknown;
    try {
      reply = JSON.parse(run.stdout);
    } catch {
      return refused(run.exitCode === 0 ? "gateway-container-mismatch" : "gateway-container-unreachable");
    }
    if (typeof reply !== "object" || reply === null) return refused("gateway-container-mismatch");
    const refusal = (reply as Readonly<{ refused?: unknown }>).refused;
    if (refusal === "gateway-container-mismatch" || refusal === "gateway-container-unreachable" || refusal === "gateway-key-name-taken") return refused(refusal);
    if (refusal !== undefined || run.exitCode !== 0) return refused("gateway-container-mismatch");
    return { kind: "ok", value: reply };
  }

  /** Undefined once the budget is spent, so nothing runs past it. */
  async #docker(argumentsList: readonly string[], input: string | undefined, budget: Budget, cap: number): Promise<Awaited<ReturnType<DockerRunner>> | undefined> {
    const allowed = Math.floor(budget.allow(cap));
    return allowed > 0 ? await this.#options.docker(argumentsList, input, allowed) : undefined;
  }

  async #awaitAcceptance(served: readonly Balancer[], key: string, budget: Budget): Promise<boolean> {
    const { clock } = this.#options;
    const probes = this.#options.probes ?? systemKeyAcceptanceProbes;
    const interval = this.#options.acceptancePollMilliseconds ?? DEFAULT_ACCEPTANCE_POLL_MILLISECONDS;
    const window = new Budget(clock, budget.allow(ACCEPTANCE_CAP_MILLISECONDS));
    const pending = new Set(served);
    for (;;) {
      for (const balancer of [...pending]) {
        const allowed = window.allow(PROBE_CAP_MILLISECONDS);
        if (allowed <= 0) return false;
        if (await probes[balancer](this.#options.ports[balancer] ?? 0, key, allowed)) pending.delete(balancer);
      }
      if (pending.size === 0) return true;
      const pause = window.allow(interval);
      if (pause <= 0) return false;
      await new Promise<void>((wake) => clock.setTimeout(wake, pause));
    }
  }
}

/** Adds the keys a pass removed to `gone`, and says whether any is still unproven. */
function noteRemovals(result: GatewayKeysReconcileActionResult, gone: Set<string>): boolean {
  let open = result.expected === undefined;
  for (const balancer of MODEL_BALANCER_IDS) for (const removal of result[balancer]?.cleanup ?? []) {
    if (removal.storeAbsent) gone.add(`${balancer}:${removal.fingerprint}`);
    open ||= removal.liveRejected !== true && removal.reason !== "raw-key-unavailable";
  }
  return open;
}

function withoutGeminiConfirmation(entry: GatewayKeyRecord): GatewayKeyRecord {
  return "key" in entry ? entry : { ...entry, confirmed: entry.confirmed.filter(balancer => balancer !== "gemini") };
}

function containerFailure(code: GatewayKeyRefusal): GatewayBalancerListing {
  return { available: false, failure: code === "gateway-container-unreachable" ? "container-unreachable" : "container-mismatch" };
}

function pruneAbsent(records: readonly GatewayKeyRecord[], admitted: readonly string[], listings: ReconcileStores["listings"], served: readonly ModelBalancerId[]): readonly GatewayKeyRecord[] {
  const newest = new Map<string, string>();
  if (served.includes("gemini")) for (const entry of records) if ("key" in entry && entry.issuedAt !== undefined
    && entry.issuedAt > (newest.get(entry.nodeId) ?? "")) newest.set(entry.nodeId, entry.issuedAt);
  return records.filter((entry) => !("key" in entry) || !admitted.includes(entry.nodeId)
    || (entry.issuedAt !== undefined && entry.issuedAt === newest.get(entry.nodeId))
    || served.some((balancer) => { const listing = listings[balancer]; return !listing?.available || listing.entries.some((listed) => listed.fingerprint === entry.fingerprint); }));
}

function cleanupResult(served: readonly ModelBalancerId[], result: ReconcileStores["result"], targets: readonly KeyTarget[], reportExpected = true): GatewayKeysReconcileActionResult {
  for (const balancer of served) if (result[balancer]?.available !== true) result[balancer] = {
    available: false, ...result[balancer], cleanup: targets.map((entry) => ({ ...entry, reason: "unavailable" })),
  };
  return { ...result, ...(reportExpected ? { expected: served } : {}) };
}

function invalidateTombstones(records: readonly GatewayKeyRecord[], listings: ReconcileStores["listings"]): readonly GatewayKeyRecord[] {
  return records.map((entry): GatewayKeyRecord => "key" in entry ? entry : {
    ...entry, confirmed: entry.confirmed.filter((balancer) => !listings[balancer]?.available
      || !listings[balancer].entries.some((listed) => listed.fingerprint === entry.fingerprint)),
  });
}

function cleanupTargets(former: readonly GatewayKeyRecord[], listings: ReconcileStores["listings"], admitted: readonly string[]): readonly KeyTarget[] {
  const targets = new Map(former.map((entry) => [`${entry.nodeId}:${entry.fingerprint}`, { nodeId: entry.nodeId, fingerprint: entry.fingerprint }]));
  for (const listing of Object.values(listings)) {
    if (!listing.available) continue;
    for (const entry of listing.entries) {
      const nodeId = managedGatewayKeyOwner(entry.name, entry.fingerprint)!;
      if (!admitted.includes(nodeId)) targets.set(`${nodeId}:${entry.fingerprint}`, { nodeId, fingerprint: entry.fingerprint });
    }
  }
  return [...targets.values()];
}

function parseListedEntry(value: unknown, balancer: Balancer): ListedEntry | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { name, fingerprint, accepted } = value as Readonly<Record<string, unknown>>;
  if (typeof name !== "string" || !isGatewayKeyFingerprint(fingerprint)) return undefined;
  if (balancer === "claude") return { name, fingerprint, accepted: true };
  if (typeof accepted !== "boolean") return undefined;
  return { name, fingerprint, accepted };
}

function unreachable(exitCode: number): boolean {
  return exitCode === DOCKER_MISSING_EXIT || exitCode === DOCKER_KILLED_EXIT;
}

function fingerprintOf(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function refused(code: GatewayKeyRefusal): Readonly<{ kind: "refused"; code: GatewayKeyRefusal }> {
  return { kind: "refused", code };
}

function recordWriteRefusal(error: unknown): Extract<BalancerKeyOutcome<never>, { kind: "refused" }> {
  return error instanceof ConfigPublicationError
    ? { kind: "refused", code: "gateway-key-unwritable", publication: error } : refused("gateway-key-unwritable");
}

function parseJsonFields(text: string): readonly unknown[] {
  try {
    return text.trim().split(" ").map((field): unknown => JSON.parse(field));
  } catch {
    return [];
  }
}
