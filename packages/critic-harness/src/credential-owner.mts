#!/usr/bin/env node
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { loadConfig } from "@cairn/contract/config";
import { JUDGE_HANDOFF_ENV } from "@cairn/contract/review-history-tools";
import {
  createCredentialDirectory, credentialOwnerRoot, credentialToken, prepareOwnerCredential, sweepOwnerCredentials,
} from "./credential-owner-files.ts";
import { readFleetCredential, withFleetCredentialDirectory } from "./fleet-credential-source.ts";
import { credentialEndpoint, directoryStamp, HANDOFF_LIFETIME_MS, HEADER_NAME, type CredentialKind } from "./seat-credential.ts";

const routeVariables: Record<CredentialKind, { header: string; base: string }> = {
  gateway: { header: "CAIRN_REVIEW_GATEWAY_HEADER_FILE", base: "CAIRN_REVIEW_GATEWAY_BASE_URL" },
  direct: { header: "CAIRN_REVIEW_GOOGLE_HEADER_FILE", base: "CAIRN_REVIEW_GOOGLE_BASE_URL" },
  openrouter: { header: "CAIRN_REVIEW_OPENROUTER_HEADER_FILE", base: "CAIRN_REVIEW_OPENROUTER_BASE_URL" },
};
const shutdownSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const windows = process.platform === "win32";
class WindowsOwnerRefusal extends Error {}

const windowsEnvironment = {
  SystemRoot: "Windows system directory",
  SystemDrive: "Windows system volume",
  WINDIR: "Windows installation directory",
  USERPROFILE: "Account home",
  APPDATA: "Roaming application settings",
  LOCALAPPDATA: "Local application settings",
  TEMP: "System temporary files",
  TMP: "Tool temporary files",
  ProgramData: "Machine application settings",
  ProgramFiles: "Installed programs",
  ComSpec: "System command interpreter location",
  PATHEXT: "Windows executable extensions",
  USERNAME: "Account name",
  HOMEDRIVE: "Added by Node on win32",
  HOMEPATH: "Added by Node on win32",
  LOGONSERVER: "Added by Node on win32",
  PATH: "Added by Node on win32",
  USERDOMAIN: "Added by Node on win32",
};

function windowsConsumerEnvironment(tokens: string[], handoff: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const inherited = new Map(Object.entries(process.env).map(([key, value]) => [key.toLowerCase(), value]));
  const childEnv = Object.assign(Object.fromEntries(Object.keys(windowsEnvironment).flatMap(key => {
    const value = inherited.get(key.toLowerCase());
    return value === undefined ? [] : [[key, value]];
  })), handoff);
  if ([...Object.keys(childEnv), ...Object.values(childEnv)].some(value => tokens.some(token => value?.includes(token)))) {
    throw new WindowsOwnerRefusal("Windows consumer environment contains a credential");
  }
  return childEnv;
}

function credentialFreeValues(environment: NodeJS.ProcessEnv, tokens: string[]): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment).filter(([, value]) => !tokens.some(token => value?.includes(token))));
}

function yoSecret(environment: NodeJS.ProcessEnv, tokens: string[]): string | undefined {
  if (environment.YO_PROXY_SECRET !== undefined) return credentialToken(environment.YO_PROXY_SECRET);
  try {
    const { HOME, PATH, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_STATE_HOME } = environment;
    const output = execFileSync("yo", ["llm", "proxy", "secret"], {
      env: credentialFreeValues({ HOME, PATH, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_STATE_HOME }, tokens),
      encoding: "utf8", maxBuffer: 2048, timeout: 5000, killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    });
    return credentialToken(output.replace(/\r?\n$/u, ""));
  } catch {
    return undefined;
  }
}

function consumerEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { HOME, USER, PATH, TMPDIR, LANG, LC_ALL, TERM, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_STATE_HOME, CAIRN_RUN_ID } = environment;
  const { CRITIC_BILLING, CODEX_HOME, CLAUDE_CONFIG_DIR, MODELS_ENV } = environment;
  return { HOME, USER, PATH, TMPDIR, LANG, LC_ALL, TERM, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_STATE_HOME, CAIRN_RUN_ID,
    CRITIC_BILLING, CODEX_HOME, CLAUDE_CONFIG_DIR, MODELS_ENV };
}

type OwnerRoute = { endpoint: URL; baseUrl: string };

