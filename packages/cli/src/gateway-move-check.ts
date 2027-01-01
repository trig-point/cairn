import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { CLIPROXY_CURL_IMAGE } from "@cairn/host-service/cliproxy-management";
import { gatewayName } from "./model-gateway-record.ts";
import { answersOnLoopback, isSshDocker, PROBE_PORT, probeArguments } from "./gateway-port-probe.ts";
import { withGatewayCheckHelpers, type CheckHelpers } from "./gateway-move-check-helpers.ts";
import { helperOutput } from "./gateway-move-volume.ts";
import { gatewayMoveOwns, moveLabel } from "./gateway-move-plan.ts";
import { failedStep, noteStop, refusal, type GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command.ts";
import { dockerText, GATEWAY_MOVE_HEADROOM_BYTES, parseFreeBytes, type PortProblem } from "./gateway-move-source.ts";
import type { GatewayMoveContainer, GatewayMoveSource } from "./gateway-move-source-types.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

const run = promisify(execFile);
const PROBE_CEILING_MILLISECONDS = 15_000;
/** The probe's own end, for a check that is killed before it can remove it. */
const PROBE_LIFETIME_SECONDS = 2 * PROBE_CEILING_MILLISECONDS / 1000;

export type GatewayMoveClock = Readonly<{ now: () => number; wait: (milliseconds: number) => Promise<void> }>;
export const moveClock: GatewayMoveClock = { now: Date.now, wait: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)) };

type GatewayMoveLeftover = Readonly<{ kind: "container" | "volume"; name: string }>;

export type GatewayMoveCheck = Readonly<{
  refusals: readonly GatewayMoveRefusal[];
  /** What an earlier move left on the new machine. */
  leftovers: readonly GatewayMoveLeftover[];
  requiredBytes: number;
  engineFreeBytes?: number;
  /** Absent where the engine's own reading is the drive's. */
  driveFreeBytes?: number;
}>;

type ProbeContainer = Pick<GatewayMoveContainer, "kind" | "id" | "imageBytes" | "volumeBytes"> &
  { ports: readonly { hostPort: number }[]; plan: Pick<GatewayMoveContainer["plan"], "name" | "volume"> };

export type CheckNewMachineInputs = Readonly<{
  source: { engineId: string; containers: readonly ProbeContainer[] };
  environment: NodeJS.ProcessEnv;
  adapter: ModelGatewayDockerAdapter;
  portProblem: PortProblem;
  /** Ports this machine's connector holds now as a client and the role change frees. */
  freedPorts?: readonly number[];
  platform?: NodeJS.Platform;
  driveFreeBytes?: () => Promise<number | undefined>;
  /** Starts the names of the throwaway containers. */
  namePrefix?: string;
  clock?: GatewayMoveClock;
  progress?: (step: string) => void;
  signal?: AbortSignal;
}>;

/** Checks the new machine. It leaves nothing behind: the probe containers and an image pulled for them are removed. */
export async function checkNewMachine(inputs: CheckNewMachineInputs): Promise<GatewayMoveCheck> {
  const found: Found = { refusals: [], leftovers: [], requiredBytes: inputs.source.containers
    .reduce((sum, container) => sum + container.imageBytes + 2 * container.volumeBytes, GATEWAY_MOVE_HEADROOM_BYTES) };
  try { await withGatewayCheckHelpers(inputs.environment, inputs.adapter, found.refusals, helpers => checkInto(inputs, found, helpers)); }
  catch (error) { found.refusals.push(failedStep("The check of the new machine", error, inputs.signal)); }
  noteStop("The check of the new machine", inputs.signal, found.refusals);
  return found;
}

type Found = { refusals: GatewayMoveRefusal[]; leftovers: GatewayMoveLeftover[]; requiredBytes: number; engineFreeBytes?: number; driveFreeBytes?: number };

