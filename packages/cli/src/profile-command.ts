import { isUtf8 } from "node:buffer";
import { homedir } from "node:os";
import { manageCodexProfile, prepareMemberClaudeProfile, prepareMemberClaudeResume, resolveCodexHome, stageClaudeProfile } from "@cairn/connector";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isLoopbackBind, PROFILE_CONTROL_PATH, serverMessageSchema } from "@cairn/contract";
import { loadConfig, type CairnConfig } from "@cairn/contract/config";
import { decodeSocketText, LANE_PROFILE_SUBPROTOCOL, LANE_UPLINK_PATH, MAX_PROFILE_FRAME_BYTES, machineSubprotocols, parseMachineCredential } from "@cairn/contract/fleet";
import type { AgentProfileHead } from "@cairn/corpus-core/agent-profile";
import WebSocket from "ws";
import { admissionClock } from "./admission-probe.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { importInitialProfile } from "./profile-import.ts";

export const PROFILE_USAGE = "  cairn profile --host|--lane history|export <epoch> <revision>|propose <file>\n"
  + "  cairn profile --codex install|check <absolute-codex> [-c key=value ...]\n"
  + "  cairn profile --host import\n"
  + "  cairn profile --host review|publish <proposal>|rollback <revision>|verify-backup <file>|restore <file> <digest>\n"
  + "  cairn profile --member stage-claude <absolute-executable>\n"
  + "  cairn profile --member launch-claude <absolute-executable> <host> <epoch> <revision> [--bypass]\n"
  + "  cairn profile --member resume-claude <absolute-executable> <session-id> [--bypass]";
const MAX_DRAFT_BYTES = MAX_PROFILE_FRAME_BYTES;
const MAX_BACKUP_BYTES = 16 * 1024 * 1024;
const WAIT_MS = 3 * 60 * 1000;
const CANCEL_MS = 2000;
const STATUS_POLL_MS = 1000;
const RESUME_APPROVAL_MS = 10_000;

type Context = ProgressContext & { environment: NodeJS.ProcessEnv; print: (line: string) => void; warn: (line: string) => void };
type ProfileResult = { error?: string; url?: string; id?: string; pending?: boolean; head?: AgentProfileHead; notice?: string };

function argumentCount(action: string): number | undefined {
  switch (action) {
    case "history":
    case "import": return 0;
    case "export":
    case "restore": return 2;
    case "propose":
    case "review":
    case "publish":
    case "rollback":
    case "verify-backup": return 1;
    default: return undefined;
  }
}

