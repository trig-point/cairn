import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  HERDR_SIGNING_TOOL_PATH, HERDR_SIGNING_TOOL_CEILING_MS,
  HERDR_SIGNING_OSASCRIPT_PROGRAM,
} from "@cairn/contract/config";
import { SigningRefusal } from "./refusal.ts";

export interface ToolRequest {
  readonly program: string;
  readonly arguments: readonly string[];
  readonly input?: string | Buffer;
  readonly secret?: boolean;
  readonly ceilingMs?: number;
  readonly outputLimitBytes?: number;
  readonly onStderr?: (chunk: string) => void;
  readonly signal?: AbortSignal;
  readonly outsideLimit?: boolean;
  readonly onResult?: (result: { exitCode: number | null; stderr: string }) => void;
}
export interface ToolResult { readonly code: number; readonly stdout: string; readonly stderr: string }
export type ToolRunner = (request: ToolRequest) => Promise<ToolResult>;
export interface ToolClock {
  set(callback: () => void, milliseconds: number): unknown;
  clear(handle: unknown): void;
}
export const SYSTEM_TOOL_CLOCK: ToolClock = {
  set: (callback, milliseconds) => setTimeout(callback, milliseconds),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
export const SIGNING_TOOL_ENVIRONMENT = Object.freeze({ PATH: HERDR_SIGNING_TOOL_PATH, LANG: "en_US.UTF-8" });

export function createMacToolRunner(
  clock: ToolClock = SYSTEM_TOOL_CLOCK,
  start: typeof spawn = spawn,
): ToolRunner {
  return async (request) => new Promise<ToolResult>((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = start(request.program, [...request.arguments], {
        // A copy, because Node adds NODE_V8_COVERAGE to the env object while collecting coverage.
        shell: false, env: { ...SIGNING_TOOL_ENVIRONMENT }, stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      request.onResult?.({ exitCode: null, stderr: error instanceof Error ? error.message : String(error) });
      reject(new SigningRefusal("tool-start-failed", request.program));
      return;
    }
    let stdout = "";
    let stderr = "";
    let hung = false;
    let unavailable = false;
    let failure: Error | undefined;
    let oversized = false;
    let outputBytes = 0;
    const abort = () => { child.kill("SIGKILL"); };
    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.signal?.aborted) abort();
    const handle = request.outsideLimit === true ? undefined : clock.set(() => { hung = true; child.kill("SIGKILL"); }, request.ceilingMs ?? HERDR_SIGNING_TOOL_CEILING_MS);
    const collect = (chunk: Buffer, stream: "stdout" | "stderr"): void => {
      // Secret-bearing streams are discarded at the adapter, including partial or encoded echoes.
      if (request.secret === true) return;
      outputBytes += chunk.length;
      if (outputBytes > (request.outputLimitBytes ?? 1_048_576)) {
        oversized = true;
        child.kill("SIGKILL");
      } else if (stream === "stdout") stdout += chunk.toString("utf8");
      else {
        const text = chunk.toString("utf8");
        stderr += text;
        request.onStderr?.(text);
      }
    };
    child.stdout.on("data", (chunk: Buffer) => collect(chunk, "stdout"));
    child.stderr.on("data", (chunk: Buffer) => collect(chunk, "stderr"));
    child.on("error", (error) => { unavailable = true; failure = error; });
    child.stdin.on("error", (error) => { unavailable = true; failure = error; child.kill("SIGKILL"); });
    child.on("close", (code, signal) => {
      clock.clear(handle);
      request.signal?.removeEventListener("abort", abort);
      request.onResult?.({ exitCode: unavailable ? null : code, stderr: failure?.message ?? stderr });
      if (hung) reject(new SigningRefusal("tool-hung", request.program));
      else if (oversized) reject(new SigningRefusal("tool-failed", `${request.program}: output limit exceeded`));
      else if (unavailable) reject(new SigningRefusal("tool-failed", `${request.program}: process or stdin error`));
      else if (code === null) reject(new SigningRefusal("tool-failed", `${request.program}: ${signal ?? "unknown child exit"}`));
      else resolve({ code, stdout, stderr });
    });
    child.stdin.end(request.input);
  });
}

const KEYCHAIN_STATUS_SCRIPT = `ObjC.import('Security');
function run(arguments) {
  var keychain = Ref();
  var opened = Number($.SecKeychainOpen(arguments[0], keychain));
  if (opened !== 0) return JSON.stringify({error: opened});
  var status = Ref();
  var result = Number($.SecKeychainGetStatus(keychain[0], status));
  if (result !== 0) return JSON.stringify({error: result});
  return JSON.stringify({status: Number(status[0])});
}`;

export interface KeychainStatus { readonly unlocked: boolean; readonly readable: boolean; readonly writable: boolean }

export function parseKeychainStatus(output: string, keychain: string): KeychainStatus {
  let value: unknown;
  try { value = JSON.parse(output); } catch { throw new SigningRefusal("keychain-status-unavailable", keychain); }
  if (value === null || typeof value !== "object" || !("status" in value) || Object.keys(value).length !== 1 ||
    typeof value.status !== "number" || !Number.isInteger(value.status) || value.status < 0 || value.status > 7) {
    throw new SigningRefusal("keychain-status-unavailable", keychain);
  }
  return { unlocked: (value.status & 1) !== 0, readable: (value.status & 2) !== 0, writable: (value.status & 4) !== 0 };
}

export async function readKeychainStatus(run: ToolRunner, keychain: string): Promise<KeychainStatus> {
  const result = await run({ program: HERDR_SIGNING_OSASCRIPT_PROGRAM, arguments: ["-l", "JavaScript", "-e", KEYCHAIN_STATUS_SCRIPT, keychain] });
  if (result.code !== 0) throw new SigningRefusal("keychain-status-unavailable", keychain);
  return parseKeychainStatus(result.stdout, keychain);
}

export async function preflightLoginKeychain(run: ToolRunner, keychain: string): Promise<KeychainStatus> {
  const status = await readKeychainStatus(run, keychain);
  if (!status.unlocked) throw new SigningRefusal("login-keychain-locked", keychain);
  if (!status.readable || !status.writable) throw new SigningRefusal("login-keychain-unusable", keychain);
  return status;
}
