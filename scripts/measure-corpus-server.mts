#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { accountCacheFolder } from "../packages/contract/src/config.ts";
import { CORPUS_READER_MCP_CLIENT_NAME } from "../packages/contract/src/corpus-mcp-tools.ts";
import { createHostReadRelay } from "../packages/mcp/scripts/smoke-support.mts";
import { cairnConfig } from "../packages/mcp/test/support.mts";
import { isMainModule } from "./main-module.mts";

const runExecFile = promisify(execFile);

export const MEASURE_CLIENT_NAME = "cairn-memory-measure";
export const MAX_SERVER_MEMORY_BYTES = 200 * 1024 * 1024;
const DEFAULT_QUERY = "architecture";
// Outlasts the worst-case connector retry, reader startup wait, and read deadline path (~65 s).
const DEFAULT_TIMEOUT_MS = 90_000;
const CHILD_CLOSE_GRACE_MS = 2_000;
const PROGRESS_INTERVAL_MS = 2_000;
const MCP_PROTOCOL_VERSION = "2025-06-18";

type ToolMeasurement = Readonly<{ isError: boolean; text: string; elapsedMs: number }>;

type ServerMemoryMeasurement = Readonly<{
  bundlePath: string;
  clientName: string;
  indexStatus: ToolMeasurement;
  aidbSearch: ToolMeasurement;
  memoryAfterStatusBytes: number;
  memoryAfterSearchBytes: number;
  maxMemoryBytes: number;
  passed: boolean;
  failureReason?: string;
}>;

export type MixedMeasurement = Readonly<{
  totalCalls: number;
  writeCalls: number;
  rankedWrites: number;
  modelLoaded: boolean;
  failedCalls: number;
  peakMemoryBytes: number;
  finalMemoryBytes: number;
  maxMemoryBytes: number;
  passed: boolean;
  failureReason?: string;
}>;

type MeasureOptions = Readonly<{
  query?: string;
  environment?: NodeJS.ProcessEnv;
  clientName?: string;
  timeoutMs?: number;
  readMemory?: (pid: number) => Promise<number>;
  onProgress?: (line: string) => void;
  progressIntervalMs?: number;
}>;

export type MixedMeasureOptions = MeasureOptions & Readonly<{
  totalCalls?: number;
  writeCalls?: number;
}>;

export function parsePsRssBytes(output: string): number {
  const trimmed = output.trim();
  if (!/^\d+$/u.test(trimmed)) throw new Error(`Unexpected ps rss output: ${trimmed || "(empty)"}`);
  const kilobytes = Number(trimmed);
  if (!Number.isSafeInteger(kilobytes) || kilobytes <= 0) throw new Error(`Invalid ps rss value: ${trimmed}`);
  return kilobytes * 1024;
}

export function parseTasklistMemoryBytes(output: string, pid: number): number {
  const expectedPid = String(pid);
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith('"') || !line.endsWith('"')) continue;
    const fields = line.slice(1, -1).split('","');
    if (fields.length < 5 || fields[1]?.trim() !== expectedPid) continue;
    const digits = (fields[4] ?? "").replace(/[^\d]/gu, "");
    const kilobytes = Number(digits);
    if (digits.length === 0 || !Number.isSafeInteger(kilobytes) || kilobytes <= 0) {
      throw new Error(`Invalid tasklist memory value: ${fields[4] ?? ""}`);
    }
    return kilobytes * 1024;
  }
  throw new Error(`Tasklist output did not contain PID ${expectedPid}`);
}