function ownerRoutes(arguments_: string[], environment: NodeJS.ProcessEnv, fleet: boolean) {
  const routes = new Map<CredentialKind, OwnerRoute | null>();
  const addRoute = (kind: CredentialKind, baseUrl: string) => {
    try { routes.set(kind, { endpoint: credentialEndpoint(kind, baseUrl), baseUrl }); }
    catch { routes.set(kind, null); }
  };
  for (let index = 0; index < arguments_.length; index += 1) {
    const option = arguments_[index];
    const value = arguments_[index + 1];
    const hasValue = value && !value.startsWith("--");
    if (option === "--fleet-gateway" && !routes.has("gateway") && hasValue) {
      const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/v1$/u.exec(value)?.[1];
      if (!port || Number(port) === 80 || Number(port) > 65535) throw new Error("Invalid fleet gateway URL");
      routes.set("gateway", { endpoint: credentialEndpoint("gateway", value), baseUrl: value });
      index += 1;
    } else if (option === "--gateway" && !fleet && !routes.has("gateway")) {
      const origin = environment.YO_PROXY_URL ?? "http://127.0.0.1:4141";
      addRoute("gateway", origin.replace(/\/$/u, "") + "/v1");
    } else if (option === "--google" && !routes.has("direct") && hasValue) {
      addRoute("direct", value);
      index += 1;
    } else if (option === "--openrouter" && !routes.has("openrouter") && hasValue) {
      addRoute("openrouter", value);
      index += 1;
    } else {
      throw new Error("Invalid credential owner arguments");
    }
  }
  return routes;
}

function windowsConsumerCommand(command: string, childArgs: string[]): string {
  if (isAbsolute(command) && [".js", ".mjs"].includes(extname(command).toLowerCase())) {
    childArgs.unshift(command);
    command = process.execPath;
  }
  const entry = childArgs[0];
  if (!isAbsolute(command) || basename(command).toLowerCase() !== "node.exe" ||
      !entry || !isAbsolute(entry) || ![".js", ".mjs"].includes(extname(entry).toLowerCase())) {
    throw new WindowsOwnerRefusal("Windows consumer requires an absolute node.exe and JavaScript entry");
  }
  return command;
}

function waitForConsumer(command: string, args: string[], env: NodeJS.ProcessEnv, onChild: (child: ChildProcess) => void,
  onClose: () => void): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    // The Windows consumer shares Ctrl+C with the owner and drains its own jobs.
    const child = spawn(command, args, { env, stdio: "inherit", detached: !windows, windowsHide: true });
    onChild(child);
    child.once("error", reject);
    child.once("close", code => { onClose(); resolve(code ?? 1); });
  });
}

function ownerSignal(stop: (signal: NodeJS.Signals) => void, grace: number) {
  let stopping = false;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const handlers = shutdownSignals.map(signal => {
    const handler = () => {
      if (stopping) return stop("SIGKILL");
      stopping = true;
      if (!windows) stop(signal);
      escalation = setTimeout(() => stop("SIGKILL"), grace);
      escalation.unref();
    };
    process.on(signal, handler);
    return handler;
  });
  return {
    stopping: () => stopping,
    consumerClosed: () => { if (stopping && !windows) stop("SIGKILL"); },
    close() {
      clearTimeout(escalation);
      shutdownSignals.forEach((signal, index) => process.removeListener(signal, handlers[index]!));
    },
  };
}

type PendingCredential = { directory: string; stamp: string; publish: (recheck?: () => void) => string };

function publishOwnerCredentials(pending: PendingCredential[], fleet: boolean, onPublish: () => void): void {
  for (const { directory, stamp, publish } of pending) {
    onPublish();
    if (fleet) withFleetCredentialDirectory(directory, true, (info, recheck) => {
      if (directoryStamp(info) !== stamp) throw new Error("Seat credential directory changed");
      publish(recheck);
    });
    else publish();
  }
}

function verifyFleetPublication(directory: string, stamp: string): void {
  withFleetCredentialDirectory(directory, true, info => {
    if (directoryStamp(info) !== stamp) throw new Error("Seat credential directory changed");
  });
}

function configureFleetPublication(routes: ReadonlyMap<CredentialKind, OwnerRoute | null>, environment: NodeJS.ProcessEnv,
  tokens: string[]): void {
  if (routes.get("direct")) tokens.push(...scrubValues([environment.GEMINI_API_KEY, environment.GOOGLE_API_KEY]));
  if (routes.get("openrouter")) tokens.push(...scrubValues([environment.OPENROUTER_API_KEY]));
}

function routeCredential(kind: CredentialKind, environment: NodeJS.ProcessEnv, tokens: string[], required: boolean): string | undefined {
  const token = kind === "gateway" ? yoSecret(environment, tokens)
    : credentialToken(kind === "openrouter" ? environment.OPENROUTER_API_KEY?.trim() : environment.GEMINI_API_KEY);
  if (required && !token) throw new Error("Judge credential is unavailable");
  return token;
}

