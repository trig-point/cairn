import { createHmac, randomBytes } from "node:crypto";
import type { ManagedRoute } from "@cairn/contract/fleet";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import {
  LAUNCH_ROUTE_LABEL_PATTERN,
  LAUNCH_ROUTE_PROVIDER_PATTERN,
  SUPPORTED_AGENT_KINDS,
  type LaunchRoute,
  type LaunchRoutes,
  type LaunchRouteUnusableReason,
  type SupportedAgentKind,
} from "@cairn/contract";

import type { LaunchFlagOutcome } from "./actions/launch-flags.ts";

/** `connector.agentRoutes` as the schema admits it: any names, any string-valued keys. */
export type AgentRoutesConfig = Readonly<Record<string, Readonly<Record<string, string>>>>;

export type ConfiguredRoute =
  | Readonly<{ kind: "claude"; label: string; settingsFile: string }>
  | Readonly<{ kind: "codex"; label: string; modelProvider: string }>;

type ResolvedRoute =
  | Readonly<{ route: "none" }>
  | Readonly<{ route: "configured"; target: ConfiguredRoute }>
  | Readonly<{ route: "unusable"; reason: LaunchRouteUnusableReason }>;

/** A settings file is read only to check its shape, up to this many bytes. */
const MAX_SETTINGS_FILE_BYTES = 64 * 1024;

const REQUIRED_KEYS: Readonly<Record<SupportedAgentKind, readonly string[]>> = {
  claude: ["label", "settingsFile"],
  codex: ["label", "modelProvider"],
  muse: [],
  gemini: [],
};

export type SettingsFileReader = (path: string) => LaunchRouteUnusableReason | undefined;

/**
 * Checks that a Claude settings file is a JSON object of at most 64 KiB whose `env`, when present, is
 * an object of strings. The contents and any parse error are discarded, never logged.
 */
function readSettings(path: string): LaunchRouteUnusableReason | Readonly<Record<string, unknown>> {
  if (!isAbsolute(path)) {
    return "route-target-not-absolute";
  }
  try {
    if (!statSync(path).isFile()) {
      return "route-target-not-file";
    }
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "route-target-missing" : "route-target-unreadable";
  }
  let bytes: Buffer;
  try {
    bytes = readAtMost(path, MAX_SETTINGS_FILE_BYTES + 1);
  } catch {
    return "route-target-unreadable";
  }
  if (bytes.length > MAX_SETTINGS_FILE_BYTES) {
    return "route-target-invalid";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return "route-target-invalid";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "route-target-invalid";
  }
  const settings = parsed as Record<string, unknown>;
  const env = settings.env;
  if (env === undefined) {
    return settings;
  }
  if (typeof env !== "object" || env === null || Array.isArray(env)) {
    return "route-target-invalid";
  }
  return Object.values(env).every((value) => typeof value === "string") ? settings : "route-target-invalid";
}

function checkSettingsFile(path: string): LaunchRouteUnusableReason | undefined {
  const reading = readSettings(path);
  return typeof reading === "string" ? reading : undefined;
}

function readAtMost(path: string, byteLimit: number): Buffer {
  const descriptor = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(byteLimit);
    let filled = 0;
    while (filled < byteLimit) {
      const read = readSync(descriptor, buffer, filled, byteLimit - filled, null);
      if (read === 0) {
        break;
      }
      filled += read;
    }
    return buffer.subarray(0, filled);
  } finally {
    closeSync(descriptor);
  }
}

function resolveStaticRoute(kind: SupportedAgentKind, entry: Readonly<Record<string, string>>): ResolvedRoute {
  // These harnesses have no configurable route target.
  if (kind === "muse" || kind === "gemini") {
    return { route: "none" };
  }
  const required = REQUIRED_KEYS[kind];
  const keys = Object.keys(entry);
  if (keys.some((key) => !required.includes(key))) {
    return { route: "unusable", reason: "unknown-route-key" };
  }
  if (required.some((key) => !Object.hasOwn(entry, key))) {
    return { route: "unusable", reason: "missing-route-key" };
  }
  const label = entry.label ?? "";
  if (!LAUNCH_ROUTE_LABEL_PATTERN.test(label)) {
    return { route: "unusable", reason: "bad-label" };
  }
  if (kind === "claude") {
    const settingsFile = entry.settingsFile ?? "";
    // Never resolved against a working directory: the connector's cwd is not the operator's.
    if (!isAbsolute(settingsFile)) {
      return { route: "unusable", reason: "route-target-not-absolute" };
    }
    return { route: "configured", target: { kind, label, settingsFile } };
  }
  const modelProvider = entry.modelProvider ?? "";
  if (!LAUNCH_ROUTE_PROVIDER_PATTERN.test(modelProvider)) {
    return { route: "unusable", reason: "bad-provider-name" };
  }
  return { route: "configured", target: { kind, label, modelProvider } };
}

