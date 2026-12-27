import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statfs } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { CLIPROXY_CURL_IMAGE } from "@cairn/host-service/cliproxy-management";
import { CAIRN_CREATED_LABEL, gatewayName, GATEWAY_MOVE_LABEL } from "./model-gateway-record.ts";
import { volumeLabelState } from "./model-gateway-install.ts";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command.ts";
import { dockerText, GATEWAY_MOVE_HEADROOM_BYTES, parseFreeBytes, refusal, type GatewayMoveContainer, type GatewayMoveRefusal, type GatewayMoveSource, type PortProblem } from "./gateway-move-source.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

const run = promisify(execFile);
const PROBE_CEILING_MILLISECONDS = 15_000;
const PROBE_PORT = 8080;

export type GatewayMoveClock = Readonly<{ now: () => number; wait: (milliseconds: number) => Promise<void> }>;
export const moveClock: GatewayMoveClock = { now: Date.now, wait: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)) };

export type GatewayMoveLeftover = Readonly<{ kind: "container" | "volume"; name: string }>;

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
}>;

/** Checks the new machine. It leaves nothing behind: the probe containers and an image pulled for them are removed. */
export async function checkNewMachine(inputs: CheckNewMachineInputs): Promise<GatewayMoveCheck> {
  const { source, adapter, progress = () => undefined } = inputs;
  const requiredBytes = source.containers.reduce((sum, container) => sum + container.imageBytes + 2 * container.volumeBytes, GATEWAY_MOVE_HEADROOM_BYTES);
  const stopped = (found: GatewayMoveRefusal): GatewayMoveCheck => ({ refusals: [found], leftovers: [], requiredBytes });
  progress("Checking Docker");
  const engine = await adapter.run(["info", "--format", "{{.ID}}"], "capture");
  if (engine.exitCode !== 0 || engine.stdout.trim() === "") return stopped(refusal("docker-unreachable", "Docker does not answer on the new machine."));
  if (engine.stdout.trim() === source.engineId) return stopped(refusal("same-engine", "Both machines use the same Docker engine."));
  const refusals: GatewayMoveRefusal[] = [];
  const leftovers: GatewayMoveLeftover[] = [];
  for (const container of source.containers) await checkNames(adapter, container, refusals, leftovers);

  const driveFreeBytes = await readDrive(inputs);
  if (typeof driveFreeBytes === "string") refusals.push(refusal("drive-unread", `Free space on the new machine's drive could not be read: ${driveFreeBytes}`));
  else if (driveFreeBytes !== undefined && driveFreeBytes < requiredBytes) refusals.push(refusal("drive-full", `The new machine's drive needs ${gigabytes(requiredBytes)} free.`));

  progress("Checking ports and disk space");
  const engineFreeBytes = await probeEngine(inputs, requiredBytes, refusals);
  return { refusals, leftovers, requiredBytes,
    ...(engineFreeBytes === undefined ? {} : { engineFreeBytes }),
    ...(typeof driveFreeBytes === "number" ? { driveFreeBytes } : {}) };
}

const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

async function checkNames(adapter: ModelGatewayDockerAdapter, container: GatewayMoveContainer,
  refusals: GatewayMoveRefusal[], leftovers: GatewayMoveLeftover[]): Promise<void> {
  const { name, volume } = container.plan;
  const listed = await dockerText(adapter, ["container", "ls", "--all", "--filter", `name=^/${name}$`,
    "--format", `{{.State}}|{{.Label "${GATEWAY_MOVE_LABEL}"}}`], `look for container ${name}`);
  if (listed !== "") {
    const [state, moved] = listed.split("|");
    if (moved && (state === "created" || state === "exited")) leftovers.push({ kind: "container", name });
    else refusals.push(refusal("container-taken", `The new machine already has a container ${name}.`));
  }
  const volumes = await dockerText(adapter, ["volume", "ls", "--filter", `name=^${volume}$`, "--format", "{{.Name}}"], `look for volume ${volume}`);
  if (volumes === "") return;
  if (await volumeLabelState(adapter, volume) === "cairn") leftovers.push({ kind: "volume", name: volume });
  else refusals.push(refusal("volume-taken", `The new machine has a volume ${volume} that Cairn did not make.`));
}

