import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { readCurrentProcessRecord } from "@cairn/connector";
import type { CairnConfig } from "@cairn/contract/config";
import { serviceName, windowsTaskAssetHealthy, type ServiceManager, type ServiceTarget } from "@cairn/host-service";
import type { GatewayClientPorts } from "./fleet-model-gateway.ts";
import { upgradeOwnsDefinitions, type InstallRecord } from "./host-install-record.ts";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command.ts";
import { SetupStepFailed } from "./setup-types.ts";
import { readChildProcesses, supervisedServicePid, type ChildProcessReader } from "./service-log-child.ts";

const run = promisify(execFile);
const CLIENT_BIND_HOST = "127.0.0.1";
type Listener = Readonly<{ pid?: number; name?: string }>;
export class GatewayPortFailure extends SetupStepFailed {}

type GatewayPreflight = Readonly<{
  ports: GatewayClientPorts;
  owned: () => Promise<readonly number[]>;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  inspect?: typeof readListeners;
}>;

export async function assertGatewayClientPorts({ ports, owned, signal, platform = process.platform, inspect = readListeners }: GatewayPreflight): Promise<void> {
  if (new Set(Object.values(ports)).size !== Object.keys(ports).length) throw new GatewayPortFailure("Gateway client ports must differ.");
  for (const [kind, port] of Object.entries(ports)) {
    signal?.throwIfAborted();
    const listeners = await inspect(port, signal, platform).catch(() => undefined);
    signal?.throwIfAborted();
    if (listeners !== undefined && listeners.length > 0) {
      const owners = await owned();
      const foreign = listeners.filter(listener => listener.pid === undefined || !owners.includes(listener.pid));
      if (foreign.length === 0) continue;
      const names = foreign.map(({ name, pid }) => pid === undefined ? "an unidentified process" :
        name === undefined ? `PID ${pid}` : `${name.replace(/[^\w .()+-]/gu, "?")} (PID ${pid})`);
      throw new GatewayPortFailure(`gateway-client-port-in-use: ${kind} port ${port} is held by ${names.join(", ")}.`);
    }
    const addressInUse = await bindLoopback(port);
    if (addressInUse) throw new GatewayPortFailure(`gateway-client-port-in-use: ${kind} port ${port} is held by an unidentified process.`);
    // A successful loopback bind can coexist with a wildcard listener on macOS and Windows.
    if (listeners === undefined && platform !== "linux") throw new GatewayPortFailure(`gateway-client-port-unavailable: Cannot inspect ${kind} port ${port}.`);
  }
}

/** Why a port cannot be given to a new container, or undefined when nothing holds it. */
export async function gatewayPortProblem(kind: "claude" | "codex" | "gemini", port: number): Promise<string | undefined> {
  try { await assertGatewayClientPorts({ ports: { [kind]: port }, owned: () => Promise.resolve([]) }); return undefined; }
  catch (error) {
    if (error instanceof GatewayPortFailure) return error.message;
    throw error;
  }
}

function bindLoopback(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createServer();
    socket.once("error", error => {
      if ("code" in error && error.code === "EADDRINUSE") resolve(true);
      else reject(new GatewayPortFailure(`gateway-client-port-unavailable: Cannot bind port ${port}.`, { cause: error }));
    });
    socket.listen(port, CLIENT_BIND_HOST, () => socket.close(error => error === undefined ? resolve(false) : reject(error)));
  });
}