async function judgeStateRoot(routes: ReadonlyMap<CredentialKind, OwnerRoute | null>, environment: NodeJS.ProcessEnv): Promise<string> {
  if (routes.size !== 1 || routes.has("direct") || !routes.values().next().value) {
    throw new Error("Judge handoff requires one paid route");
  }
  const stateRoot = (await loadConfig({ environment })).connector?.paths.stateRoot;
  if (stateRoot === undefined) throw new Error("Judge connector is not configured");
  return stateRoot;
}

function handoffVariables(kind: CredentialKind, route: OwnerRoute, directory: string, reference: string | undefined) {
  const { header, base } = routeVariables[kind];
  return reference === undefined ? { [header]: join(directory, HEADER_NAME), [base]: route.baseUrl }
    : { [JUDGE_HANDOFF_ENV]: reference };
}

function verifyLaunchData(values: (string | undefined)[], tokens: string[]): void {
  if (values.some(value => tokens.some(token => value?.includes(token)))) {
    throw new Error("Credential owner refused consumer launch data");
  }
}

function shutdownGrace(command: string, args: string[]): number {
  if (windows) return 15_000;
  const program = basename(command);
  const entry = program === "node" ? args.findIndex(arg => ["bin.js", "cairn"].includes(basename(arg))) : -1;
  const calibration = (program === "cairn" || entry >= 0) &&
    args.some((arg, index) => index > entry && arg === "review-panel" && args[index + 1] === "calibrate");
  return calibration ? 660_000 : 3_000;
}

