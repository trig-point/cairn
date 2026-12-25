#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";

import { GITHUB_WEB_ORIGIN } from "../packages/contract/src/config-values.ts";
import { REPOSITORY } from "./archive-names.mts";
import { isMainModule } from "./main-module.mts";

const REHEARSAL_PREFIX = "cairn-rehearsal-";
export const DEFAULT_BASE = "ghcr.io/cirruslabs/macos-sequoia-base:latest";
export const DOWNLOADS_URL = `${GITHUB_WEB_ORIGIN}/${REPOSITORY}/releases/latest`;
export const CLEAN_COMMAND = "node scripts/rehearse-mac-install.mts clean";
const USAGE = "Usage: node scripts/rehearse-mac-install.mts [--base <image>] [--pull] [--keep] [--vnc | --vnc-experimental] | clean";
const REHEARSAL_NAME = /^cairn-rehearsal-[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/u;
const CIRRUS_MACOS_IMAGE = /^ghcr\.io\/cirruslabs\/macos-[a-z]+-(?:base|vanilla)(?::[A-Za-z0-9._-]+|@sha256:[0-9a-f]{64})$/u;
const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;

export type RehearsalSignal = keyof typeof SIGNAL_EXIT_CODES;
export type CaptureResult = { code: number; stdout: string; stderr: string };
export type TartRunner = {
  /** Runs a non-interactive `tart` command and captures its output. */
  capture: (args: string[]) => Promise<CaptureResult>;
  /** Runs `tart run` or `tart pull` with the terminal attached and resolves to its exit code. */
  attach: (args: string[]) => Promise<number>;
};
export type RehearsalDeps = {
  platform: string;
  tart: TartRunner;
  now(): Date;
  randomSuffix(): string;
  /** Subscribes to SIGINT and SIGTERM; returns the unsubscribe function. */
  onSignal(handler: (signal: RehearsalSignal) => void): () => void;
  print(line: string): void;
};
export type TartRow = { Name: string; Source: string; Running: boolean };

export class TartMissingError extends Error {}
export class RefusedNameError extends Error {}
class InventoryError extends Error {}

/** The one guard: true only for names matching the format `rehearsalName` creates. */
export function isRehearsalName(name: unknown): name is string {
  return typeof name === "string" && REHEARSAL_NAME.test(name);
}

function rehearsalName(now: Date, suffix: string): string {
  const stamp = now.toISOString().replace(/[-:]/gu, "").replace("T", "-").slice(0, 15);
  const name = `${REHEARSAL_PREFIX}${stamp}-${suffix}`;
  if (!isRehearsalName(name)) throw new RefusedNameError("Refused a generated VM name");
  return name;
}

/** Stops or deletes a VM only if the guard accepts its name; rejected names never reach the runner. */
export async function guardedTart(tart: TartRunner, verb: "stop" | "delete", name: string): Promise<CaptureResult> {
  if (!isRehearsalName(name)) throw new RefusedNameError(`Refused to ${verb} ${JSON.stringify(name)}`);
  return tart.capture([verb, name]);
}

export function parseInventory(text: string): TartRow[] {
  let rows: unknown;
  try {
    rows = JSON.parse(text);
  } catch {
    throw new InventoryError("Could not read tart list output");
  }
  if (!Array.isArray(rows) || !rows.every((row: unknown): row is TartRow => row !== null && typeof row === "object"
    && "Name" in row && typeof row.Name === "string" && "Source" in row && typeof row.Source === "string"
    && "Running" in row && typeof row.Running === "boolean")) throw new InventoryError("Could not read tart list output");
  return rows;
}

/** Prefers the default Sequoia base, else the alphabetically first cached Cirrus Labs macOS image. Local VMs never qualify. */
export function pickBase(rows: TartRow[]): string | undefined {
  const names = rows.filter(row => row.Source === "OCI" && CIRRUS_MACOS_IMAGE.test(row.Name)).map(row => row.Name).sort();
  return names.includes(DEFAULT_BASE) ? DEFAULT_BASE : names[0];
}

type Options = { command: "run"; base: string | undefined; pull: boolean; keep: boolean; display: string[] } | { command: "clean" };

function parseOptions(argv: string[]): Options | undefined {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: {
      base: { type: "string" }, pull: { type: "boolean" }, keep: { type: "boolean" }, vnc: { type: "boolean" }, "vnc-experimental": { type: "boolean" },
    } });
  } catch {
    return undefined;
  }
  const { values, positionals } = parsed;
  if (positionals.length === 1 && positionals[0] === "clean") return Object.keys(values).length === 0 ? { command: "clean" } : undefined;
  if (positionals.length > 0 || (values.vnc === true && values["vnc-experimental"] === true)) return undefined;
  if (values.base !== undefined && (values.base === "" || values.base.startsWith("-"))) return undefined;
  const display = values.vnc === true ? ["--vnc"] : values["vnc-experimental"] === true ? ["--vnc-experimental"] : [];
  return { command: "run", base: values.base, pull: values.pull === true, keep: values.keep === true, display };
}

async function listVms(tart: TartRunner): Promise<TartRow[]> {
  const result = await tart.capture(["list", "--format", "json"]);
  if (result.code !== 0) throw new InventoryError("tart list failed");
  return parseInventory(result.stdout);
}

/** Stops the VM if running, then deletes it; "absent" means no VM of that name existed. */
async function removeVm(tart: TartRunner, name: string): Promise<"absent" | "deleted" | "failed"> {
  const row = (await listVms(tart)).find(entry => entry.Name === name);
  if (row === undefined) return "absent";
  if (row.Running) await guardedTart(tart, "stop", name);
  return (await guardedTart(tart, "delete", name)).code === 0 ? "deleted" : "failed";
}

