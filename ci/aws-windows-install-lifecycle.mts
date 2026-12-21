import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { installWorkflowDirectory } from "./install-repository.mts";
import { outside } from "./outside-read.mts";

export const windowsInstallImage = Object.freeze({
  region: "us-east-1",
  id: "ami-03447ea9a0de98592",
  name: "Windows_Server-2025-English-Full-Base-2026.11.19",
  instanceType: "t3a.medium",
} as const);

const purpose = "cairn-windows-install";
export { purpose as windowsInstallPurpose };
const staleAge = 6 * 60 * 60 * 1000;
const positiveInteger = /^[1-9][0-9]*$/u;
const instanceIdPattern = /^i-[0-9a-f]{17}$/u;
const missingInstance = (error: unknown) => error instanceof Error && error.name === "InvalidInstanceID.NotFound";

type Attempt = { run: string; attempt: string };
type Scope = { repo: string; purpose: string };
type Ownership = Scope & Attempt;
type Instance = {
  instanceId: string;
  imageId: string;
  instanceType: string;
  state: "pending" | "running" | "stopping" | "stopped" | "shutting-down" | "terminated";
  launchedAt: number;
  clientToken?: string;
  tags: Partial<Ownership>;
};
type Guest = Pick<Instance, "instanceId" | "imageId"> & { tags: Readonly<Ownership> };
type Launch = Ownership & Pick<Instance, "instanceId" | "imageId" | "launchedAt"> & { runnerName: string; runnerId: number };
type Template = { id: string; version: number };
type Step = "instance sweep" | "instance launch" | "guest readiness" | "runner readiness" | "instance cleanup";
type CleanupTarget = { state: "absent" } | { state: "unknown"; clientToken: string } | { state: "identified"; instanceId: string };
type Preparation = { cleanupTarget: CleanupTarget } & (
  { outcome: "ready"; launch: Launch } | { outcome: "not tested"; step: Step; reason?: string });
type LaunchRequest = Readonly<{
  region: string; subnetId: string; template: Readonly<Template>; count: 1;
  image: typeof windowsInstallImage; tags: Readonly<Ownership>; clientToken: string;
}>;
type LaunchReply = { instanceId: string } | { rejected: true };
type SweepRow = Partial<Attempt> & {
  instanceId: string;
  launchedAt?: number;
  olderThanSixHours?: boolean;
  outcome: "terminated" | "active" | "unverified" | "termination unconfirmed";
  reason?: string;
};

type Clock = {
  now: () => number;
  schedule: (milliseconds: number, expire: () => void) => () => void;
  wait: (milliseconds: number, signal: AbortSignal) => Promise<void>;
};
type Stage = {
  signal: AbortSignal;
  read: <TValue>(operation: () => Promise<TValue>) => Promise<TValue>;
  wait: () => Promise<void>;
};
const systemClock: Clock = {
  now: Date.now,
  schedule: (milliseconds, expire) => {
    const timer = setTimeout(expire, milliseconds);
    return () => clearTimeout(timer);
  },
  wait: (milliseconds, signal) => delay(milliseconds, undefined, { signal }),
};

export type WindowsInstallLifecycleIo = {
  aws: {
    /** Discover all pages matching the supplied tags, excluding terminated instances. */
    listLiveIds: (scope: Scope & Partial<Attempt>, signal: AbortSignal) => Promise<string[]>;
    /** Return a rejection only when EC2 proves the attempt created no instance. */
    launch: (request: LaunchRequest, signal: AbortSignal) => Promise<LaunchReply>;
    getInstance: (instanceId: string, signal: AbortSignal) => Promise<Instance | undefined>;
    terminate: (instanceId: string, tags: Ownership, signal: AbortSignal) => Promise<void>;
  };
  github: {
    readAttempt: (repo: string, attempt: Attempt, signal: AbortSignal) => Promise<(Attempt & {
      repo: string; workflowPath: string; status: string;
    }) | undefined>;
    readRunner: (repo: string, runnerId: number, signal: AbortSignal) => Promise<{
      id: number; name: string; labels: string[]; online: boolean; busy: boolean;
    } | undefined>;
  };
  bootstrap: {
    readGuestIdentityOverSsm: (guest: Guest, signal: AbortSignal) => Promise<Pick<Guest, "instanceId" | "imageId"> | undefined>;
    provisionOverSsm: (guest: Guest, signal: AbortSignal) => Promise<number>;
  };
  clock?: Clock;
  progress?: (step: Step, elapsedMs: number) => void;
};