async function readChildMemoryBytes(pid: number, platform: NodeJS.Platform = process.platform): Promise<number> {
  if (platform === "win32") {
    const { stdout } = await runExecFile("tasklist", ["/FI", `PID eq ${String(pid)}`, "/FO", "CSV", "/NH"], { windowsHide: true });
    return parseTasklistMemoryBytes(stdout, pid);
  }
  const { stdout } = await runExecFile("ps", ["-o", "rss=", "-p", String(pid)], { windowsHide: true });
  return parsePsRssBytes(stdout);
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function evaluateMeasurement(
  indexStatus: ToolMeasurement,
  aidbSearch: ToolMeasurement,
  memoryAfterStatusBytes: number,
  memoryAfterSearchBytes: number,
  maxMemoryBytes = MAX_SERVER_MEMORY_BYTES,
): Readonly<{ passed: boolean; failureReason?: string }> {
  if (indexStatus.isError) return { passed: false, failureReason: `index_status failed: ${indexStatus.text}` };
  if (aidbSearch.isError) return { passed: false, failureReason: `aidb_search failed: ${aidbSearch.text}` };
  const peakBytes = Math.max(memoryAfterStatusBytes, memoryAfterSearchBytes);
  if (peakBytes > maxMemoryBytes) {
    return { passed: false, failureReason: `server memory ${formatMegabytes(peakBytes)} exceeded ${formatMegabytes(maxMemoryBytes)}` };
  }
  return { passed: true };
}

function extractToolReply(result: unknown): Readonly<{ isError: boolean; text: string }> {
  if (typeof result !== "object" || result === null) throw new Error("MCP tool result is not an object");
  const record = result as { isError?: unknown; content?: unknown };
  const parts = Array.isArray(record.content) ? record.content : [];
  const text = parts
    .map((part) => {
      if (typeof part !== "object" || part === null) return "";
      const block = part as { type?: unknown; text?: unknown };
      return block.type === "text" && typeof block.text === "string" ? block.text : "";
    })
    .join("\n");
  return { isError: record.isError === true, text };
}

async function withStepProgress<Value>(
  step: string,
  onProgress: ((line: string) => void) | undefined,
  intervalMs: number,
  run: () => Promise<Value>,
): Promise<Value> {
  if (onProgress === undefined) return await run();
  const started = performance.now();
  const timer = setInterval(() => {
    const seconds = Math.floor((performance.now() - started) / 1000);
    onProgress(`cairn: ${step} (${String(seconds)}s)`);
  }, intervalMs).unref();
  try {
    return await run();
  } finally {
    clearInterval(timer);
  }
}

async function withMeasuredServer<Result>(
  bundlePath: string,
  clientName: string,
  environment: NodeJS.ProcessEnv,
  timeoutMs: number,
  onProgress: ((line: string) => void) | undefined,
  progressIntervalMs: number,
  run: (pid: number, callTool: (name: string, args: Record<string, unknown>) => Promise<Readonly<{ isError: boolean; text: string }>>) => Promise<Result>,
): Promise<Result> {
  // The reading process's own client name reads locally and would hide forwarding regressions.
  if (clientName === CORPUS_READER_MCP_CLIENT_NAME) {
    throw new Error(`Measure script must not use the reading process client name (${CORPUS_READER_MCP_CLIENT_NAME})`);
  }
  const child = spawn(process.execPath, [bundlePath], {
    env: environment,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderrText = "";
  let closed = false;
  const pending = new Map<number, Readonly<{ resolve(value: unknown): void; reject(error: Error): void }>>();
  const failAll = (error: Error): void => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  const closePromise = new Promise<void>((resolveClose) => {
    child.once("close", (code, signal) => {
      closed = true;
      failAll(new Error(`Server exited (code ${String(code)}, signal ${String(signal)}): ${stderrText.trim().slice(-400)}`));
      resolveClose();
    });
  });
  child.once("error", (error) => { failAll(new Error(`Server failed to start: ${error.message}`, { cause: error })); });
  child.stdin.on("error", (error) => { failAll(new Error(`Server stdin error: ${error.message}`, { cause: error })); });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderrText += chunk; });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let parsed: { id?: unknown; result?: unknown; error?: unknown };
    try { parsed = JSON.parse(trimmed) as typeof parsed; }
    catch (error) { failAll(new Error(`Server wrote non-JSON output: ${trimmed.slice(0, 200)}`, { cause: error })); return; }
    if (typeof parsed.id !== "number") return;
    const waiter = pending.get(parsed.id);
    if (waiter === undefined) return;
    pending.delete(parsed.id);
    if (parsed.error !== undefined) waiter.reject(new Error(`MCP error: ${JSON.stringify(parsed.error)}`));
    else waiter.resolve(parsed.result);
  });
  let nextId = 0;
  const request = (method: string, params: unknown): Promise<unknown> => {
    if (closed) return Promise.reject(new Error("Server is already closed"));
    const requestId = ++nextId;
    return new Promise<unknown>((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        rejectRequest(new Error(`${method} timed out after ${String(timeoutMs)} ms`));
      }, timeoutMs);
      pending.set(requestId, {
        resolve: (value) => { clearTimeout(timer); resolveRequest(value); },
        reject: (error) => { clearTimeout(timer); rejectRequest(error); },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
    });
  };
  try {
    await withStepProgress("Initializing corpus server", onProgress, progressIntervalMs, () =>
      request("initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: clientName, version: "1" } }));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const pid = child.pid;
    if (pid === undefined) throw new Error("Server child has no PID");
    return await run(pid, async (name, args) => extractToolReply(await request("tools/call", { name, arguments: args })));
  } finally {
    if (!child.stdin.destroyed) child.stdin.end();
    if (!closed) {
      const killTimer = setTimeout(() => { if (!closed) child.kill("SIGKILL"); }, CHILD_CLOSE_GRACE_MS);
      await closePromise;
      clearTimeout(killTimer);
    }
  }
}

export async function measureCorpusServer(bundlePath: string, options: MeasureOptions = {}): Promise<ServerMemoryMeasurement> {
  const clientName = options.clientName ?? MEASURE_CLIENT_NAME;
  const query = options.query ?? DEFAULT_QUERY;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const readMemory = options.readMemory ?? ((pid: number) => readChildMemoryBytes(pid));
  const progressIntervalMs = options.progressIntervalMs ?? PROGRESS_INTERVAL_MS;
  return await withMeasuredServer(bundlePath, clientName, options.environment ?? process.env, timeoutMs, options.onProgress, progressIntervalMs,
    async (pid, callTool) => {
      const statusStart = performance.now();
      const statusReply = await withStepProgress("Calling index_status", options.onProgress, progressIntervalMs, () => callTool("index_status", {}));
      const indexStatus: ToolMeasurement = { ...statusReply, elapsedMs: Math.round(performance.now() - statusStart) };
      const memoryAfterStatusBytes = await readMemory(pid);

      const searchStart = performance.now();
      const searchReply = await withStepProgress("Calling aidb_search", options.onProgress, progressIntervalMs, () => callTool("aidb_search", { query }));
      const aidbSearch: ToolMeasurement = { ...searchReply, elapsedMs: Math.round(performance.now() - searchStart) };
      const memoryAfterSearchBytes = await readMemory(pid);

      const verdict = evaluateMeasurement(indexStatus, aidbSearch, memoryAfterStatusBytes, memoryAfterSearchBytes, MAX_SERVER_MEMORY_BYTES);
      return {
        bundlePath, clientName, indexStatus, aidbSearch,
        memoryAfterStatusBytes, memoryAfterSearchBytes, maxMemoryBytes: MAX_SERVER_MEMORY_BYTES, ...verdict,
      };
    });
}

function mixedReadCall(callIndex: number, query: string): Readonly<{ name: string; args: Record<string, unknown> }> {
  const readSlot = callIndex % 4;
  if (readSlot === 1) return { name: "aidb_search", args: { query } };
  if (readSlot === 2) return { name: "aidb_topics", args: {} };
  if (readSlot === 3) return { name: "aidb_get", args: { relative_path: "notes/seed-a.md" } };
  return { name: "index_status", args: {} };
}

export function evaluateMixedMeasurement(summary: Readonly<{
  totalCalls: number;
  writeCalls: number;
  rankedWrites: number;
  modelLoaded: boolean;
  failedCalls: number;
  peakMemoryBytes: number;
  maxMemoryBytes?: number;
}>): Readonly<{ passed: boolean; failureReason?: string }> {
  const maxMemoryBytes = summary.maxMemoryBytes ?? MAX_SERVER_MEMORY_BYTES;
  if (summary.failedCalls > 0) {
    return { passed: false, failureReason: `${String(summary.failedCalls)} of ${String(summary.totalCalls)} mixed calls returned isError` };
  }
  if (summary.modelLoaded && summary.writeCalls > 0 && summary.rankedWrites === 0) {
    return { passed: false, failureReason: `0 of ${String(summary.writeCalls)} topicless writes received ranked suggestions with a loaded search model` };
  }
  if (summary.peakMemoryBytes > maxMemoryBytes) {
    return { passed: false, failureReason: `mixed server peak memory ${formatMegabytes(summary.peakMemoryBytes)} exceeded ${formatMegabytes(maxMemoryBytes)}` };
  }
  return { passed: true };
}

function indexStatusShowsLoadedModel(statusText: string): boolean {
  return statusText.includes("engine: hybrid") && !statusText.includes("dense: DEGRADED");
}

/** Runs 100 mixed read/write calls (20 topicless writes) against scratch state with a real warm reader. */
export async function measureCorpusServerMixedScratch(
  bundlePath: string,
  options: MixedMeasureOptions = {},
): Promise<MixedMeasurement> {
  const clientName = options.clientName ?? MEASURE_CLIENT_NAME;
  if (clientName === CORPUS_READER_MCP_CLIENT_NAME) {
    throw new Error(`Measure script must not use the reading process client name (${CORPUS_READER_MCP_CLIENT_NAME})`);
  }
  const totalCalls = options.totalCalls ?? 100;
  const writeCalls = options.writeCalls ?? 20;
  const query = options.query ?? DEFAULT_QUERY;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const readMemory = options.readMemory ?? ((pid: number) => readChildMemoryBytes(pid));
  const progressIntervalMs = options.progressIntervalMs ?? PROGRESS_INTERVAL_MS;
  const scratch = await mkdtemp(join(tmpdir(), "cairn-measure-mixed-"));
  const authoringRoot = join(scratch, "authoring");
  const configHome = join(scratch, "config");
  const relay = await createHostReadRelay();
  try {
    await mkdir(join(authoringRoot, "_topics"), { recursive: true });
    await mkdir(join(authoringRoot, "notes"), { recursive: true });
    await mkdir(join(configHome, "cairn"), { recursive: true });
    await writeFile(join(authoringRoot, "_topics", "home.md"), "---\ntitle: Home\ndocs:\n  - notes/seed-a.md\n  - notes/seed-b.md\ntickets: []\n---\n", "utf8");
    await writeFile(join(authoringRoot, "notes", "seed-a.md"), "# Architecture seed A\n\nArchitecture design notes.\n", "utf8");
    await writeFile(join(authoringRoot, "notes", "seed-b.md"), "# Architecture seed B\n\nMore architecture notes.\n", "utf8");
    const publisherConfig = join(scratch, "publisher.json");
    await writeFile(publisherConfig, JSON.stringify({
      corpusHome: join(scratch, "corpus-home"),
      remoteUrl: "file:///unused-measure-remote",
      fetchIntervalMinutes: 5,
      freshnessWindowMinutes: 15,
      canonical: { host: hostname().split(".")[0], authoringRoot },
    }), "utf8");
    await writeFile(join(configHome, "cairn", "config.json"), JSON.stringify({
      ...cairnConfig({
        nodeId: "measure-host",
        canonicalNodeId: "measure-host",
        sidecarPort: 8420,
        corpusRoot: join(scratch, "snapshots"),
        authoringRoot,
        connectorStateRoot: relay.stateRoot,
        corpusPublisher: { nodePath: process.execPath, serverPath: bundlePath },
      }),
      paths: { sessionRoot: join(scratch, "sessions"), corpusRoot: join(scratch, "snapshots") },
    }), "utf8");
    const environment: NodeJS.ProcessEnv = {
      ...(options.environment ?? process.env),
      HOME: scratch,
      USERPROFILE: scratch,
      XDG_CONFIG_HOME: configHome,
      XDG_STATE_HOME: join(scratch, "state"),
      AIDB_CORPUS_CONFIG: publisherConfig,
      AIDB_ROOT: authoringRoot,
      CAIRN_VEC_DB: join(scratch, "vec.db"),
      CAIRN_FASTEMBED_CACHE: (options.environment ?? process.env).CAIRN_FASTEMBED_CACHE ?? join(accountCacheFolder(homedir()), "fastembed"),
    };
    delete environment.CAIRN_CORPUS_WRITE_LOCK_DB;
    await withStepProgress("Starting host corpus reader", options.onProgress, progressIntervalMs, () =>
      relay.startReader(environment as Record<string, string>));
    return await withMeasuredServer(bundlePath, clientName, environment, timeoutMs, options.onProgress, progressIntervalMs,
      async (pid, callTool) => {
        let failedCalls = 0;
        let writesSent = 0;
        let rankedWrites = 0;
        let modelLoaded = false;
        let peakMemoryBytes = 0;
        let finalMemoryBytes = 0;
        const writeStride = writeCalls > 0 ? Math.max(1, Math.floor(totalCalls / writeCalls)) : totalCalls + 1;
        await withStepProgress(`Running ${String(totalCalls)} mixed corpus calls`, options.onProgress, progressIntervalMs, async () => {
          for (let callIndex = 0; callIndex < totalCalls; callIndex += 1) {
            const isWrite = writesSent < writeCalls && callIndex % writeStride === 0;
            const nextCall = isWrite
              ? {
                name: "aidb_write",
                args: {
                  relative_path: `notes/mixed-${String(++writesSent).padStart(3, "0")}.md`,
                  content: `# Mixed note ${String(writesSent)}\n\nArchitecture design notes for mixed write ${String(writesSent)}.\n`,
                  source: "mcp:measure-mixed",
                },
              }
              : mixedReadCall(callIndex, query);
            const reply = await callTool(nextCall.name, nextCall.args);
            if (nextCall.name === "index_status" && !reply.isError && indexStatusShowsLoadedModel(reply.text)) {
              modelLoaded = true;
            }
            if (isWrite && !reply.isError && reply.text.includes("`home` | Home | confidence ")) rankedWrites += 1;
            if (reply.isError) failedCalls += 1;
            if (callIndex === 0 || (callIndex + 1) % 25 === 0 || callIndex === totalCalls - 1) {
              finalMemoryBytes = await readMemory(pid);
              peakMemoryBytes = Math.max(peakMemoryBytes, finalMemoryBytes);
            }
          }
        });
        const verdict = evaluateMixedMeasurement({
          totalCalls, writeCalls: writesSent, rankedWrites, modelLoaded, failedCalls, peakMemoryBytes, maxMemoryBytes: MAX_SERVER_MEMORY_BYTES,
        });
        return {
          totalCalls, writeCalls: writesSent, rankedWrites, modelLoaded, failedCalls,
          peakMemoryBytes, finalMemoryBytes, maxMemoryBytes: MAX_SERVER_MEMORY_BYTES, ...verdict,
        };
      });
  } finally {
    await relay.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

async function runCli(argumentsList: readonly string[]): Promise<number> {
  const mixedScratch = argumentsList.includes("--mixed-scratch");
  const positional = argumentsList.filter((argument) => argument !== "--mixed-scratch");
  const bundlePath = positional[0];
  if (bundlePath === undefined || bundlePath.trim().length === 0) {
    process.stderr.write("Usage: node scripts/measure-corpus-server.mts <installed server bundle> [query] [--mixed-scratch]\n");
    return 1;
  }
  if (mixedScratch) {
    const mixed = await measureCorpusServerMixedScratch(bundlePath, {
      query: positional[1] ?? DEFAULT_QUERY,
      onProgress: (line) => { process.stderr.write(`${line}\n`); },
    });
    process.stdout.write(`mixed (${String(mixed.totalCalls)} calls, ${String(mixed.writeCalls)} topicless writes, ${String(mixed.rankedWrites)} ranked): failed=${String(mixed.failedCalls)}, peak=${formatMegabytes(mixed.peakMemoryBytes)} (${String(mixed.peakMemoryBytes)} bytes), final=${formatMegabytes(mixed.finalMemoryBytes)} (${String(mixed.finalMemoryBytes)} bytes)\n`);
    if (!mixed.modelLoaded) {
      process.stdout.write("no search model loaded; ranked topic suggestions not required\n");
    }
    if (!mixed.passed) {
      process.stderr.write(`FAIL: ${mixed.failureReason ?? "mixed measurement failed"}\n`);
      return 1;
    }
    return 0;
  }
  const measurement = await measureCorpusServer(bundlePath, {
    query: positional[1] ?? DEFAULT_QUERY,
    onProgress: (line) => { process.stderr.write(`${line}\n`); },
  });
  process.stdout.write(`index_status: ${measurement.indexStatus.isError ? "error" : "ok"} (${String(measurement.indexStatus.elapsedMs)} ms), memory: ${formatMegabytes(measurement.memoryAfterStatusBytes)} (${String(measurement.memoryAfterStatusBytes)} bytes)\n`);
  process.stdout.write(`aidb_search: ${measurement.aidbSearch.isError ? "error" : "ok"} (${String(measurement.aidbSearch.elapsedMs)} ms), memory: ${formatMegabytes(measurement.memoryAfterSearchBytes)} (${String(measurement.memoryAfterSearchBytes)} bytes)\n`);
  if (!measurement.passed) {
    process.stderr.write(`FAIL: ${measurement.failureReason ?? "measurement failed"}\n`);
    return 1;
  }
  return 0;
}

if (isMainModule(process.argv[1], import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      process.stderr.write(`FAIL: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
