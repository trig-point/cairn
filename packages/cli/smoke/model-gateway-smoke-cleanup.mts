import { randomUUID } from "node:crypto";
import type { DockerOutputMode, ModelGatewayDockerAdapter } from "../src/model-gateway-runtime.ts";

export type SmokeVolumeIdentity = Readonly<{ label: string; createdAt: string }>;
export type SmokeCleanupResult = Readonly<{
  problems: readonly string[];
  skippedContainers: ReadonlySet<string>;
  skippedVolumes: ReadonlySet<string>;
}>;

export const SMOKE_VOLUME_LABEL_KEY = "cairn.smoke.run";

export function createSmokeTrackingAdapter(base: ModelGatewayDockerAdapter, containers: Map<string, string>,
  volumes: Map<string, SmokeVolumeIdentity>, volumeRunLabel: string): ModelGatewayDockerAdapter {
  return {
    run: async (argumentsList, outputMode = "capture") => {
      if (isDetachedRun(argumentsList)) return await createAndStartTrackedContainer(base, argumentsList, outputMode, containers);
      const volumeName = argumentsList[0] === "volume" && argumentsList[1] === "create" ? argumentsList[2] : undefined;
      const trackedArguments = volumeName === undefined
        ? argumentsList
        : ["volume", "create", "--label", `${SMOKE_VOLUME_LABEL_KEY}=${volumeRunLabel}`, volumeName];
      const result = await base.run(trackedArguments, outputMode);
      if (result.exitCode === 0 && volumeName !== undefined) {
        const identity = await inspectSmokeVolumeIdentity(base, volumeName);
        if (identity === undefined || identity.label !== volumeRunLabel) return { exitCode: 1, stdout: "" };
        volumes.set(volumeName, identity);
      }
      return result;
    },
    ...(base.runWithInput === undefined ? {} : { runWithInput: base.runWithInput }),
    ...(base.runCleanup === undefined ? {} : { runCleanup: base.runCleanup }),
    hostPath: (path) => base.hostPath(path),
  };
}

async function createAndStartTrackedContainer(base: ModelGatewayDockerAdapter, argumentsList: readonly string[], outputMode: DockerOutputMode,
  containers: Map<string, string>): Promise<{ exitCode: number; stdout: string }> {
  const nameIndex = argumentsList.indexOf("--name");
  const containerName = nameIndex < 0 ? undefined : argumentsList[nameIndex + 1];
  if (containerName === undefined) return { exitCode: 1, stdout: "" };
  const createArguments = ["container", "create", ...argumentsList.slice(1).filter((argument) => argument !== "--detach" && argument !== "-d")];
  const created = await base.run(createArguments, "capture");
  if (created.exitCode !== 0) return { exitCode: created.exitCode, stdout: "" };
  const containerId = created.stdout.trim();
  if (!/^[a-f0-9]{64}$/u.test(containerId)) return { exitCode: 1, stdout: "" };
  containers.set(containerName, containerId);
  const started = await base.run(["container", "start", containerId], "discard");
  if (started.exitCode !== 0) return { exitCode: started.exitCode, stdout: "" };
  return { exitCode: 0, stdout: outputMode === "capture" ? `${containerId}\n` : "" };
}

function isDetachedRun(argumentsList: readonly string[]): boolean {
  return argumentsList[0] === "run" && argumentsList.some((argument) => argument === "--detach" || argument === "-d");
}

export function createSmokeRunNames(timeTag: string, processId: number): Readonly<{
  prefix: string;
  teamClaudeVolume: string;
  codexLbVolume: string;
}> {
  // Random per-run names scope Docker's name-only volume removal to this smoke test.
  const prefix = `cairn-gw-smoke-${timeTag}-${processId}-${randomUUID().replaceAll("-", "")}`;
  return {
    prefix,
    teamClaudeVolume: `${prefix}-teamclaude-data`,
    codexLbVolume: `${prefix}-codex-lb-data`,
  };
}

type ContainerIdentityInspection = Readonly<{ kind: "missing" } | { kind: "present"; id: string } | { kind: "unknown" }>;

export async function inspectSmokeVolumeIdentity(adapter: ModelGatewayDockerAdapter, name: string): Promise<
  SmokeVolumeIdentity | undefined
> {
  const format = "{{.Name}}|{{.CreatedAt}}|{{json .Labels}}";
  const result = await adapter.run(["volume", "inspect", "--format", format, name]);
  if (result.exitCode !== 0) return undefined;
  const [actualName, createdAt, rawLabels, ...extra] = result.stdout.trim().split("|");
  if (actualName !== name || createdAt === undefined || createdAt.length === 0 || rawLabels === undefined || extra.length > 0) return undefined;
  let labels: unknown;
  try { labels = JSON.parse(rawLabels); }
  catch { return undefined; }
  if (!isRecord(labels) || typeof labels[SMOKE_VOLUME_LABEL_KEY] !== "string") return undefined;
  return { label: labels[SMOKE_VOLUME_LABEL_KEY], createdAt };
}