/**
 * The machine's launch routes, checked once from config at start and re-checked against the
 * settings file every time a route is read, so a file removed after start stops being used.
 */
export class LaunchRouteTable {
  private readonly routes: Readonly<Record<SupportedAgentKind, ResolvedRoute>>;
  private readonly readSettingsFile: SettingsFileReader;

  public constructor(config: AgentRoutesConfig | undefined, readSettingsFile: SettingsFileReader = checkSettingsFile) {
    this.readSettingsFile = readSettingsFile;
    const entries = Object.entries(config ?? {});
    // A misspelled CLI name fails both routes closed, since the operator meant one of them.
    const unknownName = entries.some(([name]) => !SUPPORTED_AGENT_KINDS.some((kind) => kind === name));
    const routeFor = (kind: SupportedAgentKind): ResolvedRoute => {
      if (unknownName) {
        return { route: "unusable", reason: "unknown-route-key" };
      }
      const entry = config?.[kind];
      return entry === undefined ? { route: "none" } : resolveStaticRoute(kind, entry);
    };
    this.routes = { claude: routeFor("claude"), codex: routeFor("codex"), muse: routeFor("muse"), gemini: { route: "none" } };
  }

  private current(kind: SupportedAgentKind): ResolvedRoute {
    const route = this.routes[kind];
    if (route.route !== "configured" || route.target.kind !== "claude") {
      return route;
    }
    const reason = this.readSettingsFile(route.target.settingsFile);
    return reason === undefined ? route : { route: "unusable", reason };
  }

  /** The target a route points at, for the harness report to read a base URL from. Never sent. */
  public configuredTarget(kind: SupportedAgentKind): ConfiguredRoute | "none" | "unusable" {
    const route = this.current(kind);
    return route.route === "configured" ? route.target : route.route;
  }

  /** What the hello and every heartbeat report: labels and reason codes only, never a path. */
  public report(): LaunchRoutes {
    const report: Partial<Record<SupportedAgentKind, LaunchRoute>> = {};
    for (const kind of SUPPORTED_AGENT_KINDS) {
      const route = this.current(kind);
      report[kind] = route.route === "configured"
        ? { route: "configured", label: route.target.label }
        : route;
    }
    return report;
  }

  private readonly revisionKey = randomBytes(32);

  public managedSelection(kind: SupportedAgentKind): { route: ManagedRoute; settings?: Readonly<Record<string, unknown>> } | undefined {
    // Muse has no way in but the gateway.
    if (kind === "muse") return undefined;
    const selected = this.routes[kind];
    if (selected.route === "unusable") return undefined;
    const target = selected.route === "configured" ? selected.target : undefined;
    if (target?.kind === "codex") return undefined;
    const settings = target === undefined ? undefined : readSettings(target.settingsFile);
    if (typeof settings === "string") return undefined;
    const label = selected.route === "configured" ? selected.target.label : "Own login";
    // A public revision must not expose settings secrets through a guessable hash.
    const revision = createHmac("sha256", this.revisionKey).update(JSON.stringify([kind, label, settings])).digest("hex");
    const native = kind === "gemini" ? kind : undefined;
    return { route: { label, revision, ...(native === undefined ? {} : { native }) }, ...(settings === undefined ? {} : { settings }) };
  }

  /** The route's own arguments, spelled by the connector and placed first on the launch line. */
  public launchArgs(kind: string): LaunchFlagOutcome {
    const agentKind = SUPPORTED_AGENT_KINDS.find((candidate) => candidate === kind);
    if (agentKind === undefined) {
      return { accepted: true, flags: [] };
    }
    const route = this.current(agentKind);
    if (route.route === "none") {
      return { accepted: true, flags: [] };
    }
    if (route.route === "unusable") {
      return { accepted: false, reason: `the ${agentKind} launch route is unusable: ${route.reason}` };
    }
    const target = route.target;
    return target.kind === "claude"
      ? { accepted: true, flags: ["--settings", target.settingsFile] }
      // A TOML literal string: herdr's Windows codex launch passes through PowerShell 5.1, which strips
      // embedded double quotes, and the provider pattern admits no quote of either kind.
      : { accepted: true, flags: ["-c", `model_provider='${target.modelProvider}'`] };
  }
}
