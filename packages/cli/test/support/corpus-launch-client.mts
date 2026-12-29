import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { CorpusInvocation } from "../../src/corpus-launch.ts";

type Reply = { id: number; result?: { serverInfo?: { name: string }; content?: { text: string }[]; isError?: boolean }; error?: { code: number; message: string } };
export class McpStdioClient {
  public readonly child: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private pending = new Map<number, { resolve: (value: Reply) => void; reject: (error: Error) => void }>();
  private signal: AbortSignal;
  private stderr = Buffer.alloc(0);
  private stderrTruncated = false;
  private readonly environmentValues: string[];
  public constructor(invocation: CorpusInvocation, cwd: string, env: Record<string, string>, signal: AbortSignal) {
    this.signal = signal;
    this.environmentValues = [...Object.values(env), ...invocation.args.filter(argument => /^[A-Z_][A-Z_0-9]*=/u.test(argument))
      .map(argument => argument.slice(argument.indexOf("=") + 1))].filter(value => value.length > 0)
      .flatMap(value => [value, JSON.stringify(value).slice(1, -1)]).sort((left, right) => right.length - left.length);
    this.child = spawn(invocation.command, [...invocation.args], { cwd, env, signal, stdio: "pipe", windowsHide: true });
    this.child.stderr.on("data", (chunk: Buffer) => {
      const combined = Buffer.concat([this.stderr, chunk]);
      this.stderrTruncated ||= combined.length > 8_192;
      this.stderr = Buffer.from(combined.subarray(-8_192));
    });
    createInterface({ input: this.child.stdout }).on("line", line => {
      const message = JSON.parse(line) as Reply;
      const pending = this.pending.get(message.id);
      if (pending !== undefined) { this.pending.delete(message.id); pending.resolve(message); }
    });
    this.child.on("close", code => {
      for (const pending of this.pending.values()) pending.reject(this.exitError(code));
      this.pending.clear();
    });
    this.child.on("error", error => {
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
    });
  }
  private exitError(code: number | null): Error {
    let detail = this.stderr.toString("utf8");
    if (this.stderrTruncated) {
      const newline = detail.indexOf("\n");
      detail = newline < 0 ? "(truncated)" : detail.slice(newline + 1);
    }
    for (const value of this.environmentValues) detail = detail.replaceAll(value, "[redacted]");
    detail = detail.replace(/((?:token|password|secret|api[_-]?key)(?:\\["']|["'])?\s*[:=]\s*)(?:\\"(?:\\\\[\s\S]|[^\\]|\\(?!"))*?\\"|\\'(?:\\\\[\s\S]|[^\\]|\\(?!'))*?\\'|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[^\s]+)/giu, "$1[redacted]")
      .replace(/(Bearer\s+)[^\s]+/giu, "$1[redacted]")
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/giu, "$1[redacted]@");
    return new Error(`Mux client exited ${code}; stderr: ${Buffer.from(detail.trim()).subarray(-8_192).toString("utf8") || "(empty)"}`);
  }
  public async request(method: string, params: unknown = {}): Promise<Reply> {
    this.signal.throwIfAborted();
    if (this.child.exitCode !== null || this.child.signalCode !== null) throw this.exitError(this.child.exitCode);
    const id = ++this.nextId;
    const result = new Promise<Reply>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return result;
  }
  public async initialize(serverName = "env-fixture", clientName = "env-test"): Promise<void> {
    const response = await this.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: clientName, version: "1" } });
    assert.equal(response.result?.serverInfo?.name, serverName);
    this.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    await this.request("tools/list");
  }
  public async environment(): Promise<{ env: Record<string, string>; pid: number }> {
    const response = await this.request("tools/call", { name: "environment", arguments: {} });
    assert.equal(response.error, undefined, JSON.stringify(response));
    return JSON.parse(response.result!.content![0]!.text) as { env: Record<string, string>; pid: number };
  }
  public async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const closed = new Promise<void>(resolve => this.child.once("close", () => resolve()));
    this.child.kill("SIGTERM"); await closed;
  }
}