async function readInput(path: string, limit: number, signal: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of createReadStream(path, { signal }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new Error("Profile input exceeds the size limit.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function profileCredential(path: string, signal: AbortSignal) {
  try {
    return parseMachineCredential(JSON.parse(await readFile(path, { encoding: "utf8", signal })));
  } catch (error) {
    throw new Error("Lane credential unavailable.", { cause: error });
  }
}

async function stageMemberClaudeProfile(config: CairnConfig, executable: string, signal: AbortSignal) {
  const connector = config.connector;
  if (connector?.uplink === undefined) throw new Error("Member uplink is unconfigured.");
  const { nodeId } = await profileCredential(connector.uplink.credentialPath, signal);
  const { identity } = await stageClaudeProfile({ stateRoot: connector.paths.stateRoot, nodeId, executable, signal });
  return { status: "staged", identity };
}

async function startMemberClaudeProfile(config: CairnConfig, args: readonly string[], context: Context, signal: AbortSignal): Promise<number> {
  const connector = config.connector;
  if (connector?.uplink === undefined) throw new Error("Member uplink is unconfigured.");
  const [executable, hostId, epoch, revision, bypass] = args as [string, string, string, string, string?];
  const credential = await profileCredential(connector.uplink.credentialPath, signal);
  const start = await installWait({ progress: context.progress, signal, elapsed: true }, "Verifying Claude profile", admissionClock,
    () => prepareMemberClaudeProfile(connector, credential, {
      executable, identity: { hostId, epoch, revision }, environment: context.environment, cwd: process.cwd(),
      permissionMode: bypass === undefined ? "default" : "bypass", signal: context.signal ?? new AbortController().signal,
      verificationSignal: signal,
    }));
  return await start();
}

async function resumeMemberClaudeProfile(config: CairnConfig, args: readonly string[], context: Context, signal: AbortSignal): Promise<number> {
  const connector = config.connector;
  if (connector?.uplink === undefined) throw new Error("Member uplink is unconfigured.");
  const [executable, sessionId, bypass] = args as [string, string, string?];
  const credential = await profileCredential(connector.uplink.credentialPath, signal);
  const resumed = await installWait({ progress: context.progress, signal, elapsed: true }, "Checking Claude session", admissionClock,
    () => prepareMemberClaudeResume(connector, credential, {
      executable, sessionId, environment: context.environment, cwd: process.cwd(),
      permissionMode: bypass === undefined ? "default" : "bypass", signal: context.signal ?? new AbortController().signal,
      verificationSignal: signal,
      readApproval: (identity, resumeSignal) => memberRequest(config, "export", [identity.epoch, identity.revision],
        AbortSignal.any([resumeSignal, AbortSignal.timeout(RESUME_APPROVAL_MS)]), credential),
    }));
  const progress = new AbortController();
  return await installWait({ progress: context.progress, signal: AbortSignal.any([signal, progress.signal]), elapsed: true },
    "Starting Claude session", admissionClock, () => resumed.start(() => {
      progress.abort();
      context.warn(JSON.stringify({ sessionId, profile: resumed.profile }));
    }));
}

async function runMemberClaude(config: CairnConfig, action: string, args: readonly string[], context: Context, signal: AbortSignal): Promise<number> {
  switch (action) {
    case "launch-claude": return startMemberClaudeProfile(config, args, context, signal);
    case "resume-claude": return resumeMemberClaudeProfile(config, args, context, signal);
    case "stage-claude": {
      const staged = await installWait({ progress: context.progress, signal, elapsed: true }, "Staging Claude profile", admissionClock,
        () => stageMemberClaudeProfile(config, args[0]!, signal));
      context.print(JSON.stringify(staged));
      return 0;
    }
    default: throw new Error("Invalid member Claude action.");
  }
}

async function memberRequest(
  config: CairnConfig, action: string, args: readonly string[], signal: AbortSignal,
  authenticated?: Awaited<ReturnType<typeof profileCredential>>,
): Promise<unknown> {
  const uplink = config.connector?.uplink;
  if (uplink === undefined) throw new Error("Lane uplink is unconfigured.");
  const url = new URL(LANE_UPLINK_PATH, uplink.url);
  if (url.protocol !== "wss:" && (url.protocol !== "ws:" || !isLoopbackBind(url.hostname.replace(/^\[|\]$/gu, "")))) {
    throw new Error("Profile lane connections require TLS.");
  }
  const credential = authenticated ?? await profileCredential(uplink.credentialPath, signal);
  const requestId = randomUUID();
  const draft = action === "propose" ? await readInput(args[0]!, MAX_DRAFT_BYTES, signal) : undefined;
  if (draft !== undefined && !isUtf8(draft)) throw new Error("Profile proposal requires UTF-8.");
  const frame = action === "propose"
    ? { type: "profile.propose", requestId, document: draft?.toString("utf8") }
    : { type: "profile.read", requestId, ...(action === "export" ? { epoch: args[0], revision: args[1] } : {}) };
  const payload = JSON.stringify(frame);
  if (Buffer.byteLength(payload) > MAX_PROFILE_FRAME_BYTES) throw new Error("Profile input exceeds the size limit.");
  const socket = new WebSocket(url, [...machineSubprotocols(credential.secret), LANE_PROFILE_SUBPROTOCOL], {
    signal, ...(authenticated === undefined ? {} : { maxPayload: MAX_PROFILE_FRAME_BYTES }),
  });
  const abort = (): void => socket.terminate();
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await new Promise<unknown>((resolve, reject) => {
      socket.on("error", () => reject(new Error("Profile host connection failed.")));
      socket.once("close", () => reject(new Error("Profile host closed the connection.")));
      socket.once("open", () => {
        if (socket.protocol !== LANE_PROFILE_SUBPROTOCOL) reject(new Error("Profile commands are unavailable on this host."));
        else socket.send(payload);
      });
      socket.once("message", (data) => {
        try {
          const reply = serverMessageSchema.parse(JSON.parse(decodeSocketText(data)));
          if (reply.type === "error") throw new Error(reply.message);
          if (reply.type !== "profile.result" || reply.requestId !== requestId) throw new Error("Profile response could not be verified.");
          resolve(JSON.parse(reply.data));
        } catch (error) {
          reject(error instanceof Error ? error : new Error("Profile response could not be verified."));
        }
      });
    });
  } finally {
    signal.removeEventListener("abort", abort);
    socket.close();
  }
}

function hostControl(config: CairnConfig) {
  const { bindHost, port, authToken } = config.sidecar;
  if (!isLoopbackBind(bindHost) || port === 0 || !authToken.isConfigured()) {
    throw new Error("Profile host control is unconfigured.");
  }
  const root = `http://${bindHost === "::1" ? "[::1]" : bindHost}:${port}${PROFILE_CONTROL_PATH}`;
  return async (action: string, value: string, epoch: string, signal: AbortSignal, body?: Buffer): Promise<ProfileResult> => {
    const url = new URL(root);
    url.search = new URLSearchParams({ action, value, epoch }).toString();
    const response = await fetch(url, { method: "POST", signal, redirect: "error",
      headers: { authorization: `Bearer ${authToken.reveal()}` },
      ...(body === undefined ? {} : { body: new Uint8Array(body) }),
    });
    const answer = await response.json() as ProfileResult;
    if (!response.ok) throw new Error(answer.error ?? "Profile host refused the request.");
    return answer;
  };
}

async function hostRequest(config: CairnConfig, action: string, args: readonly string[], signal: AbortSignal, context: Context): Promise<unknown> {
  const call = hostControl(config);
  const answer = await installWait({ progress: context.progress, signal, elapsed: true }, `profile ${action}`, admissionClock, async () => {
    const propose = (bytes: Buffer) => call("propose", "", "", signal, bytes);
    if (action === "import") {
      return importInitialProfile(context.environment, () => call("history", "", "", signal), propose, signal);
    }
    if (action === "propose") return propose(await readInput(args[0]!, MAX_DRAFT_BYTES, signal));
    const body = action === "restore" || action === "verify-backup"
      ? await readInput(args[0]!, MAX_BACKUP_BYTES, signal)
      : undefined;
    const value = action === "export" || action === "restore" ? args[1] ?? "" : body === undefined ? args[0] ?? "" : "";
    return call(action, value, action === "export" ? args[0] ?? "" : "", signal, body);
  });
  if (answer.notice !== undefined) context.warn(answer.notice);
  if (answer.url !== undefined) context.warn(answer.url);
  if (answer.id === undefined) return action === "review" ? { review: "Open the review link." } : answer;
  const id = answer.id;
  try {
    return await installWait({ progress: context.progress, signal, elapsed: true }, "waiting for operator confirmation", admissionClock, async () => {
      for (;;) {
        const result = await call("result", id, "", signal);
        if (result.pending !== true) return result;
        await delay(STATUS_POLL_MS, undefined, { signal });
      }
    });
  } catch (error) {
    if (!signal.aborted) throw error;
    await call("cancel", id, "", AbortSignal.timeout(CANCEL_MS)).catch(() => undefined);
    throw new Error("Profile outcome unconfirmed.", { cause: error });
  }
}

function validCodexArgs(action: string, args: readonly string[]): action is "install" | "check" {
  return (action === "install" || action === "check") && args[0] !== undefined
    && args.length % 2 === 1 && args.slice(1).every((value, index) => index % 2 !== 0 || ["-c", "--config"].includes(value));
}

async function localCodexProfile(action: "install" | "check", executable: string, configArgs: readonly string[], context: Context): Promise<unknown> {
  const config = await loadConfig({ environment: context.environment, onWarning: context.warn });
  const connector = config.connector;
  if (connector?.uplink === undefined) throw new Error("Member uplink is unconfigured.");
  const signal = profileSignal(context);
  const { nodeId } = await profileCredential(connector.uplink.credentialPath, signal);
  const home = context.environment.HOME || homedir();
  const codexHome = resolveCodexHome(connector.transcript?.codexHome, context.environment, home).path;
  return installWait({ progress: context.progress, signal, elapsed: true }, "checking Codex profile", admissionClock, () =>
    manageCodexProfile({ stateRoot: connector.paths.stateRoot, nodeId, executable,
      codexHome, cwd: process.cwd(), configArgs, environment: context.environment, signal }, action));
}

function validProfileArgs(mode: string | undefined, action: string, args: readonly string[]): boolean {
  if (mode === "--member") {
    if (action === "stage-claude") return args.length === 1;
    if (action === "resume-claude") return args.length === 2 || args.length === 3 && args[2] === "--bypass";
    return action === "launch-claude" && (args.length === 4 || args.length === 5 && args[4] === "--bypass");
  }
  return (mode === "--host" || mode === "--lane") && argumentCount(action) === args.length;
}

function profileSignal(context: Context): AbortSignal {
  const timeout = AbortSignal.timeout(WAIT_MS);
  return context.signal === undefined ? timeout : AbortSignal.any([timeout, context.signal]);
}

export async function runProfileCommand(argumentsList: readonly string[], context: Context): Promise<number> {
  const started = process.hrtime.bigint();
  let exit = 1;
  try {
    const [mode, action = "", ...args] = argumentsList;
    if (mode === "--help" && argumentsList.length === 1) {
      context.print(PROFILE_USAGE);
      exit = 0;
    } else if (mode === "--codex" && validCodexArgs(action, args) && args[0] !== undefined) {
      context.print(JSON.stringify(await localCodexProfile(action, args[0], args.slice(1), context)));
      exit = 0;
    } else if (!validProfileArgs(mode, action, args)) {
      context.print(JSON.stringify({ error: "Invalid profile command." }));
      context.warn(PROFILE_USAGE);
      exit = 2;
    } else {
      if (mode === "--lane" && action !== "history" && action !== "export" && action !== "propose") {
        throw new Error("Profile action requires operator access.");
      }
      const signal = profileSignal(context);
      const config = await loadConfig({ environment: context.environment, onWarning: context.warn });
      if (mode === "--member") {
        exit = await runMemberClaude(config, action, args, context, signal);
        return exit;
      }
      const progress = { progress: context.progress, signal, elapsed: true };
      const result = mode === "--lane"
        ? await installWait(progress, `profile ${action}`, admissionClock, () => memberRequest(config, action, args, signal))
        : await hostRequest(config, action, args, signal, context);
      context.print(JSON.stringify(result));
      exit = 0;
    }
    return exit;
  } catch (error) {
    context.print(JSON.stringify({ error: error instanceof Error ? error.message : "Profile request failed." }));
    return exit;
  } finally {
    await emitCommandRun("profile-command.ts", started, exit, context.environment);
  }
}
