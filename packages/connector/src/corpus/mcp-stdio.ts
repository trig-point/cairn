import { spawn, type ChildProcess } from "node:child_process";
import { killWindowsTree, type TreeKillOutcome } from "../launch-models.ts";

export type PublisherCommand = Readonly<{
  nodePath: string;
  serverPath: string;
}>;

/** What one tool call left behind: the tool's reply and everything the child wrote to stderr. */
export type PublisherToolCall = Readonly<{
  serverVersion: string;
  isError: boolean;
  text: string;
  structuredContent?: Readonly<Record<string, unknown>>;
  stderr: string;
}>;

class PublisherTransportError extends Error {
  public override readonly name = "PublisherTransportError";
}

const MCP_PROTOCOL_VERSION = "2025-06-18";
const EXIT_GRACE_MS = 2_000;

export type PublisherCallOptions = Readonly<{
  /** True once the reply and stderr so far already decide the write, so the call need not wait for exit. */
  isConclusive?: (call: PublisherToolCall) => boolean;
  /** An async scheduler can wait for the child's close before its caller removes owned files. */
  scheduleKill?: (kill: () => Promise<void>) => void | Promise<void>;
}>;

/**
 * On Windows a SIGKILL ends only node itself, so the publisher's own children would outlive it; the
 * whole tree goes instead, with a plain kill if taskkill fails.
 */
export function killPublisher(
  child: Pick<ChildProcess, "pid" | "kill">,
  platform: NodeJS.Platform = process.platform,
  killTree: (pid: number) => Promise<TreeKillOutcome> = killWindowsTree,
): void {
  if (platform !== "win32" || child.pid === undefined) {
    child.kill("SIGKILL");
    return;
  }
  void killTree(child.pid).then((outcome) => {
    if (outcome === "failed") child.kill("SIGKILL");
  });
}

const killAfterGrace = (kill: () => void): void => {
  setTimeout(kill, EXIT_GRACE_MS).unref();
};
const CLIENT_INFO = { name: "cairn-connector", version: "1" } as const;

type JsonRpcReply = Readonly<{ id?: unknown; result?: unknown; error?: unknown }>;

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
}

function serverVersionOf(result: unknown): string {
  const serverInfo = asRecord(asRecord(result)?.serverInfo);
  const version = serverInfo?.version;
  if (typeof version !== "string" || version.length === 0) {
    throw new PublisherTransportError("the publisher's initialize reply names no server version");
  }
  return version;
}

function toolReplyOf(result: unknown): Pick<PublisherToolCall, "isError" | "text" | "structuredContent"> {
  const record = asRecord(result);
  const content = record?.content;
  if (!Array.isArray(content) || content.length !== 1) {
    throw new PublisherTransportError("the publisher's tool reply is not a single content block");
  }
  const block = asRecord(content[0]);
  if (block?.type !== "text" || typeof block.text !== "string") {
    throw new PublisherTransportError("the publisher's tool reply is not text");
  }
  const structuredContent = asRecord(record?.structuredContent);
  return { isError: record?.isError === true, text: block.text, ...(structuredContent === undefined ? {} : { structuredContent }) };
}

/**
 * Runs one MCP tool call against a fresh publisher child and closes its stdin. It returns as soon
 * as the reply and stderr are conclusive, or else once the child exits so every stderr line has
 * been read. The signal kills the child; a child that dies or answers out of protocol rejects.
 */
export async function callPublisherTool(
  command: PublisherCommand,
  toolName: string,
  toolArguments: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
  environment: NodeJS.ProcessEnv = process.env,
  options: PublisherCallOptions = {},
): Promise<PublisherToolCall> {
  signal.throwIfAborted();
  const child = spawn(command.nodePath, [command.serverPath], {
    env: {...environment, CAIRN_PUBLISHER_LIFETIME_FD: "3"},
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdoutBuffer = "";
  let stderrText = "";
  const pendingReplies = new Map<number, (reply: JsonRpcReply) => void>();
  let failure: Error | undefined;
  let rejectAll: (error: Error) => void = () => undefined;
  const failed = new Promise<never>((_resolve, reject) => {
    rejectAll = (error: Error) => {
      failure ??= error;
      reject(failure);
    };
  });
  failed.catch(() => undefined);

  const exited = new Promise<void>((resolveExit) => {
    child.once("close", (exitCode, exitSignal) => {
      rejectAll(new PublisherTransportError(
        `the publisher exited (code ${String(exitCode)}, signal ${String(exitSignal)})`,
      ));
      resolveExit();
    });
  });
  child.once("error", (error) => {
    rejectAll(new PublisherTransportError(`the publisher could not start: ${error.message}`));
  });
  const onAbort = (): void => {
    rejectAll(new PublisherTransportError("the publisher call was abandoned at its deadline"));
    killPublisher(child);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  let stderrChanged: () => void = () => undefined;
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrText += chunk;
    stderrChanged();
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    let newlineIndex = stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = stdoutBuffer.slice(0, newlineIndex).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      newlineIndex = stdoutBuffer.indexOf("\n");
      if (line.length === 0) {
        continue;
      }
      let reply: JsonRpcReply;
      try {
        reply = JSON.parse(line) as JsonRpcReply;
      } catch {
        rejectAll(new PublisherTransportError(`the publisher wrote a non-JSON line: ${line}`));
        return;
      }
      if (typeof reply.id === "number") {
        pendingReplies.get(reply.id)?.(reply);
        pendingReplies.delete(reply.id);
      }
    }
  });
  child.stdin.on("error", (error) => {
    rejectAll(new PublisherTransportError(`the publisher's stdin failed: ${error.message}`));
  });

  let nextRequestId = 1;
  const request = async (method: string, params: unknown): Promise<unknown> => {
    const requestId = nextRequestId;
    nextRequestId += 1;
    const replied = new Promise<JsonRpcReply>((resolveReply) => {
      pendingReplies.set(requestId, resolveReply);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
    const reply = await Promise.race([replied, failed]);
    if (reply.error !== undefined) {
      throw new PublisherTransportError(`the publisher refused ${method}: ${JSON.stringify(reply.error)}`);
    }
    return reply.result;
  };

  try {
    const initialized = await request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    });
    const serverVersion = serverVersionOf(initialized);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const toolReply = toolReplyOf(
      await request("tools/call", { name: toolName, arguments: toolArguments }),
    );
    child.stdin.end();
    const callSoFar = (): PublisherToolCall => ({ serverVersion, ...toolReply, stderr: stderrText });
    // A publisher can stay alive after writing (its search warm-up threads), so a reply that already
    // proves the outcome settles now rather than at the action deadline.
    const conclusive = new Promise<void>((resolveConclusive) => {
      stderrChanged = () => {
        if (options.isConclusive?.(callSoFar()) === true) resolveConclusive();
      };
      stderrChanged();
    });
    await Promise.race([conclusive, exited, failed.catch(() => exited)]);
    if (signal.aborted) {
      throw failure ?? new PublisherTransportError("the publisher call was abandoned at its deadline");
    }
    return callSoFar();
  } finally {
    signal.removeEventListener("abort", onAbort);
    stderrChanged = () => undefined;
    if (child.exitCode === null && child.signalCode === null) {
      if (signal.aborted || failure !== undefined) killPublisher(child);
      else await (options.scheduleKill ?? killAfterGrace)(async () => {
        killPublisher(child);
        await exited;
      });
    }
  }
}
