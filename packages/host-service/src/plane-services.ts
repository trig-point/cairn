import { posix, win32 } from "node:path";
import type { CairnConfig } from "@cairn/contract/config";
import type { ServiceSpec, ServiceTarget } from "./service.ts";

/**
 * Host processes in registration order; notify is an optional non-authority worker, and relay is the
 * optional model relay, a process of its own so a sidecar deploy never drops model traffic.
 */
export const PLANE_SERVICES = ["sidecar", "tunnel", "notify", "relay"] as const;
export type PlaneService = (typeof PLANE_SERVICES)[number];

type PlaneServiceBaseOptions = Readonly<{
  /** Absolute path of the repository's pinned Node; its directory leads the service's PATH. */
  nodeProgram: string;
  /** A built release checkout: it holds the sidecar's `dist/bin.js`. */
  repositoryRoot: string;
  /** Every service runs here, so none holds the release directory open across a deploy swap. */
  homeDirectory: string;
  /** The directory whose `cairn/config.json` the sidecar reads. */
  configHome: string;
  /**
   * The sidecar's XDG_STATE_HOME, which holds its revocation memory unless the config names a path.
   * Required so a host that sets one never moves its state by omission; undefined uses the default.
   */
  stateHome: string | undefined;
  /** Plane logs and the worker's bounded startup log live here. */
  logDirectory: string;
}>;

export type PlaneServiceOptions = PlaneServiceBaseOptions & Readonly<{
  /** Named by the caller, one per service; every target is on the machine that registers them. */
  targets: Readonly<Record<"sidecar" | "tunnel", ServiceTarget> & { notify?: ServiceTarget; relay?: ServiceTarget }>;
  tunnel: Readonly<{ program: string; configPath: string }> & Pick<CairnConfig["tunnel"], "name">;
}>;

export type LocalPlaneServiceOptions = PlaneServiceBaseOptions & Readonly<{
  targets: Readonly<{ sidecar: ServiceTarget; tunnel?: undefined; notify?: ServiceTarget; relay?: ServiceTarget }>;
  tunnel?: undefined;
}>;

const SIDECAR_ENTRY = ["packages", "sidecar", "dist", "bin.js"] as const;
const RELAY_ENTRY = ["packages", "model-relay", "dist", "bin.js"] as const;

/** Each process runs under the OS supervisor; omitting tunnel omits the tunnel spec. */
export function planeServiceSpecs(options: PlaneServiceOptions): Readonly<Record<"sidecar" | "tunnel", ServiceSpec> & { notify?: ServiceSpec; relay?: ServiceSpec }>;
export function planeServiceSpecs(options: LocalPlaneServiceOptions): Readonly<{ sidecar: ServiceSpec; tunnel?: undefined; notify?: ServiceSpec; relay?: ServiceSpec }>;
export function planeServiceSpecs(options: PlaneServiceOptions | LocalPlaneServiceOptions): Readonly<{ sidecar: ServiceSpec; tunnel?: ServiceSpec | undefined; notify?: ServiceSpec; relay?: ServiceSpec }> {
  const shared = (service: PlaneService, program: string, argumentList: readonly string[], environment: Record<string, string>): ServiceSpec => ({
    target: options.targets[service]!,
    program,
    arguments: argumentList,
    workingDirectory: options.homeDirectory,
    environment,
    agentCommands: [],
    run: service === "notify" ? { kind: "always", restartThrottleSeconds: 30 } : { kind: "always" },
    ...(service === "notify" ? {} : {
      logPath: pathsFor(options.targets[service]!).join(options.logDirectory, `${service}.log`),
      ...(options.targets[service]!.kind === "windows-task" ? {} : { logNode: options.nodeProgram }),
    }),
  });
  const configEnvironment = { HOME: options.homeDirectory, XDG_CONFIG_HOME: options.configHome };
  const sidecarEnvironment = options.stateHome === undefined ? configEnvironment : { ...configEnvironment, XDG_STATE_HOME: options.stateHome };
  return {
    sidecar: shared("sidecar", options.nodeProgram, [sidecarEntry(options)], sidecarEnvironment),
    ...(options.tunnel === undefined ? {} : {
      tunnel: shared(
        "tunnel",
        options.tunnel.program,
        tunnelProgramArguments(options.tunnel.configPath, options.tunnel.name),
        { HOME: options.homeDirectory },
      ),
    }),
    ...(options.targets.notify === undefined ? {} : {
      notify: shared("notify", options.nodeProgram, [
        pathsFor(options.targets.notify).join(options.repositoryRoot, "packages", "notify", "dist", "bin.js"),
        "--startup-log", pathsFor(options.targets.notify).join(options.logDirectory, "notify-startup.log"),
      ], sidecarEnvironment),
    }),
    // The sidecar's environment, so the relay resolves the same config and revocation document.
    ...(options.targets.relay === undefined ? {} : {
      relay: shared("relay", options.nodeProgram, [relayEntry(options)], sidecarEnvironment),
    }),
  };
}

/** The tunnel service's cloudflared arguments; `selector` is the tunnel's id, or its name when it has none. */
export function tunnelProgramArguments(configPath: string, selector: string): string[] {
  return ["--config", configPath, "tunnel", "run", selector];
}

function sidecarEntry(options: PlaneServiceOptions | LocalPlaneServiceOptions): string {
  return pathsFor(options.targets.sidecar).join(options.repositoryRoot, ...SIDECAR_ENTRY);
}

function relayEntry(options: PlaneServiceOptions | LocalPlaneServiceOptions): string {
  return pathsFor(options.targets.relay!).join(options.repositoryRoot, ...RELAY_ENTRY);
}

function pathsFor(target: ServiceTarget): typeof posix {
  return target.kind === "windows-task" ? win32 : posix;
}
