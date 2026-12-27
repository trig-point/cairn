#!/usr/bin/env node
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import { recordFirstHost } from "@cairn/contract/host-record";
import { buildInstallConfig } from "@cairn/contract/install-config";

import {
  loopbackHost,
  reservePort,
  writeSidecarSmokeConfig,
} from "../test/support/smoke-runtime.mts";
import {
  deriveTrialHops,
  renderHopTable,
  summarizeHops,
  type InputRoute,
  type ProbeEvent,
  type TrialHops,
} from "./keystroke-probe/model.mts";
import { PlaneClient, type AgentTarget, type PlaneConnection } from "./keystroke-probe/plane-client.mts";
import { startSocketTap, type SocketTap } from "./keystroke-probe/socket-tap.mts";
import { startThrowawayHerdr, stopChild } from "./keystroke-probe/throwaway-herdr.mts";

const repositoryRoot = resolve(import.meta.dirname, "../../..");
// Letters rare in ANSI controls and absent from Claude's prompt chrome, so a frame holding one is its echo.
const KEY_ALPHABET = "QVWYZjvxzU";
const CLEAR_LINE = "\u0015";
const ECHO_TIMEOUT_MS = 15_000;
const SETTLE_MS = 250;

export type ProbeOptions = Readonly<{
  target: "local" | "url";
  url: string | undefined;
  agent: string | undefined;
  label: string;
  trials: number;
  burst: number;
  burstIntervalMs: number;
  routes: readonly InputRoute[];
  outputDirectory: string;
}>;

const HELP = `Usage: node apps/web/smoke/keystroke-probe.mts --target local|url --out <dir> [options]

Times one typed key at each hop to its echo frame, and reports the median and p95 per hop.

  --target local    Start a second Herdr, a stand-in agent, a sidecar and a connector here, all in one
                    throwaway folder, with taps on that Herdr's sockets. macOS and Linux only.
                    Build first: pnpm turbo run build --filter=@cairn/sidecar --filter=@cairn/connector
  --target url      Drive an existing plane at --url; only client-side hops are timed.
                    Reads CAIRN_PROBE_TOKEN, and CF_ACCESS_CLIENT_ID with CF_ACCESS_CLIENT_SECRET
                    when the plane is behind Cloudflare Access.
  --agent <name>    With --target url: the agent to type into; it must have a session and sit at a prompt.
  --label <text>    Table title (default: the agent name).
  --trials <n>      Spaced single keys per route (default: 20).
  --burst <n>       Keys typed back to back per route, at most ${String(KEY_ALPHABET.length)} (default: 10).
  --burst-interval <ms>  Gap between burst keys (default: 80, about 12 keys a second).
  --routes <list>   Any of input (confirmed by echo), keystroke (acked on write) and keys
                    (default: input,keystroke).
  --out <dir>       Writes events.jsonl, trials.json and table.md.

Typed keys are cleared with ctrl+u after each round and never submitted.`;