async function clean(deps: RehearsalDeps): Promise<number> {
  const targets = (await listVms(deps.tart)).filter(row => row.Source === "local" && isRehearsalName(row.Name));
  let removed = 0;
  for (const row of targets) {
    if (row.Running) await guardedTart(deps.tart, "stop", row.Name);
    if ((await guardedTart(deps.tart, "delete", row.Name)).code === 0) removed += 1;
    else deps.print(`Could not delete ${row.Name}`);
  }
  deps.print(`Removed ${removed} rehearsal VMs`);
  return removed === targets.length ? 0 : 1;
}

async function chooseBase(deps: RehearsalDeps, options: { base: string | undefined; pull: boolean }): Promise<string | undefined> {
  if (options.pull) {
    const image = options.base ?? DEFAULT_BASE;
    deps.print(`Pulling ${image}`);
    if (await deps.tart.attach(["pull", image]) !== 0) {
      deps.print(`Pull failed for ${image}`);
      return undefined;
    }
    return image;
  }
  if (options.base !== undefined) return options.base;
  const cached = pickBase(await listVms(deps.tart));
  if (cached === undefined) deps.print("No cached macOS base image; rerun with --pull or --base <image>");
  return cached;
}

async function rehearse(deps: RehearsalDeps, options: Extract<Options, { command: "run" }>): Promise<number> {
  const base = await chooseBase(deps, options);
  if (base === undefined) return 1;
  const name = rehearsalName(deps.now(), deps.randomSuffix());
  if ((await listVms(deps.tart)).some(row => row.Name === name)) {
    deps.print(`VM ${name} already exists`);
    return 1;
  }
  let received: RehearsalSignal | undefined;
  let started = false;
  // A signal during the run stops the VM so `tart run` returns and the `finally` block cleans up.
  const unsubscribe = deps.onSignal(signal => {
    received ??= signal;
    if (started) guardedTart(deps.tart, "stop", name).catch(() => undefined);
  });
  let runCode = 1;
  try {
    deps.print(`Cloning ${base} to ${name}`);
    const cloned = await deps.tart.capture(["clone", base, name]);
    if (received !== undefined) return SIGNAL_EXIT_CODES[received];
    if (cloned.code !== 0) {
      const reason = cloned.stderr.trim().split("\n")[0] ?? "";
      deps.print(reason === "" ? "Clone failed" : `Clone failed: ${reason}`);
      return 1;
    }
    deps.print(`Installer: ${DOWNLOADS_URL}`);
    started = true;
    runCode = await deps.tart.attach(["run", name, ...options.display]);
  } finally {
    const removable = !options.keep || !started;
    const outcome = removable ? await removeVm(deps.tart, name).catch(() => "failed" as const) : undefined;
    if (outcome === "failed") {
      deps.print(`Could not delete ${name}`);
      deps.print(`Run: ${CLEAN_COMMAND}`);
      runCode = -1;
    } else if (outcome === "deleted") {
      deps.print(`Deleted ${name}`);
    } else if (!removable) {
      deps.print(`Kept ${name}`);
      deps.print(`Remove it with: ${CLEAN_COMMAND}`);
    }
    unsubscribe();
  }
  if (runCode === -1) return 1;
  if (received !== undefined) return SIGNAL_EXIT_CODES[received];
  return runCode;
}

export async function main(argv: string[], deps: RehearsalDeps): Promise<number> {
  if (deps.platform !== "darwin") {
    deps.print("This command runs only on macOS");
    return 1;
  }
  const options = parseOptions(argv);
  if (options === undefined) {
    deps.print(USAGE);
    return 2;
  }
  try {
    await deps.tart.capture(["--version"]);
    return options.command === "clean" ? await clean(deps) : await rehearse(deps, options);
  } catch (error) {
    if (error instanceof TartMissingError) deps.print("Install Tart: brew install cirruslabs/cli/tart");
    else if (error instanceof InventoryError || error instanceof RefusedNameError) deps.print(error.message);
    else throw error;
    return 1;
  }
}

function settle(child: ReturnType<typeof spawn>, resolve: (code: number) => void, reject: (error: Error) => void): void {
  child.once("error", (error: NodeJS.ErrnoException) => reject(error.code === "ENOENT" ? new TartMissingError("tart is not on PATH") : error));
  child.once("close", code => resolve(code ?? 1));
}

const realTart: TartRunner = {
  capture: args => new Promise((resolve, reject) => {
    const child = spawn("tart", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    settle(child, code => resolve({ code, stdout, stderr }), reject);
  }),
  attach: args => new Promise((resolve, reject) => {
    const child = spawn("tart", args, { stdio: "inherit", windowsHide: true });
    settle(child, resolve, reject);
  }),
};

if (isMainModule(process.argv[1], import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), {
    platform: process.platform,
    tart: realTart,
    now: () => new Date(),
    randomSuffix: () => randomBytes(2).toString("hex"),
    onSignal: handler => {
      const onInterrupt = (): void => handler("SIGINT");
      const onTerminate = (): void => handler("SIGTERM");
      process.on("SIGINT", onInterrupt);
      process.on("SIGTERM", onTerminate);
      return () => {
        process.off("SIGINT", onInterrupt);
        process.off("SIGTERM", onTerminate);
      };
    },
    print: line => { process.stdout.write(`${line}\n`); },
  });
}