function validAttempt(attempt: Partial<Attempt>): attempt is Attempt {
  return typeof attempt.run === "string" && attempt.run.length <= 20 && positiveInteger.test(attempt.run)
    && typeof attempt.attempt === "string" && attempt.attempt.length <= 10 && positiveInteger.test(attempt.attempt);
}
class OwnershipChanged extends Error {}

export const windowsInstallRunnerName = ({ run, attempt }: Attempt): string => `${purpose}-${run}-${attempt}`;

async function observe<Value>(
  stage: Stage,
  read: () => Promise<Value | undefined>,
  exactNotFound?: (error: unknown) => boolean,
): Promise<Value | undefined> {
  const result = await stage.read(() => outside(read, exactNotFound));
  if (result.kind === "absent") throw new Error("INSTANCE_NOT_FOUND");
  if (result.kind === "unknown" && result.code !== "READ_EMPTY") throw new Error(result.code);
  return result.kind === "found" ? result.value : undefined;
}

export function createWindowsInstallLifecycle(
  { repo, region, subnetId, template, timeouts, tagRestrictedTermination }: {
    repo: string;
    // EC2 deduplicates a subnet-scoped launch only within the same Region and Availability Zone.
    region: string;
    subnetId: string;
    template: Template;
    timeouts: { launch: number; readiness: number; cleanup: number; sweep: number; poll: number };
    tagRestrictedTermination: boolean;
  },
  { aws, github, bootstrap, clock = systemClock, progress }: WindowsInstallLifecycleIo,
) {
  const scope = { repo, purpose };
  const workflowPath = installWorkflowDirectory() + "/install-runs.yml";
  const pinnedTemplate = Object.freeze({ id: template.id, version: template.version });
  const safeAttempt = (attempt: Attempt) => tagRestrictedTermination === true && validAttempt(attempt);
  if (region !== windowsInstallImage.region || !/^subnet-[0-9a-f]+$/u.test(subnetId)
    || !/^[\w.-]+\/[\w.-]+$/u.test(repo) || !/^lt-[0-9a-f]+$/u.test(template.id)
    || !Number.isSafeInteger(template.version) || template.version < 1
    || Object.values(timeouts).some(value => !Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647)) {
    throw new Error("Invalid Windows launch configuration");
  }

  async function within<TValue>(step: Step, milliseconds: number, operation: (stage: Stage) => Promise<TValue>) {
    const controller = new AbortController();
    const { signal } = controller;
    const started = clock.now();
    const expire = () => controller.abort();
    const expired = new Promise<never>((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(new Error(step)), { once: true }));
    const cancel = clock.schedule(milliseconds, expire);
    const check = () => {
      if (clock.now() - started >= milliseconds) expire();
      signal.throwIfAborted();
    };
    const read: Stage["read"] = async operation => {
      check();
      const result = await operation();
      check();
      return result;
    };
    const wait = () => {
      check();
      progress?.(step, clock.now() - started);
      return clock.wait(timeouts.poll, signal);
    };
    try {
      progress?.(step, 0);
      return await Promise.race([read(() => operation({ signal, read, wait })), expired]);
    } finally {
      cancel();
      expire();
    }
  }

  async function poll<TValue>(stage: Stage, read: () => Promise<TValue | undefined>): Promise<TValue> {
    for (;;) {
      const value = await stage.read(read);
      if (value !== undefined) return value;
      await stage.wait();
    }
  }

  async function readOwned(instanceId: string, expected: Attempt | undefined, stage: Stage) {
    if (!instanceIdPattern.test(instanceId)) throw new Error("Invalid instance ID");
    const instance = await observe(stage, () => aws.getInstance(instanceId, stage.signal), missingInstance);
    if (!instance) return undefined;
    const { tags } = instance;
    const { repo: ownerRepo, purpose: ownerPurpose } = tags;
    if (instance.instanceId !== instanceId || ownerRepo !== repo || ownerPurpose !== purpose || !validAttempt(tags)
      || (expected && (tags.run !== expected.run || tags.attempt !== expected.attempt))) {
      throw new OwnershipChanged();
    }
    return { ...instance, tags: { repo: ownerRepo, purpose: ownerPurpose, run: tags.run, attempt: tags.attempt } };
  }

  async function readImage(instanceId: string, attempt: Attempt, stage: Stage) {
    const instance = await readOwned(instanceId, attempt, stage);
    if (instance && (instance.imageId !== windowsInstallImage.id || instance.instanceType !== windowsInstallImage.instanceType))
      throw new Error("Unexpected Windows image or instance type");
    return instance;
  }

  async function terminate(instanceId: string, attempt: Attempt, stage: Stage) {
    const instance = await poll(stage, () => readOwned(instanceId, attempt, stage));
    if (instance.state === "terminated") return;
    // A lost reply can hide an accepted termination.
    void stage.read(() => aws.terminate(instanceId, instance.tags, stage.signal)).catch(() => undefined);
    await poll(stage, async () => (await readOwned(instanceId, attempt, stage))?.state === "terminated" ? true : undefined);
  }

  async function cleanup(attempt: Attempt, target: CleanupTarget) {
    if (target.state === "unknown") return { outcome: "unconfirmed", clientToken: target.clientToken } as const;
    if (target.state === "absent") return { outcome: "confirmed", reason: "no instance created" } as const;
    const { instanceId } = target;
    try {
      if (!safeAttempt(attempt)) throw new Error("Unsafe cleanup");
      await within("instance cleanup", timeouts.cleanup, stage => terminate(instanceId, attempt, stage));
      return { outcome: "confirmed", instanceId } as const;
    } catch (error) {
      return { outcome: "unconfirmed", instanceId, reason: error instanceof OwnershipChanged
        ? "ownership changed" : "termination unconfirmed" } as const;
    }
  }

  async function sweepRow(instanceId: string, current: Attempt): Promise<SweepRow> {
    let row: SweepRow = { instanceId, outcome: "unverified", reason: "instance read failed" };
    try {
      return await within("instance sweep", timeouts.sweep, async stage => {
        const instance = await readOwned(instanceId, undefined, stage);
        if (!instance) return row;
        const { run, attempt } = instance.tags;
        const details = { instanceId, run, attempt, launchedAt: instance.launchedAt, olderThanSixHours: clock.now() - instance.launchedAt > staleAge };
        if (instance.state === "terminated") return { ...details, outcome: "terminated" };
        if (run === current.run && attempt === current.attempt) return { ...details, outcome: "active" };
        row = { ...details, outcome: "unverified", reason: "GitHub attempt read failed" };
        const record = await observe(stage, () => github.readAttempt(repo, { run, attempt }, stage.signal));
        if (record?.repo === repo && record.workflowPath === workflowPath && record.run === run && record.attempt === attempt) {
          if (["queued", "in_progress", "requested", "waiting", "pending"].includes(record.status)) return { ...details, outcome: "active" };
          if (record.status === "completed") {
            row = { ...details, outcome: "termination unconfirmed", reason: "termination unconfirmed" };
            await terminate(instanceId, { run, attempt }, stage);
            return { ...details, outcome: "terminated" };
          }
        }
        return { ...row, reason: "exact Install attempt unverified" };
      });
    } catch (error) {
      return error instanceof OwnershipChanged ? { ...row, reason: "ownership changed" } : row;
    }
  }

  async function sweep(current: Attempt) {
    const instances: SweepRow[] = [];
    if (!safeAttempt(current)) return { inventory: "unverified", outcome: "incomplete", reason: "unsafe sweep", instances } as const;
    const inventory = await outside(() => within("instance sweep", timeouts.sweep, stage => aws.listLiveIds(scope, stage.signal)));
    if (inventory.kind !== "found") return { inventory: "unverified", outcome: "incomplete", reason: "inventory read failed", instances } as const;
    for (const instanceId of new Set(inventory.value)) instances.push(await sweepRow(instanceId, current));
    return instances.some(row => row.reason)
      ? { inventory: "read", outcome: "incomplete", reason: "leftovers unverified", instances } as const
      : { inventory: "read", outcome: "completed", instances } as const;
  }

  async function identifyLaunch(request: LaunchRequest, stage: Stage) {
    const receipt = await stage.read(() => aws.launch(request, stage.signal));
    if ("rejected" in receipt) return "absent" as const;
    // EC2 can briefly report a just-launched instance as not found.
    const instance = await poll(stage, () => readImage(receipt.instanceId, request.tags, stage).catch(error => {
      if (error instanceof Error && error.message === "INSTANCE_NOT_FOUND") return undefined;
      throw error;
    }));
    return instance.clientToken === request.clientToken ? instance : undefined;
  }

  async function prepare(attempt: Attempt): Promise<Preparation> {
    let step: Step = "instance launch";
    let cleanupTarget: CleanupTarget = { state: "absent" };
    try {
      if (!safeAttempt(attempt)) throw new Error("Unsafe Windows launch");
      const tags = Object.freeze({ ...scope, run: attempt.run, attempt: attempt.attempt });
      const runnerName = windowsInstallRunnerName(attempt);
      const clientToken = createHash("sha256").update(JSON.stringify([repo, attempt.run, attempt.attempt])).digest("hex");
      const request = Object.freeze({ region, subnetId, template: pinnedTemplate, image: windowsInstallImage, tags, clientToken, count: 1 as const });
      cleanupTarget = { state: "unknown", clientToken };
      const instance = await within(step, timeouts.launch, stage => identifyLaunch(request, stage));
      if (instance === "absent") return { outcome: "not tested", step, cleanupTarget: { state: "absent" } };
      if (!instance) return { outcome: "not tested", step, cleanupTarget };
      const { instanceId, imageId, launchedAt } = instance;
      cleanupTarget = { state: "identified", instanceId };
      step = "guest readiness";
      const runnerId = await within(step, timeouts.readiness, async stage => {
        await poll(stage, async () => {
          const instance = await readImage(instanceId, attempt, stage);
          if (!instance || instance.state === "pending") return undefined;
          if (instance.state !== "running") throw new Error("Windows instance is not running");
          const { imageId, tags } = instance;
          const identity = await observe(stage, () => bootstrap.readGuestIdentityOverSsm({ instanceId, imageId, tags }, stage.signal));
          if (identity && (identity.instanceId !== instanceId || identity.imageId !== imageId)) throw new Error("Guest identity mismatch");
          return identity;
        });
        const instance = await readImage(instanceId, attempt, stage);
        if (instance?.state !== "running") throw new Error("Guest stopped before provisioning");
        const { imageId, tags } = instance;
        const id = await stage.read(() => bootstrap.provisionOverSsm({ instanceId, imageId, tags }, stage.signal));
        if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid runner ID");
        return id;
      });
      step = "runner readiness";
      await within(step, timeouts.readiness, stage => poll(stage, async () => {
        const runner = await observe(stage, () => github.readRunner(repo, runnerId, stage.signal));
        return runner?.id === runnerId && runner.name === runnerName && runner.labels.includes(runnerName)
          && runner.online && !runner.busy ? true : undefined;
      }));
      return { outcome: "ready", launch: { ...tags, instanceId, imageId, launchedAt, runnerName, runnerId }, cleanupTarget };
    } catch (error) {
      const reason = error instanceof Error && error.name === "IdempotentParameterMismatch" ? error.name : undefined;
      return { outcome: "not tested", step, cleanupTarget, ...(reason ? { reason } : {}) };
    }
  }

  return { prepare, cleanup, sweep };
}
