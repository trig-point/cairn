import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { CODEX_HOOK_PREFIX } from "./codex-hook-registration.ts";
import { CODEX_PROFILE_DISPATCHER, runCodexProfileHook } from "./codex-profile-hook.ts";
import { quoteForPosixShell } from "./environment-probe.ts";
import { isRecord } from "./transcript/codex/app-server.ts";

export const CODEX_PROFILE_HOOK_MATCHER = "^(?:Bash|exec_command|shell_command)$";
export const CODEX_PROFILE_HOOK_TIMEOUT = 60;
const HASH = /^[a-f0-9]{64}$/u;
const RELEASE = /^cairn-[a-f0-9]{40}$/u;
const LOCKED_NODE = /^node-v\d+\.\d+\.\d+$/u;
const HOOK_COMMAND_START = "NODE_OPTIONS= NODE_PATH= ";
const RUN_HOOK = runCodexProfileHook.name;

export type HookRuntimePaths = { node: string; dispatcher: string };
export type HookRuntime = HookRuntimePaths & { nodeHash: string; dispatcherHash: string; versioned: boolean };
export const currentHookPaths: HookRuntimePaths = { node: process.execPath, dispatcher: CODEX_PROFILE_DISPATCHER };

function runtimeDigest(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function hookLauncher(runtime: HookRuntimePaths): string {
  return `import { ${RUN_HOOK} } from ${JSON.stringify(pathToFileURL(runtime.dispatcher).href)};\n`
    + `${RUN_HOOK}(process.argv[2]);\n`;
}

export function installedHookLauncher(owner: string, runtime: HookRuntime): string {
  const { node, dispatcher, nodeHash, dispatcherHash } = runtime;
  const key = runtimeDigest(JSON.stringify([node, dispatcher, nodeHash, dispatcherHash]));
  return join(owner, runtime.versioned ? `dispatch-${key}.mjs` : "dispatch.mjs");
}

export function profileHookGroup(owner: string, installedDispatcher: string, node: string) {
  // Codex only denies exit 2 when the hook writes a reason to stderr.
  const command = `${HOOK_COMMAND_START}${quoteForPosixShell(node)} ${quoteForPosixShell(installedDispatcher)} ${quoteForPosixShell(owner)} >/dev/null 2>&1`
    + ` || { printf '%s\\n' '${CODEX_HOOK_PREFIX}: refusing tool' >&2; exit 2; }`;
  return { matcher: CODEX_PROFILE_HOOK_MATCHER, hooks: [{ type: "command", command, timeout: CODEX_PROFILE_HOOK_TIMEOUT }] };
}

export function groupForRuntime(owner: string, runtime: HookRuntime) {
  return profileHookGroup(owner, installedHookLauncher(owner, runtime), runtime.node);
}

export function exactHookGroup(owner: string, runtime: HookRuntime, value: unknown): boolean {
  return isDeepStrictEqual(value, groupForRuntime(owner, runtime));
}

export function readHookRuntime(paths: HookRuntimePaths, versioned = false): HookRuntime {
  return { ...paths, nodeHash: runtimeDigest(readFileSync(paths.node)),
    dispatcherHash: runtimeDigest(readFileSync(paths.dispatcher)), versioned };
}

export function runtimeBinding(runtime: HookRuntime) {
  return [hookLauncher(runtime), runtime.dispatcherHash, runtime.nodeHash];
}

function hasCanonicalPath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && normalize(value) === value && !value.includes("\0");
}

export function parseHookRuntime(value: unknown): HookRuntime {
  if (!isRecord(value) || !hasCanonicalPath(value.node) || !hasCanonicalPath(value.dispatcher)
    || typeof value.nodeHash !== "string" || !HASH.test(value.nodeHash)
    || typeof value.dispatcherHash !== "string" || !HASH.test(value.dispatcherHash) || typeof value.versioned !== "boolean") {
    throw new Error("Invalid Codex hook runtime record.");
  }
  return { node: value.node, dispatcher: value.dispatcher,
    nodeHash: value.nodeHash, dispatcherHash: value.dispatcherHash, versioned: value.versioned };
}

export function readLegacyHookPaths(owner: string, launcher: string, group: unknown): HookRuntimePaths {
  const importLine = `import { ${RUN_HOOK} } from `;
  const [line] = launcher.split("\n", 1);
  if (!line?.startsWith(importLine) || !line.endsWith(";") || !isRecord(group) || !Array.isArray(group.hooks)
    || !isRecord(group.hooks[0]) || typeof group.hooks[0].command !== "string") throw runtimeChanged();
  const literal: unknown = JSON.parse(line.slice(importLine.length, -1));
  const quote = /^'((?:[^']|'\\'')*)' /u.exec(group.hooks[0].command.slice(HOOK_COMMAND_START.length));
  if (typeof literal !== "string" || quote?.[1] === undefined) throw runtimeChanged();
  const paths = { node: quote[1].replaceAll("'\\''", "'"), dispatcher: fileURLToPath(literal) };
  if (!hasCanonicalPath(paths.node) || hookLauncher(paths) !== launcher
    || !isDeepStrictEqual(group, profileHookGroup(owner, join(owner, "dispatch.mjs"), paths.node))) throw runtimeChanged();
  return paths;
}

function releaseTools(path: string): string | undefined {
  const dist = dirname(path);
  const connector = dirname(dist);
  const packages = dirname(connector);
  const release = dirname(packages);
  const releases = dirname(release);
  if (path !== join(dist, "codex-profile-hook.js") || basename(dist) !== "dist" || basename(connector) !== "connector"
    || basename(packages) !== "packages" || !RELEASE.test(basename(release)) || basename(releases) !== "releases") return undefined;
  return dirname(releases);
}

function nodeTools(path: string): string | undefined {
  const bin = dirname(path);
  const version = dirname(bin);
  if (basename(path) !== "node" || basename(bin) !== "bin" || !LOCKED_NODE.test(basename(version))) return undefined;
  return dirname(version);
}

export function checkRuntimeLayout(previous: HookRuntimePaths, next: HookRuntimePaths): void {
  const tools = releaseTools(next.dispatcher);
  if (tools === undefined || releaseTools(previous.dispatcher) !== tools || nodeTools(previous.node) !== tools
    || nodeTools(next.node) !== tools) throw runtimeChanged();
}

export function checkRuntimeFiles(paths: HookRuntimePaths): void {
  for (const path of [paths.node, paths.dispatcher]) {
    if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw runtimeChanged();
  }
}

export function runtimePathsMoved(previous: HookRuntimePaths, next: HookRuntimePaths): boolean {
  return previous.node !== next.node || previous.dispatcher !== next.dispatcher;
}

export function verifyRuntimeMove(previous: HookRuntime, next: HookRuntime): void {
  checkRuntimeLayout(previous, next);
  if (!runtimePathsMoved(previous, next) || (previous.node === next.node && previous.nodeHash !== next.nodeHash)
    || (previous.dispatcher === next.dispatcher && previous.dispatcherHash !== next.dispatcherHash)) throw runtimeChanged();
}

export function runtimeChanged(): Error {
  return new Error("Managed Codex hook runtime changed.");
}