async function checkInto(inputs: CheckNewMachineInputs, found: Found, helpers: CheckHelpers): Promise<void> {
  const { source, adapter, signal, progress = () => undefined } = inputs;
  const { refusals, leftovers, requiredBytes } = found;
  progress("Checking Docker");
  const engine = await adapter.run(["info", "--format", "{{.ID}}"], "capture", signal);
  signal?.throwIfAborted();
  if (engine.exitCode !== 0 || engine.stdout.trim() === "") {
    refusals.push(refusal("docker-unreachable", "Docker does not answer on the new machine."));
    return;
  }
  if (source.engineId === "") {
    refusals.push(refusal("source-engine-missing", "The old machine did not report its Docker engine ID."));
    return;
  }
  if (engine.stdout.trim() === source.engineId) {
    refusals.push(refusal("same-engine", "Both machines use the same Docker engine."));
    return;
  }
  for (const container of source.containers) await checkNames(inputs, container, refusals, leftovers);

  const drive = await readDrive(inputs);
  if (typeof drive === "number") found.driveFreeBytes = drive;
  if (typeof drive === "string") refusals.push(refusal("drive-unread", `Free space on the new machine's drive could not be read: ${drive}`));
  else if (drive !== undefined && drive < requiredBytes) refusals.push(refusal("drive-full", `The new machine's drive needs ${gigabytes(requiredBytes)} free.`, { neededBytes: requiredBytes }));

  progress("Checking ports and disk space");
  const engineFreeBytes = await probeEngine(inputs, requiredBytes, refusals, helpers);
  if (engineFreeBytes !== undefined) found.engineFreeBytes = engineFreeBytes;
}

const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

async function checkNames({ adapter, signal }: CheckNewMachineInputs, container: ProbeContainer,
  refusals: GatewayMoveRefusal[], leftovers: GatewayMoveLeftover[]): Promise<void> {
  const { name, volume } = container.plan;
  const listed = await dockerText(adapter, ["container", "ls", "--all", "--filter", `name=^/${name}$`, "--format", "{{.State}}"], `look for container ${name}`, signal);
  if (listed !== "") {
    if ((listed === "created" || listed === "exited") && await gatewayMoveOwns(adapter, "container", name, container.id)) leftovers.push({ kind: "container", name });
    else refusals.push(refusal("container-taken", `The new machine already has a container ${name}.`, { gateway: container.kind, container: name }));
  }
  const volumes = await dockerText(adapter, ["volume", "ls", "--filter", `name=^${volume}$`, "--format", "{{.Name}}"], `look for volume ${volume}`, signal);
  if (volumes === "") return;
  if (await gatewayMoveOwns(adapter, "volume", volume, container.id)) leftovers.push({ kind: "volume", name: volume });
  else refusals.push(refusal("volume-taken", `The new machine has a volume ${volume} that this move did not make.`, { gateway: container.kind, volume }));
}

async function readDrive({ adapter, platform = process.platform, driveFreeBytes }: CheckNewMachineInputs): Promise<number | string | undefined> {
  // A Linux engine reads its own drive, and an ssh engine's drive is not on this machine.
  if (driveFreeBytes === undefined && (platform === "linux" || isSshDocker(adapter))) return undefined;
  try { return await (driveFreeBytes ?? (() => dockerDriveFreeBytes(platform)))(); }
  catch (error) { return error instanceof Error ? error.message : String(error); }
}

/** The least free of the drives that can hold Docker's disk image; on Windows a WSL disk can be on another drive than the home folder. */
async function dockerDriveFreeBytes(platform: NodeJS.Platform): Promise<number> {
  const folders = [homedir()];
  if (platform === "win32") {
    const reg = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
    const { stdout } = await run(reg, ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss", "/s", "/v", "BasePath"],
      { encoding: "utf8", timeout: LOCAL_TOOL_HANG_CEILING_MS, windowsHide: true }).catch((error: unknown) => {
      // reg.exe ends with 1 where the key is absent: this machine has no WSL.
      if (error instanceof Error && "code" in error && error.code === 1) return { stdout: "" };
      throw new Error("The list of WSL folders could not be read.", { cause: error });
    });
    folders.push(...[...stdout.matchAll(/BasePath\s+REG_SZ\s+(.+)$/gmu)].map((match) => match[1]!.trim().replace(/^\\\\\?\\/u, "")));
  }
  const free = await Promise.all(folders.map(async (folder) => {
    try {
      const drive = await statfs(folder);
      return drive.bavail * drive.bsize;
    } catch (error) { throw new Error(`${folder} could not be read.`, { cause: error }); }
  }));
  return Math.min(...free);
}