function positiveInteger(value: string, option: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${option} must be a positive integer`);
  }
  return parsed;
}

function parseRoutes(value: string): InputRoute[] {
  const routes = value.split(",").map((route) => route.trim());
  for (const route of routes) {
    if (route !== "input" && route !== "keystroke" && route !== "keys") {
      throw new Error(`--routes accepts input, keystroke and keys, not ${route}`);
    }
  }
  return routes as InputRoute[];
}

export function parseProbeArguments(argumentsList: readonly string[]): ProbeOptions | "help" {
  let target: string | undefined;
  let url: string | undefined;
  let agent: string | undefined;
  let label: string | undefined;
  let trials = 20;
  let burst = 10;
  let burstIntervalMs = 80;
  let routes: InputRoute[] = ["input", "keystroke"];
  let outputDirectory: string | undefined;
  for (let argumentIndex = 0; argumentIndex < argumentsList.length; argumentIndex += 1) {
    const option = argumentsList[argumentIndex];
    if (option === "--help") {
      return "help";
    }
    const value = argumentsList[argumentIndex + 1];
    if (value === undefined) {
      throw new Error(`${String(option)} needs a value`);
    }
    argumentIndex += 1;
    switch (option) {
      case "--target": target = value; break;
      case "--url": url = value; break;
      case "--agent": agent = value; break;
      case "--label": label = value; break;
      case "--trials": trials = positiveInteger(value, option); break;
      case "--burst": burst = positiveInteger(value, option); break;
      case "--burst-interval": burstIntervalMs = positiveInteger(value, option); break;
      case "--routes": routes = parseRoutes(value); break;
      case "--out": outputDirectory = value; break;
      default: throw new Error(`unknown option ${String(option)}`);
    }
  }
  if (target !== "local" && target !== "url") {
    throw new Error("--target must be local or url");
  }
  if ((target === "url") !== (url !== undefined)) {
    throw new Error("--target url needs --url; --target local takes none");
  }
  if (outputDirectory === undefined) {
    throw new Error("--out is required");
  }
  if ((agent === undefined) !== (target === "local")) {
    throw new Error("--target url needs --agent; --target local starts its own agent");
  }
  if (burst > KEY_ALPHABET.length) {
    throw new Error(`--burst is at most ${String(KEY_ALPHABET.length)}, one distinct key each`);
  }
  return {
    target,
    url,
    agent,
    label: label ?? agent ?? "stand-in agent",
    trials,
    burst,
    burstIntervalMs,
    routes,
    outputDirectory: resolve(outputDirectory),
  };
}

type LocalPlane = Readonly<{
  agentName: string;
  connection: PlaneConnection;
  taps: readonly SocketTap[];
  stop: () => Promise<void>;
}>;

async function waitForOutput(childProcess: ChildProcessWithoutNullStreams, marker: string, timeoutMs: number): Promise<void> {
  let output = "";
  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`no "${marker}" within ${String(timeoutMs)} ms: ${output}`)), timeoutMs);
    childProcess.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.includes(marker)) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    childProcess.once("exit", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`process exited with ${String(code)} before "${marker}": ${output}`));
    });
  });
}

// Under the Mac's usual lane load the sidecar can take well over the smoke helper's 15 seconds to listen.
async function waitForHealthz(url: string, sidecar: ChildProcessWithoutNullStreams): Promise<void> {
  const deadline = performance.now() + 60_000;
  let lastError = "not attempted";
  while (performance.now() < deadline) {
    if (sidecar.exitCode !== null) {
      throw new Error(`sidecar exited with ${String(sidecar.exitCode)} before healthz`);
    }
    try {
      const { ok, status } = await fetch(url);
      if (ok) {
        return;
      }
      lastError = `status ${String(status)}`;
    } catch (error: unknown) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await pause(250);
  }
  throw new Error(`sidecar healthz not ready within 60 seconds: ${lastError}`);
}

type ShowStep = (step: string) => void;

/** Names the current step on stderr, and repeats it with the elapsed time while it lasts. */
function startProgress(): Readonly<{ show: ShowStep; stop: () => void }> {
  const startedAt = performance.now();
  let current = "Starting";
  const write = (): void => {
    process.stderr.write(`${current}, ${String(Math.round((performance.now() - startedAt) / 1000))}s elapsed\n`);
  };
  const ticker = setInterval(write, 5_000);
  return {
    show: (step) => {
      current = step;
      write();
      ticker.refresh();
    },
    stop: () => clearInterval(ticker),
  };
}

/** A sidecar and connector on loopback with the installed input and attach settings, wired to a throwaway Herdr through taps. */
async function startLocalPlane(logDirectory: string, show: ShowStep): Promise<LocalPlane> {
  show("Starting a throwaway Herdr");
  const herdr = await startThrowawayHerdr();
  const { scratch } = herdr;
  const apiTapPath = join(scratch, "api-tap");
  const frameTapPath = join(scratch, "client-tap");
  const taps: SocketTap[] = [];
  const processes: ChildProcessWithoutNullStreams[] = [];
  const abandon = (): void => {
    for (const childProcess of processes) {
      childProcess.kill("SIGKILL");
    }
  };
  // Runs before Herdr's own exit handler, which removes the folder these processes write to.
  process.prependOnceListener("exit", abandon);
  const stop = async (): Promise<void> => {
    show("Stopping what the run started");
    try {
      await Promise.all(processes.map((childProcess) => stopChild(childProcess)));
      await Promise.all(taps.map((tap) => tap.close()));
    } finally {
      await herdr.stop();
      process.off("exit", abandon);
    }
  };
  try {
    taps.push(await startSocketTap(apiTapPath, herdr.apiSocket, "api"));
    taps.push(await startSocketTap(frameTapPath, herdr.clientSocket, "frames"));
    const sidecarPort = await reservePort();
    const connectorPort = await reservePort();
    const origin = `http://${loopbackHost}:${String(await reservePort())}`;
    const token = randomBytes(24).toString("hex");
    const nodeId = "keystroke-probe";
    const configHome = join(scratch, "config");
    const credentialPath = join(scratch, "machine-credential.json");
    const installed = buildInstallConfig({
      role: "member", nodeId, environment: herdr.environment, uplinkUrl: `ws://${loopbackHost}:${String(sidecarPort)}`,
    });
    if (installed.connector === undefined) {
      throw new Error("the install settings hold no connector");
    }
    const configPath = await writeSidecarSmokeConfig({
      configHome,
      stateFeedUrl: `unix://${apiTapPath}`,
      nodeId,
      sidecarPort,
      webOrigin: origin,
      authToken: token,
      connector: {
        port: connectorPort,
        credentialPath,
        stateRoot: join(scratch, "connector-state"),
        clientSocketUrl: `unix://${frameTapPath}`,
        forkCommit: installed.connector.daemon.forkCommit,
        protocolVersion: installed.connector.daemon.protocolVersion,
      },
    });
    const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
    config.input = installed.input;
    config.attach = installed.attach;
    const connectorConfig = config.connector as { session: Record<string, unknown> };
    const { defaultGeometryWidth, defaultGeometryHeight } = installed.connector.session;
    connectorConfig.session = { ...connectorConfig.session, defaultGeometryWidth, defaultGeometryHeight };
    await writeFile(configPath, JSON.stringify(config), "utf8");
    await writeFile(credentialPath, JSON.stringify({ nodeId, secret: token }), { encoding: "utf8", mode: 0o600 });

    const environment = { ...herdr.environment, XDG_CONFIG_HOME: configHome };
    await recordFirstHost(nodeId, environment);
    show("Starting a sidecar");
    const sidecar = spawn(process.execPath, [resolve(repositoryRoot, "packages/sidecar/dist/bin.js")], { cwd: repositoryRoot, env: environment, stdio: "pipe", windowsHide: true });
    processes.push(sidecar);
    sidecar.stdout.pipe(createWriteStream(join(logDirectory, "sidecar.log")));
    sidecar.stderr.pipe(createWriteStream(join(logDirectory, "sidecar.err.log")));
    await waitForHealthz(`http://${loopbackHost}:${String(sidecarPort)}/healthz`, sidecar);
    show("Starting a connector");
    const connector = spawn(process.execPath, [resolve(repositoryRoot, "packages/connector/dist/bin.js")], { cwd: repositoryRoot, env: environment, stdio: "pipe", windowsHide: true });
    processes.push(connector);
    connector.stdout.pipe(createWriteStream(join(logDirectory, "connector.log")));
    connector.stderr.pipe(createWriteStream(join(logDirectory, "connector.err.log")));
    await waitForOutput(connector, "dialling the sidecar", 15_000);
    return {
      connection: { url: `ws://${loopbackHost}:${String(sidecarPort)}/ws`, origin, token, headers: {} },
      agentName: herdr.agentName,
      taps,
      stop,
    };
  } catch (error: unknown) {
    await stop();
    throw error;
  }
}