async function readDrive({ adapter, platform = process.platform, driveFreeBytes }: CheckNewMachineInputs): Promise<number | string | undefined> {
  // A Linux engine reads its own drive, and an ssh engine's drive is not on this machine.
  if (driveFreeBytes === undefined && (platform === "linux" || adapter.commandPrefix?.startsWith("docker --host ssh://"))) return undefined;
  try { return await (driveFreeBytes ?? (() => dockerDriveFreeBytes(platform)))(); }
  catch (error) { return error instanceof Error ? error.message : String(error); }
}

/** The least free of the drives that can hold Docker's disk image; on Windows a WSL disk can be on another drive than the home folder. */
export async function dockerDriveFreeBytes(platform: NodeJS.Platform): Promise<number> {
  const folders = [homedir()];
  if (platform === "win32") {
    const reg = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
    const { stdout } = await run(reg, ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss", "/s", "/v", "BasePath"],
      { encoding: "utf8", timeout: LOCAL_TOOL_HANG_CEILING_MS, windowsHide: true });
    folders.push(...[...stdout.matchAll(/BasePath\s+REG_SZ\s+(.+)$/gmu)].map((match) => match[1]!.trim().replace(/^\\\\\?\\/u, "")));
  }
  const free = await Promise.all(folders.map(async (folder) => { const drive = await statfs(folder); return drive.bavail * drive.bsize; }));
  return Math.min(...free);
}

/** Publishes each port from a throwaway container and connects to it, which also reads the engine's free space. */
async function probeEngine(inputs: CheckNewMachineInputs, requiredBytes: number, refusals: GatewayMoveRefusal[]): Promise<number | undefined> {
  const { source, adapter, portProblem, freedPorts = [], namePrefix = "cairn-move" } = inputs;
  const present = (await adapter.run(["image", "inspect", "--format", "{{.Id}}", CLIPROXY_CURL_IMAGE], "capture")).exitCode === 0;
  if (!present && (await adapter.run(["pull", CLIPROXY_CURL_IMAGE], "capture")).exitCode !== 0) {
    refusals.push(refusal("image-pull", "The new machine could not pull the helper image."));
    return undefined;
  }
  try {
    const free = parseFreeBytes(await dockerText(adapter, ["run", "--rm", "--network", "none", "--entrypoint", "df", CLIPROXY_CURL_IMAGE, "-Pk", "/"], "read free disk space"));
    if (free < requiredBytes) refusals.push(refusal("engine-disk", `The new machine's Docker needs ${gigabytes(requiredBytes)} free.`));
    for (const container of source.containers) {
      for (const { hostPort } of container.ports) {
        // A port the connector frees cannot be published yet.
        if (freedPorts.includes(hostPort)) continue;
        const holder = await portProblem(container.kind, hostPort);
        const problem = holder === undefined ? await probePort(inputs, `${namePrefix}-probe-${randomUUID()}`, hostPort)
          : refusal("port-taken", `Port ${hostPort}, which ${gatewayName(container.kind)} needs, is not free (${holder})`);
        if (problem !== undefined) refusals.push(problem);
      }
    }
    return free;
  } finally {
    if (!present) await adapter.run(["image", "rm", CLIPROXY_CURL_IMAGE], "capture");
  }
}

async function probePort({ adapter, clock = moveClock }: CheckNewMachineInputs, name: string, port: number): Promise<GatewayMoveRefusal | undefined> {
  const nonce = randomUUID();
  try {
    const started = await adapter.run(["run", "--detach", "--name", name, "--label", CAIRN_CREATED_LABEL, "--publish", `127.0.0.1:${port}:${PROBE_PORT}`,
      "--entrypoint", "sh", CLIPROXY_CURL_IMAGE, "-c", `while true; do echo ${nonce} | nc -l -p ${PROBE_PORT}; done`], "capture");
    if (started.exitCode !== 0) {
      return /port is already allocated|address already in use|ports are not available/iu.test(started.stderr ?? "")
        ? refusal("port-taken", `Port ${port} is not free in the new machine's Docker.`)
        : refusal("probe-failed", `Docker could not publish port ${port} on the new machine.`);
    }
    const end = clock.now() + PROBE_CEILING_MILLISECONDS;
    do {
      if (await reads(port, nonce)) return undefined;
      await clock.wait(250);
    } while (clock.now() < end);
    return refusal("port-unreachable", `The new machine cannot reach a port its Docker publishes on 127.0.0.1:${port}.`);
  } finally {
    await adapter.run(["rm", "--force", name], "capture");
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