export async function cleanupCreatedResources(adapter: ModelGatewayDockerAdapter, containers: ReadonlyMap<string, string>,
  volumes: ReadonlyMap<string, SmokeVolumeIdentity>, print: (line: string) => void): Promise<SmokeCleanupResult> {
  const containerCleanup = await cleanupCreatedContainers(adapter, containers, print);
  const volumeCleanup = await cleanupCreatedVolumes(adapter, volumes, print);
  return {
    problems: [...containerCleanup.problems, ...volumeCleanup.problems],
    skippedContainers: containerCleanup.skipped,
    skippedVolumes: volumeCleanup.skipped,
  };
}

async function cleanupCreatedContainers(adapter: ModelGatewayDockerAdapter, containers: ReadonlyMap<string, string>,
  print: (line: string) => void): Promise<Readonly<{ problems: string[]; skipped: Set<string> }>> {
  const problems: string[] = [];
  const skipped = new Set<string>();
  for (const [name, containerId] of [...containers].reverse()) {
    const live = await inspectContainerIdentity(adapter, name);
    if (live.kind === "missing") continue;
    if (live.kind === "unknown") {
      problems.push(`container ${name} identity could not be inspected`);
      continue;
    }
    if (live.id !== containerId) {
      print(`SMOKE_CLEANUP_SKIP_CONTAINER=${name}: identity changed`);
      skipped.add(name);
      continue;
    }
    const removed = await adapter.run(["container", "rm", "--force", containerId], "discard");
    if (removed.exitCode === 0) continue;
    const after = await inspectContainerIdentity(adapter, name);
    if (after.kind === "missing") continue;
    if (after.kind === "present" && after.id !== containerId) {
      print(`SMOKE_CLEANUP_SKIP_CONTAINER=${name}: identity changed`);
      skipped.add(name);
    } else {
      problems.push(`container ${name} could not be removed`);
    }
  }
  return { problems, skipped };
}

async function cleanupCreatedVolumes(adapter: ModelGatewayDockerAdapter, volumes: ReadonlyMap<string, SmokeVolumeIdentity>,
  print: (line: string) => void): Promise<Readonly<{ problems: string[]; skipped: Set<string> }>> {
  const problems: string[] = [];
  const skipped = new Set<string>();
  for (const [name, identity] of [...volumes].reverse()) {
    const live = await inspectSmokeVolumeIdentity(adapter, name);
    if (live === undefined) {
      const listed = await resourceListed(adapter, "volume", name);
      if (listed === false) continue;
      problems.push(`volume ${name} identity could not be inspected`);
      continue;
    }
    if (live.label !== identity.label || live.createdAt !== identity.createdAt) {
      print(`SMOKE_CLEANUP_SKIP_VOLUME=${name}: identity changed`);
      skipped.add(name);
      continue;
    }
    const removed = await adapter.run(["volume", "rm", name], "discard");
    if (removed.exitCode === 0) continue;
    const after = await inspectSmokeVolumeIdentity(adapter, name);
    if (after === undefined && await resourceListed(adapter, "volume", name) === false) continue;
    if (after !== undefined && (after.label !== identity.label || after.createdAt !== identity.createdAt)) {
      print(`SMOKE_CLEANUP_SKIP_VOLUME=${name}: identity changed`);
      skipped.add(name);
    } else {
      problems.push(`volume ${name} could not be removed`);
    }
  }
  return { problems, skipped };
}

async function inspectContainerIdentity(adapter: ModelGatewayDockerAdapter, name: string): Promise<ContainerIdentityInspection> {
  const listed = await resourceListed(adapter, "container", name);
  if (listed === false) return { kind: "missing" };
  if (listed === undefined) return { kind: "unknown" };
  const result = await adapter.run(["container", "inspect", "--format", "{{.Id}}", name]);
  const containerId = result.stdout.trim();
  return result.exitCode === 0 && /^[a-f0-9]{64}$/u.test(containerId)
    ? { kind: "present", id: containerId }
    : { kind: "unknown" };
}

async function resourceListed(adapter: ModelGatewayDockerAdapter, kind: "container" | "volume", name: string): Promise<boolean | undefined> {
  const argumentsList = kind === "container"
    ? ["container", "ls", "--all", "--filter", `name=^/${name}$`, "--format", "{{.Names}}"]
    : ["volume", "ls", "--filter", `name=^${name}$`, "--format", "{{.Name}}"];
  const result = await adapter.run(argumentsList);
  if (result.exitCode !== 0) return undefined;
  const matches = result.stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  return matches.length === 0 ? false : matches.length === 1 && matches[0] === name;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