function urlConnection(url: string): PlaneConnection {
  const parsed = new URL(url);
  const origin = `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}`;
  const clientId = process.env.CF_ACCESS_CLIENT_ID;
  const clientSecret = process.env.CF_ACCESS_CLIENT_SECRET;
  const headers: Record<string, string> = clientId !== undefined && clientSecret !== undefined
    ? { "CF-Access-Client-Id": clientId, "CF-Access-Client-Secret": clientSecret }
    : {};
  return { url, origin, token: process.env.CAIRN_PROBE_TOKEN, headers };
}

function pause(milliseconds: number): Promise<void> {
  return new Promise((resolvePause) => setTimeout(resolvePause, milliseconds));
}

async function clearLine(client: PlaneClient, target: AgentTarget, epoch: number): Promise<void> {
  client.sendUnrecorded(target, epoch, CLEAR_LINE);
  await pause(SETTLE_MS * 2);
}

async function typeSpaced(client: PlaneClient, target: AgentTarget, epoch: number, route: InputRoute, trials: number, firstTrial: number): Promise<void> {
  for (let trialIndex = 0; trialIndex < trials; trialIndex += 1) {
    const key = KEY_ALPHABET[trialIndex % KEY_ALPHABET.length] ?? "Q";
    if (trialIndex > 0 && trialIndex % KEY_ALPHABET.length === 0) {
      await clearLine(client, target, epoch);
    }
    const sentAt = performance.now();
    const requestId = client.send(target, epoch, route, firstTrial + trialIndex, key);
    await Promise.all([
      client.waitForEcho(key, sentAt, ECHO_TIMEOUT_MS),
      client.waitForAck(requestId, ECHO_TIMEOUT_MS),
    ]);
    await pause(SETTLE_MS);
  }
  await clearLine(client, target, epoch);
}

