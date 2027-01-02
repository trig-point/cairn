import { gatewayMoveOpen, gatewayUpdateBlocks } from "@cairn/contract/fleet";
import type { ReadStream } from "node:tty";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { readGatewayMoveRefusal, readGatewayWritesPaused } from "@cairn/contract/host-record";
import type { ProviderAccountsResult } from "@cairn/contract";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { CliproxyEndpointRefusal, createCliproxyEndpoints, validateCliproxyEndpoint,
  type CliproxyEndpoint, type CliproxyEndpointChange } from "@cairn/host-service/cliproxy-endpoints";
import { openInstalledCliproxyManagement } from "@cairn/host-service/cliproxy-install";
import { cliproxyReadFailure } from "@cairn/host-service/cliproxy-management";
import { admissionClock } from "./admission-probe.ts";
import { tryTakeRunLock } from "./backup/run-lock.ts";
import { cliproxyDiagnostic } from "./cliproxy-install.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { readHiddenPassword } from "./herdr-signing/password.ts";
import { SigningRefusal } from "./herdr-signing/refusal.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { bindInstallProgress, installWait } from "./install-progress.ts";
import { MemberHandoffPending, requireNoMemberHandoff } from "./member-handoff-guard.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

const ENDPOINT_USAGE = [
  "cairn model-gateway endpoint add <name> --base-url <url> --model <model> [--model <model>]",
  "cairn model-gateway endpoint change <name> [--base-url <url>] [--model <model>]",
  "cairn model-gateway endpoint key|on|off|remove <name>",
  "cairn model-gateway endpoint list",
] as const;

type Command = Readonly<
  | { action: "list" }
  | { action: "claim-grok" }
  | { action: "add" | "change"; name: string; baseUrl?: string; models?: readonly string[] }
  | { action: "key" | "on" | "off" | "remove"; name: string }>;

type Context = Readonly<{
  environment: ConfigEnvironment;
  print: (line: string) => void;
  adapter: ModelGatewayDockerAdapter;
  signal?: AbortSignal;
  /** Where the hidden key prompt reads; stdin unless given. */
  keyInput?: ReadStream;
}>;

function parse(args: readonly string[]): Command | undefined {
  const [action, name, ...rest] = args;
  if (action === "list") return args.length === 1 ? { action } : undefined;
  if (name === undefined) return undefined;
  if (action === "key" || action === "on" || action === "off" || action === "remove") return rest.length === 0 ? { action, name } : undefined;
  return action === "add" || action === "change" ? parseFields(action, name, rest) : undefined;
}

function parseFields(action: "add" | "change", name: string, rest: readonly string[]): Command | undefined {
  let baseUrl: string | undefined;
  const models: string[] = [];
  for (let index = 0; index < rest.length; index += 2) {
    const value = rest[index + 1];
    if (value === undefined) return undefined;
    if (rest[index] === "--model") models.push(value);
    else if (rest[index] === "--base-url" && baseUrl === undefined) baseUrl = value;
    else return undefined;
  }
  const complete = action === "add" ? baseUrl !== undefined && models.length > 0 : baseUrl !== undefined || models.length > 0;
  return complete ? { action, name, ...(baseUrl === undefined ? {} : { baseUrl }), ...(models.length === 0 ? {} : { models }) } : undefined;
}

export async function runEndpointCommand(args: readonly string[], context: Context): Promise<number> {
  const command = parse(args);
  // Never echo the arguments: a key may have been typed here.
  if (command === undefined) {
    context.print(`Usage:\n  ${ENDPOINT_USAGE.join("\n  ")}`);
    return 2;
  }
  return await run(command, context);
}

export async function runGrokClaimCommand(args: readonly string[], context: Context): Promise<number> {
  if (args.length !== 1 || args[0] !== "claim") {
    context.print("Usage: cairn model-gateway grok claim");
    return 2;
  }
  return await run({ action: "claim-grok" }, context);
}

async function run(command: Command, context: Context): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    if ("name" in command) validateCliproxyEndpoint(command);
    exitCode = await locked(command, context);
  } catch (error) {
    const reason = cliproxyReadFailure(error);
    context.print(command.action !== "claim-grok" ? problemLine(error) : error instanceof MemberHandoffPending ? error.message
      : claimLine({ status: "unavailable", reason: reason === "container-stopped" ? reason : "read-failed" }));
  } finally {
    await emitCommandRun("cliproxy-endpoint-command.ts", started, exitCode, context.environment);
  }
  return exitCode;
}

function problemLine(error: unknown): string {
  if (error instanceof CliproxyEndpointRefusal || error instanceof MemberHandoffPending) return error.message;
  if (error instanceof SigningRefusal && error.code === "keychain-password-required") return "An endpoint key needs a terminal.";
  return cliproxyDiagnostic(error, "Endpoint command failed.");
}