/** Publishes each port from a throwaway container and connects to it, which also reads the engine's free space. */
async function probeEngine(inputs: CheckNewMachineInputs, requiredBytes: number, refusals: GatewayMoveRefusal[], helpers: CheckHelpers): Promise<number | undefined> {
  const { source, adapter, signal, portProblem, freedPorts = [], namePrefix = "cairn-move" } = inputs;
  const inspected = await adapter.run(["image", "inspect", "--format", "{{.Id}}", CLIPROXY_CURL_IMAGE], "capture", signal);
  const absent = inspected.exitCode !== 0 && /\bNo such image\b/iu.test(inspected.stderr ?? "");
  if (inspected.exitCode !== 0 && !absent) {
    refusals.push(refusal("image-unread", "The new machine's Docker could not look for the helper image."));
    return undefined;
  }
  if (absent) await helpers.savePull();
  return await readEngineSpaceAndPorts();

  async function readEngineSpaceAndPorts() {
    if (absent && (await adapter.run(["pull", CLIPROXY_CURL_IMAGE], "capture", signal)).exitCode !== 0) {
      refusals.push(refusal("image-pull", "The new machine could not pull the helper image."));
      return undefined;
    }
    const free = parseFreeBytes(await helperOutput(adapter, ["run", "--rm", "--network", "none", "--entrypoint", "df", CLIPROXY_CURL_IMAGE, "-Pk", "/"], "Docker could not read free disk space.", signal ?? new AbortController().signal, [], helpers));
    if (free < requiredBytes) refusals.push(refusal("engine-disk", `The new machine's Docker needs ${gigabytes(requiredBytes)} free.`, { neededBytes: requiredBytes }));
    // A port the connector frees cannot be published yet.
    const ports = source.containers.flatMap(({ kind, ports }) => ports.filter(({ hostPort }) => !freedPorts.includes(hostPort))
      .map(({ hostPort }) => ({ kind, hostPort })));
    if (!await helpers.removeContainer()) {
      reportUnchecked(0);
      return free;
    }
    for (const [index, { kind, hostPort }] of ports.entries()) {
      if (signal?.aborted) break;
      const holder = await portProblem(kind, hostPort);
      if (holder !== undefined) refusals.push(refusal("port-taken", `Port ${hostPort}, which ${gatewayName(kind)} needs, is not free (${holder})`, { gateway: kind, ports: [hostPort] }));
      else {
        const outcome = await probePort(inputs, `${namePrefix}-probe-${randomUUID()}`, kind, hostPort, refusals, helpers);
        if (outcome === "checked") continue;
        reportUnchecked(outcome === "unchecked" ? index : index + 1);
        break;
      }
    }
    return free;

    function reportUnchecked(from: number): void {
      const unchecked = ports.slice(from).map(({ hostPort }) => hostPort);
      if (unchecked.length > 0) refusals.push(refusal("ports-unchecked", `Ports not checked: ${unchecked.join(", ")}.`, { ports: unchecked }));
    }
  }
}

async function probePort({ adapter, signal, clock = moveClock }: CheckNewMachineInputs, name: string, gateway: ProbeContainer["kind"], port: number, refusals: GatewayMoveRefusal[], helpers: CheckHelpers): Promise<"checked" | "unchecked" | "cleanup-failed"> {
  const nonce = randomUUID();
  try { await helpers.save(name); }
  catch (error) {
    refusals.push(failedStep(`Preparing to check port ${port}`, error, signal));
    return "unchecked";
  }
  try {
    const started = await adapter.run(probeArguments(name, `127.0.0.1:${port}:${PROBE_PORT}`, "timeout", CLIPROXY_CURL_IMAGE,
      [String(PROBE_LIFETIME_SECONDS), "sh", "-c", `while true; do echo ${nonce} | nc -l -p ${PROBE_PORT}; done`], ["--label", moveLabel(helpers.sourceId)]), "capture", signal);
    signal?.throwIfAborted();
    if (started.exitCode !== 0) {
      refusals.push(/port is already allocated|address already in use|ports are not available/iu.test(started.stderr ?? "")
        ? refusal("port-taken", `Port ${port} is not free in the new machine's Docker.`, { gateway, ports: [port] })
        : refusal("probe-failed", `Docker could not publish port ${port} on the new machine.`, { gateway, ports: [port] }));
    } else if (!await answersOnLoopback(port, nonce, clock, clock.now() + PROBE_CEILING_MILLISECONDS, () => signal?.throwIfAborted())) {
      refusals.push(refusal("port-unreachable", `The new machine cannot reach a port its Docker publishes on 127.0.0.1:${port}.`, { gateway, ports: [port] }));
    }
  } catch (error) {
    refusals.push(failedStep(`Checking port ${port}`, error, signal));
  }
  return await helpers.removeContainer() ? "checked" : "cleanup-failed";
}

/** What the plan shows and the yes screen asks about. It holds names and sizes, never a value. */
export function summarizeGatewayMove(source: GatewayMoveSource, check: GatewayMoveCheck) {
  return {
    ...check,
    refusals: [...source.refusals, ...check.refusals],
    containers: source.containers.map((container) => ({
      name: container.plan.name,
      kind: container.kind,
      imageBytes: container.imageBytes,
      volumeBytes: container.volumeBytes,
      sendsImage: "stream" in container.transfer,
      environmentNames: container.environment.names(),
      createdByCairn: container.createdByCairn,
    })),
  };
}
