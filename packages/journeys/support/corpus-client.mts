#!/usr/bin/env node
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { bounded } from "./processes.mts";
import type { JourneyHarness } from "./harness.mts";

type Reply = { id: number; result?: unknown; error?: unknown };
export class CorpusClient {
  private sequence = 0;
  private readonly pending = new Map<number, (reply: Reply) => void>();
  private readonly child;
  private readonly harness: JourneyHarness;
  private readonly signal: AbortSignal;
  constructor(harness: JourneyHarness, signal: AbortSignal) {
    this.harness = harness;
    this.signal = signal;
    assert.ok(harness.corpusEnvironment);
    this.child = harness.processes.start(process.execPath, [fileURLToPath(new URL("../../mcp/dist/server.mjs", import.meta.url))], harness.corpusEnvironment, false, true);
    assert.ok(this.child.stdout);
    createInterface({ input: this.child.stdout }).on("line", line => {
      const reply = JSON.parse(line) as Reply;
      this.pending.get(reply.id)?.(reply);
    });
  }
  async request(method: string, params: unknown): Promise<unknown> {
    const id = ++this.sequence;
    const reply = new Promise<Reply>(resolve => this.pending.set(id, resolve));
    assert.ok(this.child.stdin);
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    try {
      const received = await bounded(reply, this.signal);
      assert.equal(received.error, undefined, JSON.stringify(received));
      this.harness.processes.check();
      return received.result;
    } finally { this.pending.delete(id); }
  }
  async connect(): Promise<void> {
    await this.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "corpus-journey", version: "1" } });
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  }
  async call(name: string, args: Record<string, unknown>): Promise<string> {
    const result = await this.request("tools/call", { name, arguments: args }) as { isError?: boolean; content: { type: string; text?: string }[] };
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const text = result.content.filter(item => item.type === "text").map(item => item.text).join("\n");
    assert.notEqual(text.length, 0, "MCP result must be explicit");
    return text;
  }
}