async function locked(command: Command, context: Context): Promise<number> {
  const paths = resolveHostInstallPaths(context.environment, "");
  const attempt = await tryTakeRunLock(paths.lockPath, command.action === "claim-grok" ? "cairn model-gateway grok claim" : "cairn model-gateway endpoint");
  if (attempt.kind !== "held") {
    context.print(attempt.kind === "busy" ? "Model gateway is busy." : "Model gateway lock unavailable.");
    return 1;
  }
  try {
    if (command.action !== "list") {
      const refusal = await readGatewayMoveRefusal(context.environment);
      if (refusal !== undefined) {
        if (command.action === "claim-grok") {
          context.print(await grokGatewayRefusal(context.environment));
        } else context.print(refusal);
        return 1;
      }
    }
    await requireNoMemberHandoff(context.environment);
    const problems: string[] = [];
    const record = await readInstallRecord(paths.recordPath, problems);
    if (problems.length > 0 || !record.modelGateway?.balancers?.includes("gemini")) {
      context.print(problems.length > 0 ? "Model gateway install record unavailable." : "Gemini gateway is not installed.");
      return 1;
    }
    if (command.action !== "list" && gatewayUpdateBlocks(record.modelGateway, "gemini")) {
      context.print(gatewayMoveOpen("gemini").message);
      return 1;
    }
    const progress = bindInstallProgress();
    const wait = <T>(step: string, run: () => Promise<T>) => installWait({ progress }, step, admissionClock, run);
    const manage = await wait("checking CLIProxyAPI", () => openInstalledCliproxyManagement(context.adapter, record.modelGateway, context.signal));
    if (command.action === "claim-grok") {
      const { createCliproxyGrok } = await import("@cairn/host-service/cliproxy-grok");
      const claim = await wait("claiming Grok account", () => createCliproxyGrok(manage).claim(context.signal));
      context.print(claimLine(claim));
      return claim.status === "done" ? 0 : 1;
    }
    const endpoints = createCliproxyEndpoints(manage);
    const current = await wait("reading endpoints", () => endpoints.list(context.signal));
    if (command.action === "list") {
      printList(current, context.print);
      return 0;
    }
    const change = await withKey(command, current, context);
    await wait("saving endpoint", () => endpoints.change(change, context.signal));
    context.print(`Endpoint ${command.action === "remove" ? "removed" : "saved"}: ${command.name}`);
    if (command.action === "add") context.print(`Call models as ${command.name}/<model>.`);
    return 0;
  } finally {
    attempt.lock.release();
  }
}

export async function grokGatewayRefusal(environment: ConfigEnvironment): Promise<string> {
  return await readGatewayWritesPaused(environment) === true ? claimLine({ status: "unavailable", reason: "moving" })
    : "Grok account claim is unavailable on this machine.";
}

function claimLine(result: ProviderAccountsResult): string {
  if (result.status === "done") return "Grok account claimed.";
  if (result.status === "grok-unavailable") {
    switch (result.reason) {
      case "grok-inactive": return "The Grok account is inactive.";
      case "grok-identity-missing": return "The Grok account has no stable identity.";
      case "grok-prefix-taken": return "The paid-grok prefix is already in use.";
      case "grok-guards-unconfirmed": return "Could not confirm the Grok routing guards.";
    }
  }
  if (result.status === "unavailable" && result.reason === "no-login") return "No Grok account found.";
  if (result.status === "unavailable" && result.reason === "duplicate-account") return "More than one Grok account found.";
  if (result.status === "unavailable" && result.reason === "container-stopped") return "The Gemini balancer is stopped.";
  if (result.status === "unavailable" && result.reason === "moving") return "The model gateway is moving.";
  if (result.status === "unavailable" && result.reason === "write-refused") return "The balancer refused the Grok account claim.";
  return result.status === "unconfirmed" ? "Grok account claim not confirmed." : "Could not read the Grok account.";
}

function printList(endpoints: readonly CliproxyEndpoint[], print: (line: string) => void): void {
  if (endpoints.length === 0) print("No endpoints.");
  for (const { name, enabled, baseUrl, models } of endpoints) print(`${name}  ${enabled ? "on" : "off"}  ${baseUrl}  ${models.join(", ")}`);
}

/** The prompt has no time limit, so the write reads the list again after it. */
async function withKey(command: Extract<Command, { name: string }>, current: readonly CliproxyEndpoint[],
  context: Context): Promise<CliproxyEndpointChange> {
  const found = current.find(endpoint => endpoint.name === command.name);
  if (command.action === "add" ? found !== undefined : found === undefined) {
    throw new CliproxyEndpointRefusal(command.action === "add" ? "exists" : "missing");
  }
  if (command.action === "on" || command.action === "off" || command.action === "remove") return { action: command.action, name: command.name };
  const moved = command.action === "change" && command.baseUrl !== undefined && command.baseUrl !== found?.baseUrl;
  if (command.action === "change" && !moved) return { ...command, action: "change" };
  const bytes = await readHiddenPassword(context.keyInput ?? process.stdin, text => { process.stderr.write(text); }, undefined,
    { prompt: "Endpoint API key: ", ...(context.signal === undefined ? {} : { signal: context.signal }), ceilingMs: null, validateInput: false });
  try {
    const key = bytes.toString("utf8");
    if (command.action === "add") return { action: "add", name: command.name, baseUrl: command.baseUrl!, models: command.models!, key };
    return command.action === "key" ? { action: "change", name: command.name, key } : { ...command, action: "change", key };
  } finally { bytes.fill(0); }
}