function removeOwnedCredentials(owned: Map<string, string>): boolean {
  let failed = false;
  for (const [directory, stamp] of owned) {
    try {
      const info = lstatSync(directory, { bigint: true });
      if (!info.isDirectory() || directoryStamp(info) !== stamp) {
        if (windows) { owned.delete(directory); continue; }
        throw new Error("Seat credential directory changed");
      }
      rmSync(directory, { recursive: true, force: true, ...(windows && { maxRetries: 3, retryDelay: 50 }) });
      owned.delete(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed = true;
      else if (windows) owned.delete(directory);
    }
  }
  return failed;
}

function ownerProcessSignal(child: ChildProcess | undefined, signal: NodeJS.Signals): void {
  if (child?.pid === undefined) return;
  try { process.kill(windows ? child.pid : -child.pid, signal); }
  catch { /* The process group may have exited before the signal reached it. */ }
}

async function ownerLaunch(arguments_: string[], environment: NodeJS.ProcessEnv, fleet: boolean) {
  const separator = arguments_.indexOf("--");
  let command = arguments_[separator + 1];
  if (separator < 1 || !command) throw new Error("Expected owner routes and a consumer command");
  const childArgs = arguments_.slice(separator + 2);
  if (windows) {
    for (const option of ["--judge-handoff", "--openrouter", "--fleet-gateway", "--gateway"]) {
      if (arguments_.slice(0, separator).some(argument => argument.split("=")[0] === option)) {
        throw new WindowsOwnerRefusal(option + (option.endsWith("gateway") ? " is unavailable on Windows until PR 2" : " is unavailable on Windows"));
      }
    }
    command = windowsConsumerCommand(command, childArgs);
  }
  const judgeHandoff = arguments_[0] === "--judge-handoff";
  if (judgeHandoff && fleet) throw new Error("Judge handoff requires an owner route");
  const routes = ownerRoutes(arguments_.slice(judgeHandoff ? 1 : 0, separator), environment, fleet);
  const stateRoot = judgeHandoff ? await judgeStateRoot(routes, environment) : undefined;
  return { command, childArgs, routes, stateRoot };
}

async function runOwner(arguments_: string[], environment: NodeJS.ProcessEnv, fleet: boolean, tokens: string[]): Promise<number> {
  const { command, childArgs, routes, stateRoot } = await ownerLaunch(arguments_, environment, fleet);
  if (windows) windowsConsumerEnvironment(tokens);
  const fleetToken = fleet ? readFleetCredential() : undefined;
  if (fleetToken) tokens.push(fleetToken);
  const argv = [command, ...childArgs];
  verifyLaunchData(argv, tokens);
  const handoffEnv: NodeJS.ProcessEnv = {};
  const owned = new Map<string, string>();
  let child: ChildProcess | undefined;
  let exitCode: number;
  let cleanupFailed = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const cleanup = () => { cleanupFailed = removeOwnedCredentials(owned) || cleanupFailed; };
  const signals = ownerSignal(signal => ownerProcessSignal(child, signal), shutdownGrace(command, childArgs));
  try {
    const verifyPath = (path: string) => verifyLaunchData([path], tokens);
    const root = credentialOwnerRoot(verifyPath, stateRoot);
    if (!windows && stateRoot === undefined) handoffEnv.TMPDIR = dirname(root);
    const pending: PendingCredential[] = [];
    const prepare = (kind: CredentialKind, route: OwnerRoute, token: string) => {
      const directory = createCredentialDirectory(root, verifyPath);
      const stamp = directoryStamp(lstatSync(directory, { bigint: true }));
      owned.set(directory, stamp);
      const reference = stateRoot === undefined ? undefined : basename(directory);
      Object.assign(handoffEnv, handoffVariables(kind, route, directory, reference));
      if (fleet) {
        verifyLaunchData([route.endpoint.href, ...argv, ...Object.values(handoffEnv)], tokens);
        verifyFleetPublication(directory, stamp);
      }
      const publish = prepareOwnerCredential(directory, kind, route.endpoint, token, Date.now(),
        receipt => verifyLaunchData([receipt], tokens), stamp, reference);
      pending.push({ directory, stamp, publish });
    };
    if (fleetToken) {
      prepare("gateway", routes.get("gateway")!, fleetToken);
      configureFleetPublication(routes, environment, tokens);
    }
    sweepOwnerCredentials(root);
    for (const [kind, route] of routes) {
      if (!route || (fleet && kind === "gateway")) continue;
      const token = routeCredential(kind, environment, tokens, stateRoot !== undefined);
      if (!token) continue;
      tokens.push(token);
      prepare(kind, route, token);
    }
    const childEnv = windows ? handoffEnv : { ...credentialFreeValues(consumerEnvironment(environment), tokens), ...handoffEnv };
    verifyLaunchData([...argv, ...Object.keys(childEnv), ...Object.values(childEnv)], tokens);
    await setImmediate();
    if (signals.stopping()) throw new Error("Credential owner stopped before launch");
    publishOwnerCredentials(pending, fleet, () => {
      expiry ??= setTimeout(cleanup, HANDOFF_LIFETIME_MS).unref();
    });
    const env = windows ? windowsConsumerEnvironment(tokens, childEnv) : childEnv;
    exitCode = await waitForConsumer(command, childArgs, env, started => { child = started; }, signals.consumerClosed);
  } finally {
    clearTimeout(expiry);
    signals.close();
    cleanup();
  }
  if (windows ? owned.size > 0 : cleanupFailed) throw new Error("Seat credential cleanup failed");
  return exitCode;
}

function emitOwnerRun(started: bigint, exitCode: number, tokens: string[]): void {
  try {
    const environment = process.env;
    const emitter = environment.CAIRN_TELEMETRY_HELPER;
    if (!emitter || !isAbsolute(emitter) || tokens.some(token => emitter.includes(token)) || !existsSync(emitter)) return;
    const safeEnv = windows ? windowsConsumerEnvironment(tokens) : credentialFreeValues(consumerEnvironment(environment), tokens);
    const args = [
      emitter, "component-run", "--component-kind", "helper", "--component-name", "cairn-review-credential-owner",
      "--duration-ms", String((process.hrtime.bigint() - started) / 1_000_000n), "--exit-code", String(exitCode),
    ];
    verifyLaunchData([process.execPath, ...args, ...Object.keys(safeEnv)], tokens);
    execFileSync(process.execPath, args, {
      env: safeEnv, stdio: "ignore", timeout: 2500, killSignal: "SIGKILL", windowsHide: true,
    });
  } catch {
    return;
  }
}

const started = process.hrtime.bigint();
function scrubValues(values: (string | undefined)[]): string[] {
  return values.flatMap(value => value?.trim() ? [value, value.trim()] : []);
}

const args = process.argv.slice(2);
const separator = args.indexOf("--");
const fleet = args.slice(0, separator < 0 ? args.length : separator)
  .some(argument => argument === "--fleet-gateway" || argument.startsWith("--fleet-gateway="));
const tokens = fleet ? [] : scrubValues([
  process.env.GEMINI_API_KEY, process.env.GOOGLE_API_KEY, process.env.YO_PROXY_SECRET, process.env.OPENROUTER_API_KEY,
]);
try {
  process.exitCode = await runOwner(args, process.env, fleet, tokens);
  emitOwnerRun(started, process.exitCode, tokens);
} catch (error) {
  process.stderr.write(error instanceof WindowsOwnerRefusal ? error.message + "\n" : "Review credential owner failed\n");
  process.exitCode = 1;
  if (!fleet) emitOwnerRun(started, 1, tokens);
}
