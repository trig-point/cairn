import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolResultSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { CORPUS_READER_MCP_CLIENT_NAME, CORPUS_READER_MEMORY_META_KEY, wantsTypedCorpusRead, type CorpusWireReadToolName } from "@cairn/contract";
import { CORPUS_MEMBER_READ_DEADLINE_MS } from "@cairn/contract/fleet";
import type { PublisherCommand } from "./mcp-stdio.ts";
import { killWindowsTree } from "../launch-models.ts";

/** How long a reader that was slow on a call has to answer a ping. */
const CORPUS_READER_PING_TIMEOUT_MS = 10_000;

// The document validator can refuse malformed fields without restarting the reader.
const typedReadResult = CallToolResultSchema.omit({ structuredContent: true });

export interface CorpusReaderSession {
  readonly pid: number | undefined;
  initialize(): Promise<void>;
  /** Rejects when the helper does not answer in time. */
  ping(): Promise<void>;
  call(tool: CorpusWireReadToolName, arguments_: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<{ isError: boolean; text: string; structuredContent?: unknown; residentBytes?: number }>;
  close(): Promise<void>;
  onExit: () => void;
}

class ReaderTransport implements Transport {
  public onexit?: () => void;
  public onclose?: () => void;
  public onerror?: (error: Error) => void;
  public onmessage?: (message: JSONRPCMessage) => void;
  public child: ChildProcessWithoutNullStreams | undefined;
  readonly #buffer = new ReadBuffer();
  #closed: Promise<void> = Promise.resolve();
  #closing: Promise<void> | undefined;
  readonly #command: PublisherCommand;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #diagnostic: (message: string, error?: unknown) => void;

  public constructor(
    command: PublisherCommand,
    environment: NodeJS.ProcessEnv,
    diagnostic: (message: string, error?: unknown) => void,
  ) { this.#command = command; this.#environment = environment; this.#diagnostic = diagnostic; }

  public start(): Promise<void> {
    if (this.child !== undefined) throw new Error("Corpus reader transport already started");
    const child = spawn(this.#command.nodePath, [this.#command.serverPath], {
      env: this.#environment, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true,
    });
    this.child = child;
    this.#closed = new Promise((resolveClose) => child.once("close", () => { resolveClose(); this.onclose?.(); }));
    child.once("exit", () => this.onexit?.());
    child.on("error", (error) => this.onerror?.(error));
    child.stdin.on("error", (error) => this.onerror?.(error));
    child.stdout.on("error", (error) => this.onerror?.(error));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.#diagnostic(`corpus reader: ${chunk.trimEnd()}`));
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        this.#buffer.append(chunk);
        let message = this.#buffer.readMessage();
        while (message !== null) { this.onmessage?.(message); message = this.#buffer.readMessage(); }
      } catch (error) { this.onerror?.(error instanceof Error ? error : new Error("Invalid corpus reader frame", { cause: error })); }
    });
    return Promise.resolve();
  }

  public async send(message: JSONRPCMessage): Promise<void> {
    const child = this.child;
    if (child === undefined || child.stdin.destroyed) throw new Error("Corpus reader is disconnected");
    await new Promise<void>((resolveWrite, rejectWrite) => {
      child.stdin.write(serializeMessage(message), (error) => error ? rejectWrite(error) : resolveWrite());
    });
  }

  public close(): Promise<void> {
    return this.#closing ??= this.#stop();
  }

  async #stop(): Promise<void> {
    const child = this.child;
    if (child === undefined) return;
    child.stdin.end();
    // Search workers can keep Node alive after stdin closes; reap the tree and wait for it to close.
    if (process.platform !== "win32" && child.pid !== undefined) {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    } else if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const outcome = await killWindowsTree(child.pid);
      if (outcome === "failed" && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await this.#closed;
    this.#buffer.clear();
  }
}

export function createCorpusReaderSession(
  command: PublisherCommand,
  environment: NodeJS.ProcessEnv,
  diagnostic: (message: string, error?: unknown) => void,
): CorpusReaderSession {
  const transport = new ReaderTransport(command, environment, diagnostic);
  const client = new Client({ name: CORPUS_READER_MCP_CLIENT_NAME, version: "1" });
  const session: CorpusReaderSession = {
    get pid() { return transport.child?.pid; },
    initialize: () => client.connect(transport),
    ping: async () => { await client.ping({ timeout: CORPUS_READER_PING_TIMEOUT_MS }); },
    call: async (tool, arguments_, signal) => {
      const typed = wantsTypedCorpusRead(tool, arguments_);
      const params = { name: tool, arguments: arguments_ };
      // Passing this limit also tells the reader to stop the read.
      const options = { timeout: CORPUS_MEMBER_READ_DEADLINE_MS, ...(signal === undefined ? {} : { signal }) };
      const result = typed ? await client.request({ method: "tools/call", params }, typedReadResult, options)
        : await client.callTool(params, undefined, options);
      const block: unknown = Array.isArray(result.content) && result.content.length === 1 ? result.content[0] : undefined;
      if (typeof block !== "object" || block === null || !("type" in block) || block.type !== "text"
        || !("text" in block) || typeof block.text !== "string") {
        throw new Error("Corpus reader returned a non-text tool reply");
      }
      const isError = result.isError === true;
      const residentBytes = result._meta?.[CORPUS_READER_MEMORY_META_KEY];
      return { isError, text: block.text, ...(typeof residentBytes === "number" ? { residentBytes } : {}),
        ...(!isError && typed ? { structuredContent: result.structuredContent } : {}) };
    },
    close: () => transport.close(),
    onExit: () => undefined,
  };
  transport.onexit = () => session.onExit();
  client.onclose = () => session.onExit();
  client.onerror = (error) => { diagnostic("corpus reader transport failed", error); session.onExit(); };
  return session;
}