async function readListeners(port: number, signal: AbortSignal | undefined, platform: NodeJS.Platform): Promise<Listener[]> {
  const options = { encoding: "utf8" as const, signal, timeout: LOCAL_TOOL_HANG_CEILING_MS, windowsHide: true };
  if (platform === "win32") {
    const system = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    const { stdout } = await run(win32.join(system, "netstat.exe"), ["-ano"], options);
    const matches = [...stdout.matchAll(/^\s*TCP\s+(\S+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)\s*$/gmu)];
    const bound = matches.filter(match => coversLoopback(match[1]!, port));
    const pids = new Set(bound.filter(match => match[1] !== `[::]:${port}`).map(match => Number(match[2])));
    if (pids.size === 0 && bound.length > 0 && await bindLoopback(port)) {
      for (const match of bound) pids.add(Number(match[2]));
    }
    return Promise.all([...pids].map(async pid => {
      const result = await run(win32.join(system, "tasklist.exe"), ["/fi", `PID eq ${pid}`, "/fo", "csv", "/nh"], options).catch(() => undefined);
      const name = /^"([^"]+)","(\d+)"/mu.exec(result?.stdout ?? "");
      return name?.[2] === String(pid) ? { pid, name: name[1]! } : { pid };
    }));
  }
  if (platform === "linux") {
    const { stdout } = await run("ss", ["-H", "-ltnpe", `sport = :${port}`], options);
    return stdout.trim().split("\n").flatMap(line => {
      if (/\bv6only:1\b/u.test(line)) return [];
      if (!coversLoopback(line.trim().split(/\s+/u)[3] ?? "", port)) return [];
      const owners = [...line.matchAll(/\("([^"]+)",pid=(\d+),/gu)];
      return owners.length === 0 ? [{}] : owners.map(owner => ({ pid: Number(owner[2]), name: owner[1]! }));
    });
  }
  const { stdout } = await run("/usr/sbin/lsof", ["-nP", "+c", "0", `-i4TCP:${port}`, "-sTCP:LISTEN", "-Fpcn"], options)
    .catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === 1
        && "stdout" in error && error.stdout === "" && "stderr" in error && error.stderr === "") return { stdout: "" };
      throw error;
    });
  return stdout.split(/\n(?=p)/u).flatMap(row => {
    const pid = Number(/^p(\d+)/u.exec(row)?.[1]);
    const name = /^c(.+)$/mu.exec(row)?.[1];
    const relevant = row.split("\n").some(field => field.startsWith("n") && coversLoopback(field.slice(1), port));
    return pid > 0 && relevant ? [{ pid, ...(name === undefined ? {} : { name }) }] : [];
  });
}

function coversLoopback(address: string, port: number): boolean {
  const suffix = `:${port}`;
  if (!address.endsWith(suffix)) return false;
  const host = address.slice(0, -suffix.length).replace(/^\[::ffff:(.+)\]$/u, "$1");
  return [CLIENT_BIND_HOST, "0.0.0.0", "*", "[::]"].includes(host);
}

export async function managedGatewayOwners(manager: ServiceManager, target: ServiceTarget, config: CairnConfig, record: InstallRecord,
  children: ChildProcessReader = readChildProcesses): Promise<readonly number[]> {
  const settings = config.connector;
  if (settings === undefined) return [];
  const active = await manager.inspect(target, { processIds: true });
  if (active.status !== "present" || !active.loaded || !active.running
    || !upgradeOwnsDefinitions(serviceName(target), record.services[serviceName(target)], active.definitions, active.loadedProgram)
    || !windowsTaskAssetHealthy(active.definitions, active.assetHealth)) return [];
  const servicePid = target.kind === "windows-task" ? undefined : await supervisedServicePid(active, target.kind, children).catch(() => undefined);
  if (target.kind === "launchd") return servicePid === undefined ? [] : [servicePid];
  const owner = await readCurrentProcessRecord(settings.paths.stateRoot, config.daemon.nodeId).catch(() => undefined);
  if (owner === undefined) return [];
  if (target.kind === "windows-task") return active.processIds?.includes(owner.pid) === true ? [owner.pid] : [];
  if (servicePid !== owner.pid) return [];
  const args = await readFile(`/proc/${owner.pid}/cmdline`, "utf8").catch(() => undefined);
  return args?.split("\0")[1] === owner.entrypoint ? [owner.pid] : [];
}
