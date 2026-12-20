import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { within, type RestartClock } from "./corpus-restart-clock.ts";
import { baseId, type MuxControl } from "./corpus-restart-run.ts";
import { corpusControlInvocation, type CorpusInvocation, type OwnedCorpusDefinition } from "./corpus-launch.ts";

export const systemRestartClock: RestartClock = {
  now: () => Date.now(),
  after: (milliseconds, signal) => sleep(milliseconds, undefined, signal === undefined ? {} : { signal }).catch(() => undefined),
};

type Settle = Readonly<{ resolve(value: unknown): void; reject(error: Error): void }>;
type ToolReply = Readonly<{ text: string; isError: boolean }>;

/** A line-delimited JSON-RPC client over a mux child's stdio. */
export class MuxSession {
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private readonly pending = new Map<number, Settle>();
  private nextId = 0;
  public readonly closed: Promise<void>;
  public constructor(invocation: CorpusInvocation, cwd: string, onError?: (error: Error) => void) {
    this.child = spawn(invocation.command, [...invocation.args], { cwd, env: { ...invocation.env }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    createInterface({ input: this.child.stdout }).on("line", line => {
      let message: { id?: number; result?: unknown; error?: { message: string } };
      // A killed child can leave a partial last line; the close event fails whatever is still pending.
      try { message = JSON.parse(line) as typeof message; } catch { return; }
      const settle = message.id === undefined ? undefined : this.pending.get(message.id);
      if (settle === undefined || message.id === undefined) return;
      this.pending.delete(message.id);
      if (message.error === undefined) settle.resolve(message.result); else settle.reject(new Error(message.error.message));
    });
    this.closed = new Promise(resolve => this.child.once("close", () => { this.failPending(); resolve(); }));
    this.child.once("error", error => { onError?.(error); this.child.stdin.destroy(); });
    // A child that stops reading breaks the pipe while it may still be running, so no close event follows.
    this.child.stdin.on("error", error => { onError?.(error); this.failPending(); });
  }
  private failPending(): void {
    for (const settle of this.pending.values()) settle.reject(new Error("Mux session closed"));
    this.pending.clear();
  }
  public request(method: string, params: unknown = {}): Promise<unknown> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return Promise.reject(new Error("Mux session closed"));
    const id = ++this.nextId;
    const reply = new Promise<unknown>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return reply;
  }
  public async initialize(): Promise<void> {
    await this.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "cairn-restart", version: "1" } });
    this.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  }
  public async tool(name: string, args: Record<string, unknown> = {}): Promise<ToolReply> {
    const result = await this.request("tools/call", { name, arguments: args }) as { content?: { text?: unknown }[]; isError?: boolean };
    const text = result.content?.[0]?.text;
    if (typeof text !== "string") throw new Error(`Mux tool ${name} returned no text`);
    return { text, isError: result.isError === true };
  }
  /** The shim exits when its stdin ends; the kill covers one that does not. */
  public async close(clock: RestartClock, allowance: number): Promise<void> {
    this.child.stdin.end();
    const grace = new AbortController();
    const outcome = await Promise.race([this.closed.then(() => "closed" as const), clock.after(allowance, grace.signal).then(() => "late" as const)]);
    grace.abort();
    if (outcome === "late") { this.child.kill("SIGKILL"); await this.closed; }
  }
}

const run = promisify(execFile);
const SNAPSHOT_ATTEMPTS = 5;

type Snapshot = Readonly<{ status: unknown; list: unknown }>;

// A reconnect can claim the original ID before the pinned mux admits its replacement.
function acknowledgesOwner(original: string, returned: unknown): boolean {
  if (returned === original) return true;
  if (typeof returned !== "string") return false;
  const isolated = /^isolated-[a-f0-9]{16}(?:-r[1-9][0-9]*)?$/u;
  return isolated.test(original) && isolated.test(returned) && baseId(original) === baseId(returned);
}

function ownerIds(value: unknown): string[] | undefined {
  if (value === null) return [];
  if (!Array.isArray(value)) return undefined;
  const ids = value.map((row: unknown) => (typeof row === "object" && row !== null ? (row as { server_id?: unknown }).server_id : undefined));
  return ids.every(id => typeof id === "string") ? ids.toSorted() : undefined;
}

/** Status and the owner list are two reads, so an owner admitted between them splits the pair; read again until both name the same owners. */
export async function readConsistentSnapshot(read: () => Promise<Snapshot>, attempts = SNAPSHOT_ATTEMPTS): Promise<Snapshot> {
  let last = await read();
  for (let attempt = 1; attempt < attempts; attempt++) {
    const status = (last.status as { servers?: unknown } | null)?.servers;
    const fromStatus = ownerIds(status);
    const fromList = ownerIds(last.list);
    if (fromStatus === undefined || fromList === undefined || JSON.stringify(fromStatus) === JSON.stringify(fromList)) return last;
    last = await read();
  }
  return last;
}

/** Status comes from the CLI and the owner list from the control server, as the pinned daemon exposes them. */
export async function openCorpusControl(definition: OwnedCorpusDefinition, cwd: string, clock: RestartClock, allowance: number): Promise<MuxControl> {
  const serve = new MuxSession(corpusControlInvocation(definition, ["serve"], cwd), cwd);
  const status = corpusControlInvocation(definition, ["status"], cwd);
  const expectTool = async (name: string, args: Record<string, unknown>, bounded = true): Promise<string> => {
    const reply = bounded ? await within(clock, allowance, () => serve.tool(name, args)) : await serve.tool(name, args);
    if (reply === "late") throw new Error(`Mux tool ${name} timed out`);
    if (reply.isError) throw new Error(`Mux tool ${name} failed`);
    return reply.text;
  };
  let initialized: Awaited<ReturnType<typeof within<void>>>;
  try { initialized = await within(clock, allowance, () => serve.initialize()); }
  catch (error) { await serve.close(clock, 1_000); throw error; }
  if (initialized === "late") { await serve.close(clock, 1_000); throw new Error("Mux control initialize timed out"); }
  return {
    snapshot: () => readConsistentSnapshot(async () => {
      const output = await run(status.command, [...status.args], { env: { ...status.env }, cwd, signal: AbortSignal.timeout(allowance), killSignal: "SIGKILL", windowsHide: true });
      return { status: JSON.parse(output.stdout) as unknown, list: JSON.parse(await expectTool("mux_list", { all: true, verbose: true })) as unknown };
    }),
    restart: async serverId => {
      const answer = JSON.parse(await expectTool("mux_restart", { server_id: serverId, force: false }, false)) as { ok?: unknown; server_id?: unknown };
      if (answer.ok !== true || !acknowledgesOwner(serverId, answer.server_id)) throw new Error("Mux restart was not acknowledged");
    },
    stop: async serverId => { await expectTool("mux_stop", { server_id: serverId }); },
    close: () => serve.close(clock, 10_000),
  };
}
