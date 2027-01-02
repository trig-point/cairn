import { readFile } from "node:fs/promises";
import { CLIPROXYAPI_HOST_PORT } from "@cairn/contract/install-config";
import { findGatewayPin, gatewayUpdateBlocks, MODEL_GATEWAY_CONTAINER_NAMES, validGatewayMove } from "@cairn/contract/fleet";
import type { openInstalledCliproxyClientKeys } from "@cairn/host-service/cliproxy-install";
import type { CliproxyDocker } from "@cairn/host-service/cliproxy-management";
import type { DockerRunner } from "./docker-exec.ts";

type GeminiUpdateRefusal = "gateway-update-open" | "read-failed";
type Install = NonNullable<Parameters<typeof openInstalledCliproxyClientKeys>[1]>;
export type GeminiInstall = Readonly<{
  selected: boolean;
  port: number;
  writeRefusal?: GeminiUpdateRefusal;
  open(signal: AbortSignal, remaining: () => number): ReturnType<typeof openInstalledCliproxyClientKeys>;
}>;
export type FindGemini = (signal: AbortSignal) => Promise<GeminiInstall | undefined>;

type RecordPath = string | (() => string);
type RecordedGemini = Install & { balancers?: readonly string[]; move?: unknown };
type CheckedInstall = Readonly<{ selected: boolean; port: number; gateway: RecordedGemini }>;

async function readGateway(recordPath: RecordPath, signal: AbortSignal): Promise<RecordedGemini | undefined> {
  const text = await readFile(typeof recordPath === "string" ? recordPath : recordPath(), { encoding: "utf8", signal }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" || typeof recordPath === "string") throw error;
    return undefined;
  });
  if (text === undefined) return undefined;
  const record = JSON.parse(text) as { version?: unknown; modelGateway?: RecordedGemini };
  if (record?.version !== 1 || (record.modelGateway !== undefined &&
    (record.modelGateway === null || typeof record.modelGateway !== "object" || Array.isArray(record.modelGateway)))) {
    throw new Error("Invalid gateway install record.");
  }
  return record.modelGateway;
}

function updateRefusal(move: unknown): GeminiUpdateRefusal | undefined {
  if (move === undefined) return undefined;
  if (!validGatewayMove(move)) return "read-failed";
  return gatewayUpdateBlocks({ move }, "gemini") ? "gateway-update-open" : undefined;
}

export async function readGeminiUpdateRefusal(recordPath: RecordPath, signal: AbortSignal): Promise<GeminiUpdateRefusal | undefined> {
  try { return updateRefusal((await readGateway(recordPath, signal))?.move); }
  catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error) return "read-failed";
    throw error;
  }
}

async function checkedInstall(recordPath: RecordPath, name: string, signal: AbortSignal): Promise<CheckedInstall | undefined> {
  const gateway = await readGateway(recordPath, signal);
  if (gateway === undefined) return undefined;
  if (!Array.isArray(gateway.resources) || (gateway.balancers !== undefined && !Array.isArray(gateway.balancers))) {
    throw new Error("Invalid gateway install record.");
  }
  const selected = gateway.balancers?.includes("gemini") === true;
  const resources: Install["resources"] = gateway.resources;
  const target = resources.find(resource => resource.kind === "container" && resource.name === name);
  if (!selected && target === undefined) return undefined;
  const port = target && "ports" in target && Array.isArray(target.ports) ? target.ports[0] as unknown : undefined;
  const pin = target?.kind === "container" ? findGatewayPin("gemini", target.image) : undefined;
  if (target?.kind !== "container" || target.created !== true || pin?.keys !== true || pin.repoDigest !== target.image ||
    typeof target.containerId !== "string" || !/^[a-f0-9]{64}$/u.test(target.containerId) ||
    typeof target.volume !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(target.volume) ||
    typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 ||
    (name === MODEL_GATEWAY_CONTAINER_NAMES.gemini && port !== CLIPROXYAPI_HOST_PORT)) throw new Error("Invalid Gemini install record.");
  return { selected, port, gateway };
}

export function installedGeminiKeys(docker: DockerRunner, recordPath: string | (() => string), name: string = MODEL_GATEWAY_CONTAINER_NAMES.gemini): FindGemini {
  return async (signal) => {
    const install = await checkedInstall(recordPath, name, signal);
    if (install === undefined) return undefined;
    const { selected, port, gateway } = install;
    const writeRefusal = updateRefusal(gateway.move);
    return { selected, port, ...(writeRefusal === undefined ? {} : { writeRefusal }), open: async (deadline, remaining) => {
      const { openInstalledCliproxyClientKeys } = await import("@cairn/host-service/cliproxy-install");
      return await openInstalledCliproxyClientKeys(adapterFor(docker, remaining), gateway, deadline, name);
    } };
  };
}

/** The balancer's management API, or undefined where this machine's gateway has no Gemini balancer selected. */
export function installedGeminiManagement(docker: DockerRunner, recordPath: string | (() => string), name: string = MODEL_GATEWAY_CONTAINER_NAMES.gemini) {
  return async (signal: AbortSignal, remaining: () => number) => {
    const install = await checkedInstall(recordPath, name, signal);
    if (!install?.selected) return undefined;
    const { openInstalledCliproxyManagement } = await import("@cairn/host-service/cliproxy-install");
    return await openInstalledCliproxyManagement(adapterFor(docker, remaining), install.gateway, signal, name);
  };
}

export function installedMuseReader(recordPath: string | (() => string), endpoint: string | undefined) {
  return async (signal: AbortSignal) => {
    const install = await checkedInstall(recordPath, MODEL_GATEWAY_CONTAINER_NAMES.gemini, signal);
    if (!install?.selected) return undefined;
    const { openCliproxyMuseUsage, openMuseDocker } = await import("@cairn/host-service/cliproxy-muse-usage");
    const docker = await openMuseDocker(signal, endpoint);
    if (docker === undefined) return "helper-unavailable" as const;
    let retain = false;
    try {
      const reader = await openCliproxyMuseUsage(docker.run, install.gateway, signal);
      if (typeof reader === "string") return reader;
      retain = true;
      return { ...reader, close: docker.close };
    } finally {
      if (!retain) await docker.close();
    }
  };
}

function adapterFor(docker: DockerRunner, remaining: () => number): CliproxyDocker {
  const run = (args: readonly string[], input: string | undefined, signal: AbortSignal | undefined) => {
    signal?.throwIfAborted();
    const timeout = Math.floor(remaining());
    if (timeout <= 0) throw new Error("Gateway action timed out.");
    return docker(args, input, timeout, signal);
  };
  return {
    run: (args, _mode, signal) => run(args, undefined, signal),
    runWithInput: async (args, input, signal, output) => {
      const reply = await run(args, await input(signal!), signal);
      signal?.throwIfAborted();
      output?.(reply.stdout, "stdout");
      return { exitCode: reply.exitCode };
    },
  };
}