async function typeBurst(client: PlaneClient, target: AgentTarget, epoch: number, route: InputRoute, burst: number, intervalMs: number, firstTrial: number): Promise<void> {
  const pending: Promise<unknown>[] = [];
  for (let keyIndex = 0; keyIndex < burst; keyIndex += 1) {
    const key = KEY_ALPHABET[keyIndex] ?? "Q";
    const sentAt = performance.now();
    const requestId = client.send(target, epoch, route, firstTrial + keyIndex, key);
    pending.push(client.waitForEcho(key, sentAt, ECHO_TIMEOUT_MS * 2), client.waitForAck(requestId, ECHO_TIMEOUT_MS * 2));
    await pause(intervalMs);
  }
  await Promise.all(pending);
  await pause(SETTLE_MS);
  await clearLine(client, target, epoch);
}

function trialsFor(events: readonly ProbeEvent[], paneId: string, firstTrial: number, count: number): TrialHops[] {
  return deriveTrialHops(events, paneId).filter((trial) => trial.trial >= firstTrial && trial.trial < firstTrial + count);
}

export async function runProbe(options: ProbeOptions): Promise<string> {
  await mkdir(options.outputDirectory, { recursive: true });
  const loadAtStart = loadavg();
  const progress = startProgress();
  const client = new PlaneClient();
  let plane: LocalPlane | undefined;
  try {
    plane = options.target === "local" ? await startLocalPlane(options.outputDirectory, progress.show) : undefined;
    progress.show("Waiting for the agent at its prompt");
    await client.open(plane?.connection ?? urlConnection(options.url ?? ""));
    const target = await client.waitForAgent(plane?.agentName ?? options.agent ?? "", 30_000);
    const epoch = await client.claimLease(target);
    await client.attach(target);
    await clearLine(client, target, epoch);

    const sections: string[] = [];
    let nextTrial = 0;
    const plan: { route: InputRoute; mode: "spaced" | "burst"; firstTrial: number; count: number }[] = [];
    for (const route of options.routes) {
      progress.show(`Typing ${String(options.trials)} single keys, ${route} route`);
      plan.push({ route, mode: "spaced", firstTrial: nextTrial, count: options.trials });
      await typeSpaced(client, target, epoch, route, options.trials, nextTrial);
      nextTrial += options.trials;
      progress.show(`Typing ${String(options.burst)} keys in a burst, ${route} route`);
      plan.push({ route, mode: "burst", firstTrial: nextTrial, count: options.burst });
      await typeBurst(client, target, epoch, route, options.burst, options.burstIntervalMs, nextTrial);
      nextTrial += options.burst;
    }

    const events = [...client.events(), ...(plane?.taps.flatMap((tap) => tap.events()) ?? [])]
      .sort((left, right) => left.at - right.at);
    const trials = deriveTrialHops(events, target.paneId);
    for (const step of plan) {
      const title = step.mode === "spaced"
        ? `${options.label}, ${step.route} route, single keys`
        : `${options.label}, ${step.route} route, ${String(step.count)} keys ${String(options.burstIntervalMs)} ms apart`;
      sections.push(renderHopTable(title, summarizeHops(trialsFor(events, target.paneId, step.firstTrial, step.count))));
    }
    const loadAtEnd = loadavg();
    const header = [
      `Target: ${options.target === "local" ? "local plane (throwaway Herdr, sidecar and connector on this machine, socket taps)" : String(options.url)}`,
      `Load average at start ${loadAtStart.map((load) => load.toFixed(1)).join(" ")}, at end ${loadAtEnd.map((load) => load.toFixed(1)).join(" ")}`,
    ].join("\n");
    const table = [header, "", ...sections].join("\n\n");
    await writeFile(join(options.outputDirectory, "events.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`, "utf8");
    await writeFile(join(options.outputDirectory, "trials.json"), `${JSON.stringify({ plan, trials }, null, 2)}\n`, "utf8");
    await writeFile(join(options.outputDirectory, "table.md"), `${table}\n`, "utf8");
    return table;
  } catch (error: unknown) {
    const partial = [...client.events(), ...(plane?.taps.flatMap((tap) => tap.events()) ?? [])]
      .sort((left, right) => left.at - right.at);
    await writeFile(join(options.outputDirectory, "events.partial.jsonl"), `${partial.map((event) => JSON.stringify(event)).join("\n")}\n`, "utf8");
    throw error;
  } finally {
    client.close();
    try {
      await plane?.stop();
    } finally {
      progress.stop();
    }
  }
}

async function main(): Promise<void> {
  const options = parseProbeArguments(process.argv.slice(2));
  if (options === "help") {
    console.log(HELP);
    return;
  }
  // Without a handler a signal ends the process with no exit event, so nothing it started would be stopped.
  process.once("SIGINT", () => process.exit(130));
  process.once("SIGTERM", () => process.exit(143));
  process.once("SIGHUP", () => process.exit(129));
  console.log(await runProbe(options));
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
