import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statfs } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { CLIPROXY_CURL_IMAGE } from "@cairn/host-service/cliproxy-management";
import { CAIRN_CREATED_LABEL, gatewayName } from "./model-gateway-record.ts";
import { gatewayMoveOwns } from "./gateway-move-plan.ts";
import { failedStep, noteStop, refusal, removeThrowaway, type GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command.ts";
import { dockerText, GATEWAY_MOVE_HEADROOM_BYTES, parseFreeBytes, type GatewayMoveContainer, type GatewayMoveSource, type PortProblem } from "./gateway-move-source.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

const run = promisify(execFile);
const PROBE_CEILING_MILLISECONDS = 15_000;
const PROBE_PORT = 8080;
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

export type CheckNewMachineInputs = Readonly<{
  source: GatewayMoveSource;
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
  try { await checkInto(inputs, found); }
  catch (error) { found.refusals.push(failedStep("The check of the new machine", error, inputs.signal)); }
  noteStop("The check of the new machine", inputs.signal, found.refusals);
  return found;
}

type Found = { refusals: GatewayMoveRefusal[]; leftovers: GatewayMoveLeftover[]; requiredBytes: number; engineFreeBytes?: number; driveFreeBytes?: number };

async function checkInto(inputs: CheckNewMachineInputs, found: Found): Promise<void> {
  const { source, adapter, signal, progress = () => undefined } = inputs;
  const { refusals, leftovers, requiredBytes } = found;
  progress("Checking Docker");
  const engine = await adapter.run(["info", "--format", "{{.ID}}"], "capture", signal);
  signal?.throwIfAborted();
  if (engine.exitCode !== 0 || engine.stdout.trim() === "") {
    refusals.push(refusal("docker-unreachable", "Docker does not answer on the new machine."));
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
  else if (drive !== undefined && drive < requiredBytes) refusals.push(refusal("drive-full", `The new machine's drive needs ${gigabytes(requiredBytes)} free.`));

  progress("Checking ports and disk space");
  const engineFreeBytes = await probeEngine(inputs, requiredBytes, refusals);
  if (engineFreeBytes !== undefined) found.engineFreeBytes = engineFreeBytes;
}

const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

async function checkNames({ adapter, signal }: CheckNewMachineInputs, container: GatewayMoveContainer,
  refusals: GatewayMoveRefusal[], leftovers: GatewayMoveLeftover[]): Promise<void> {
  const { name, volume } = container.plan;
  const listed = await dockerText(adapter, ["container", "ls", "--all", "--filter", `name=^/${name}$`, "--format", "{{.State}}"], `look for container ${name}`, signal);
  if (listed !== "") {
    if ((listed === "created" || listed === "exited") && await gatewayMoveOwns(adapter, "container", name, container.id)) leftovers.push({ kind: "container", name });
    else refusals.push(refusal("container-taken", `The new machine already has a container ${name}.`));
  }
  const volumes = await dockerText(adapter, ["volume", "ls", "--filter", `name=^${volume}$`, "--format", "{{.Name}}"], `look for volume ${volume}`, signal);
  if (volumes === "") return;
  if (await gatewayMoveOwns(adapter, "volume", volume, container.id)) leftovers.push({ kind: "volume", name: volume });
  else refusals.push(refusal("volume-taken", `The new machine has a volume ${volume} that this move did not make.`));
}

async function readDrive({ adapter, platform = process.platform, driveFreeBytes }: CheckNewMachineInputs): Promise<number | string | undefined> {
  // A Linux engine reads its own drive, and an ssh engine's drive is not on this machine.
  if (driveFreeBytes === undefined && (platform === "linux" || adapter.commandPrefix?.startsWith("docker --host ssh://"))) return undefined;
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
async function probeEngine(inputs: CheckNewMachineInputs, requiredBytes: number, refusals: GatewayMoveRefusal[]): Promise<number | undefined> {
  const { source, adapter, signal, portProblem, freedPorts = [], namePrefix = "cairn-move" } = inputs;
  const inspected = await adapter.run(["image", "inspect", "--format", "{{.Id}}", CLIPROXY_CURL_IMAGE], "capture", signal);
  const absent = inspected.exitCode !== 0 && /\bNo such image\b/iu.test(inspected.stderr ?? "");
  if (inspected.exitCode !== 0 && !absent) {
    refusals.push(refusal("image-unread", "The new machine's Docker could not look for the helper image."));
    return undefined;
  }
  try {
    if (absent && (await adapter.run(["pull", CLIPROXY_CURL_IMAGE], "capture", signal)).exitCode !== 0) {
      refusals.push(refusal("image-pull", "The new machine could not pull the helper image."));
      return undefined;
    }
    const free = parseFreeBytes(await dockerText(adapter, ["run", "--rm", "--network", "none", "--entrypoint", "df", CLIPROXY_CURL_IMAGE, "-Pk", "/"], "read free disk space", signal));
    if (free < requiredBytes) refusals.push(refusal("engine-disk", `The new machine's Docker needs ${gigabytes(requiredBytes)} free.`));
    for (const container of source.containers) {
      for (const { hostPort } of container.ports) {
        signal?.throwIfAborted();
        // A port the connector frees cannot be published yet.
        if (freedPorts.includes(hostPort)) continue;
        const holder = await portProblem(container.kind, hostPort);
        if (holder !== undefined) refusals.push(refusal("port-taken", `Port ${hostPort}, which ${gatewayName(container.kind)} needs, is not free (${holder})`));
        else await probePort(inputs, `${namePrefix}-probe-${randomUUID()}`, hostPort, refusals);
      }
    }
    return free;
  } finally {
    if (absent) await removeThrowaway(adapter, ["image", "rm", CLIPROXY_CURL_IMAGE], "the helper image", refusals);
  }
}

/** Everything that uses a gateway dials it on 127.0.0.1 of its own machine, so that is where the port must answer. */
async function probePort({ adapter, signal, clock = moveClock }: CheckNewMachineInputs, name: string, port: number, refusals: GatewayMoveRefusal[]): Promise<void> {
  const nonce = randomUUID();
  try {
    const started = await adapter.run(["run", "--detach", "--rm", "--init", "--name", name, "--label", CAIRN_CREATED_LABEL, "--publish", `127.0.0.1:${port}:${PROBE_PORT}`,
      "--entrypoint", "timeout", CLIPROXY_CURL_IMAGE, String(PROBE_LIFETIME_SECONDS), "sh", "-c", `while true; do echo ${nonce} | nc -l -p ${PROBE_PORT}; done`], "capture", signal);
    if (started.exitCode !== 0) {
      refusals.push(/port is already allocated|address already in use|ports are not available/iu.test(started.stderr ?? "")
        ? refusal("port-taken", `Port ${port} is not free in the new machine's Docker.`)
        : refusal("probe-failed", `Docker could not publish port ${port} on the new machine.`));
      return;
    }
    const end = clock.now() + PROBE_CEILING_MILLISECONDS;
    do {
      if (await reads(port, nonce)) return;
      signal?.throwIfAborted();
      await clock.wait(250);
    } while (clock.now() < end);
    refusals.push(refusal("port-unreachable", `The new machine cannot reach a port its Docker publishes on 127.0.0.1:${port}.`));
  } finally {
    await removeThrowaway(adapter, ["rm", "--force", name], `container ${name}`, refusals);
  }
}

function reads(port: number, expected: string): Promise<boolean> {
  return new Promise((resolve) => {
    let text = "";
    const socket = connect(port, "127.0.0.1");
    // A forwarder can accept and then say nothing.
    socket.setTimeout(1_000, () => socket.destroy());
    socket.on("data", (chunk) => { text += chunk.toString("utf8"); if (text.includes(expected)) socket.destroy(); });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => resolve(text.includes(expected)));
  });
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
