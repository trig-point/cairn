import { CORPUS_WIRE_READ_TOOL_NAMES, SUGGEST_TOPICS_INTERNAL_READ, typedCorpusDocumentSchema, wantsTypedCorpusRead, type CorpusHelperReading, type CorpusWireReadToolName, corpusReaderRestartingMessage, corpusReaderSilentMessage, notCorpusHostMessage } from "@cairn/contract";
import { APP_SURFACE_SCHEMAS } from "@cairn/contract/app-surface";
import { CORPUS_READER_WAIT_MS, type CorpusReadResult, type SidecarToConnectorFrame } from "@cairn/contract/fleet";
import type { CorpusSectionDefinition, CorpusSectionPort } from "@cairn/corpus-core";
import { ReadError } from "@cairn/corpus-core/errors";
import { isAbsolute } from "node:path";
import type { UplinkTimer } from "../uplink/socket.ts";
import type { PublisherCommand } from "./mcp-stdio.ts";
import { createCorpusReaderSession, type CorpusReaderSession } from "./reader-transport.ts";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

// Retry without a tight crash loop, but keep recovery fast.
const CORPUS_READER_BACKOFF_INITIAL_MS = 1_000;
const CORPUS_READER_BACKOFF_MAX_MS = 30_000;
export const CORPUS_READER_EXIT_WINDOW_MS = 5 * 60_000;
const CORPUS_READER_FAILING_EXITS = 3;
// Under the 30 s the host gives a member's read, so a refusal says restarting before the host gives up.
// A read that waits and then runs long can still pass those 30 s.
export { CORPUS_READER_WAIT_MS };
/** How long ending a helper may take before the reader counts as failing. */
export const CORPUS_READER_CLOSE_MS = 10_000;
export const CORPUS_READER_MEMORY_LIMIT_BYTES = 2.5 * 1024 ** 3;
export const CORPUS_READER_REPLACE_QUIET_MS = 60_000;
/** Between two replacements, and how long a reader that is never quiet stays over its limit. */
export const CORPUS_READER_REPLACE_HOUR_MS = 60 * 60_000;

export type CorpusReaderOptions = Readonly<{
  canonicalNodeId: string | undefined;
  nodeId: string;
  command: PublisherCommand;
  environment?: NodeJS.ProcessEnv;
  timer?: UplinkTimer;
  now?: () => number;
  createSession?: () => CorpusReaderSession;
  onDiagnostic?: (message: string, error?: unknown) => void;
}>;

export type CorpusReaderReply =
  | Extract<CorpusReadResult, { outcome: "answered" }>
  | Readonly<{ outcome: "refused"; refusal: "host-corpus-restarting" | "not-canonical-host" | "typed-read-unavailable"; message: string }>;

export interface CorpusReaderPort {
  start(): void;
  stop(): Promise<void>;
  current(): CorpusHelperReading;
  call(tool: CorpusWireReadToolName, arguments_: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<CorpusReaderReply>;
}

type CorpusSectionFrame = Extract<SidecarToConnectorFrame, { type: `corpus.section.${string}` }>;
type SectionReaderOptions = Pick<CorpusReaderOptions, "canonicalNodeId" | "nodeId" | "onDiagnostic"> & Readonly<{
  corpusRoot: string | undefined;
  protectedPrefixes: readonly string[] | undefined;
}>;
export const corpusSectionNotFound = {
  outcome: "refused", refusal: "NOT_FOUND", message: "No such corpus document",
} as const satisfies CorpusReadResult;

const under = (path: string, prefix: string): boolean => path === prefix || path.startsWith(`${prefix}/`);

function narrowScope(scope: CorpusSectionDefinition, pathPrefix: string | undefined): CorpusSectionDefinition {
  const prefix = pathPrefix?.normalize("NFC").replace(/^\.\/|\/+$/gu, "");
  if (!prefix) return scope;
  return {
    ...scope,
    allowedPrefixes: scope.allowedPrefixes.flatMap((allowed) => under(allowed, prefix) ? [allowed] : under(prefix, allowed) ? [prefix] : []),
    includedPaths: scope.includedPaths?.filter((path) => under(path, prefix)) ?? [],
  };
}

const sectionAnswer = (value: object): CorpusReadResult => ({ outcome: "answered", isError: false, text: JSON.stringify(value) });
const sectionDocument = APP_SURFACE_SCHEMAS.corpusDocResponse.strip();
const sectionEntry = APP_SURFACE_SCHEMAS.corpusListResponse.shape.docs.element.strip();
const MAX_ACTIVE_SECTION_READS = 2;

type Generation = { session: CorpusReaderSession; ready: boolean; pending: Set<() => void>; asking: boolean };
/** The one wording for a reading process that cannot answer. */
export const corpusReaderRestarting = (nodeId: string): CorpusReaderReply => ({ outcome: "refused", refusal: "host-corpus-restarting", message: corpusReaderRestartingMessage(nodeId) });
const systemTimer: UplinkTimer = {
  setTimeout: (callback, delay) => setTimeout(callback, delay).unref(),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export class CorpusReader implements CorpusReaderPort {
  static #activeSectionReads = 0;
  #generation: Generation | undefined;
  #running = false;
  #stopped = false;
  #stop: Promise<void> | undefined;
  #restart: unknown;
  #exits: number[] = [];
  #reapingFailure: Error | undefined;
  readonly #closing = new Set<Promise<void>>();
  readonly #waiting = new Set<() => void>();
  #overSince: number | undefined;
  #replacedAt: number | undefined;
  #quiet: unknown;
  /** Helpers that did not end in time. No successor starts while one may live. */
  #unended = 0;
  readonly #timer: UplinkTimer;
  readonly #now: () => number;
  readonly #create: () => CorpusReaderSession;
  readonly #options: CorpusReaderOptions;

  public constructor(options: CorpusReaderOptions) {
    this.#options = options;
    this.#timer = options.timer ?? systemTimer;
    this.#now = options.now ?? (() => performance.now());
    this.#create = options.createSession ?? (() => createCorpusReaderSession(options.command, options.environment ?? process.env, options.onDiagnostic ?? (() => undefined)));
  }

  public get pid(): number | undefined { return this.#generation?.session.pid; }

  public start(): void {
    if (this.#running || this.#stop !== undefined || !this.#canonical()) return;
    this.#running = true;
    this.#launch();
  }

  public current(): CorpusHelperReading {
    this.#exits = this.#recentExits(this.#now());
    return { state: this.#reapingFailure !== undefined || this.#unended > 0 || this.#exits.length >= CORPUS_READER_FAILING_EXITS ? "failing"
      : this.#generation?.ready === true ? "ready" : "restarting", exitsInWindow: this.#exits.length };
  }

  public static async callSection(options: SectionReaderOptions, frame: CorpusSectionFrame): Promise<CorpusReadResult> {
    const { corpusRoot, protectedPrefixes, canonicalNodeId, nodeId } = options;
    const savedScope = frame.scope;
    if (!nodeId || nodeId !== canonicalNodeId || savedScope?.canonicalNodeId !== nodeId || !corpusRoot || !isAbsolute(corpusRoot)) {
      return corpusSectionNotFound;
    }
    if (!("kind" in savedScope) && !protectedPrefixes?.length) return corpusSectionNotFound;
    if (this.#activeSectionReads >= MAX_ACTIVE_SECTION_READS) {
      return { outcome: "refused", refusal: "read-limit-reached", message: "Corpus section reader is busy" };
    }
    this.#activeSectionReads += 1;
    try {
      return await this.#readSection(nodeId, corpusRoot, protectedPrefixes ?? [], frame, savedScope, options.onDiagnostic);
    } catch (error) {
      if (error instanceof ReadError && error.code === "NOT_FOUND") return corpusSectionNotFound;
      options.onDiagnostic?.("corpus section read failed", error);
      return { outcome: "refused", refusal: "host-corpus-restarting", message: "Corpus section read failed" };
    } finally {
      this.#activeSectionReads -= 1;
    }
  }

  static async #readSection(nodeId: string, corpusRoot: string, protectedPrefixes: readonly string[],
    frame: CorpusSectionFrame, savedScope: NonNullable<CorpusSectionFrame["scope"]>, onDiagnostic: SectionReaderOptions["onDiagnostic"]): Promise<CorpusReadResult> {
    const { createFileCorpusSectionPort, normalizeSectionScope } = await import("@cairn/corpus-core");
    const request = frame.arguments;
    const pathPrefix = "pathPrefix" in request ? request.pathPrefix : undefined;
    const options = { canonicalNodeId: nodeId, protectedPrefixes, corpus: { aidbRoot: corpusRoot } };
    if ("kind" in savedScope) {
      const port = createFileCorpusSectionPort({ ...options, kind: savedScope.kind, topicSlugs: savedScope.topicSlugs, onDiagnostic,
        ...(pathPrefix === undefined ? {} : { pathPrefix }) });
      return this.#readFromSection(port, frame);
    }
    const scope = normalizeSectionScope({
      ...savedScope, includedPaths: savedScope.includedPaths ?? [], excludedPrefixes: savedScope.excludedPrefixes ?? [],
    }, protectedPrefixes, nodeId);
    if (scope.kind === "denied") return corpusSectionNotFound;
    const definition = narrowScope(scope, pathPrefix);
    if (normalizeSectionScope(definition, protectedPrefixes, nodeId).kind === "denied") {
      if (frame.type === "corpus.section.search") return sectionAnswer({ hits: [], searchMode: "keyword-only" });
      return frame.type === "corpus.section.list" ? sectionAnswer({ docs: [] }) : corpusSectionNotFound;
    }
    return this.#readFromSection(createFileCorpusSectionPort({ ...options, definition }), frame);
  }

  static async #readFromSection(port: CorpusSectionPort, frame: CorpusSectionFrame): Promise<CorpusReadResult> {
    switch (frame.type) {
      case "corpus.section.get":
        return sectionAnswer(sectionDocument.parse(await port.get(frame.arguments.path)));
      case "corpus.section.list": {
        const docs = (await port.list()).slice(0, frame.arguments.limit).map((doc) => sectionEntry.parse(doc));
        return sectionAnswer({ docs });
      }
      case "corpus.section.search": {
        const { query, limit } = frame.arguments;
        const { hits, searchMode } = await port.search({ query, ...(limit === undefined ? {} : { limit }) });
        return sectionAnswer({ searchMode, hits: hits.map(({ path, h1, mtimeMs, matchedIn, snippet }) => ({ path, h1, mtimeMs, matchedIn, snippet })) });
      }
    }
  }

  public async call(tool: CorpusWireReadToolName, arguments_: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<CorpusReaderReply> {
    signal?.throwIfAborted();
    if (!this.#canonical()) return { outcome: "refused", refusal: "not-canonical-host", message: notCorpusHostMessage(this.#options.nodeId) };
    if (!(CORPUS_WIRE_READ_TOOL_NAMES as readonly string[]).includes(tool)) throw new Error("Forbidden corpus read tool");
    // Post-write suggestions never hold a write for a starting reader; other reads wait once.
    if (this.#generation?.ready !== true) {
      if (tool === SUGGEST_TOPICS_INTERNAL_READ || !(await this.#readyInTime(signal))) return corpusReaderRestarting(this.#options.nodeId);
    }
    const generation = this.#generation;
    if (!this.#running || generation?.ready !== true) return corpusReaderRestarting(this.#options.nodeId);
    this.#cancelQuiet();
    const typed = wantsTypedCorpusRead(tool, arguments_);
    const called = generation.session.call(tool, arguments_, signal).then(({ isError, text, structuredContent, residentBytes }): CorpusReaderReply => {
      if (this.#generation !== generation) return corpusReaderRestarting(this.#options.nodeId);
      if (residentBytes !== undefined) this.#overSince = residentBytes > CORPUS_READER_MEMORY_LIMIT_BYTES ? this.#overSince ?? this.#now() : undefined;
      const answer = { outcome: "answered", isError, text } as const;
      if (!typed || isError) return answer;
      const structured = typedCorpusDocumentSchema.safeParse(structuredContent);
      return structured.success ? { ...answer, structuredContent: structured.data }
        : { outcome: "refused", refusal: "typed-read-unavailable", message: "The corpus reader returned no valid structured document" };
    },
    (error: unknown) => {
      signal?.throwIfAborted();
      this.#options.onDiagnostic?.("corpus reader call failed", error);
      if (!(error instanceof McpError && error.code === Number(ErrorCode.RequestTimeout))) {
        this.#retire(generation);
        return corpusReaderRestarting(this.#options.nodeId);
      }
      this.#askAfterStall(generation);
      return { ...corpusReaderRestarting(this.#options.nodeId), message: corpusReaderSilentMessage(this.#options.nodeId) };
    });
    let settleLost!: () => void;
    const lost = new Promise<CorpusReaderReply>((resolveLost) => { settleLost = () => resolveLost(corpusReaderRestarting(this.#options.nodeId)); });
    generation.pending.add(settleLost);
    try { return await Promise.race([called, lost]); }
    finally {
      generation.pending.delete(settleLost);
      this.#replaceWhenOver();
    }
  }

  public stop(): Promise<void> {
    if (this.#stop !== undefined) return this.#stop;
    this.#running = false;
    this.#stopped = true;
    if (this.#restart !== undefined) this.#timer.clearTimeout(this.#restart);
    this.#restart = undefined;
    this.#cancelQuiet();
    const generation = this.#generation;
    this.#generation = undefined;
    this.#wake();
    if (generation !== undefined) { this.#lose(generation); void this.#close(generation.session); }
    return this.#stop = Promise.all([...this.#closing]).then(() => { if (this.#reapingFailure !== undefined) throw this.#reapingFailure; });
  }

  #canonical(): boolean { return this.#options.canonicalNodeId === this.#options.nodeId; }

  #launch(): void {
    let session: CorpusReaderSession;
    try { session = this.#create(); }
    catch (error) { this.#options.onDiagnostic?.("corpus reader launch failed", error); this.#schedule(Promise.resolve()); return; }
    const generation: Generation = { session, ready: false, pending: new Set(), asking: false };
    this.#generation = generation;
    generation.session.onExit = () => this.#retire(generation);
    let initialized: Promise<void>;
    try { initialized = generation.session.initialize(); }
    catch (error) { initialized = Promise.reject(error instanceof Error ? error : new Error("Corpus reader initialize failed", { cause: error })); }
    void initialized.then(() => {
      if (!this.#running || this.#generation !== generation) return;
      generation.ready = true;
      this.#wake();
    }, (error: unknown) => { this.#options.onDiagnostic?.("corpus reader initialize failed", error); this.#retire(generation); });
  }

  /** Settles when the helper has ended; until then, or when ending fails, waiting reads are not held. */
  #close(session: CorpusReaderSession): Promise<void> {
    let overdue = false;
    let limit: unknown;
    const closing = Promise.resolve().then(() => {
      limit = this.#timer.setTimeout(() => {
        overdue = true;
        this.#unended += 1;
        this.#options.onDiagnostic?.("corpus reader did not end in time");
        this.#wake();
      }, CORPUS_READER_CLOSE_MS);
      return session.close();
    });
    this.#closing.add(closing);
    void closing.finally(() => {
      this.#timer.clearTimeout(limit);
      if (overdue) this.#unended -= 1;
      this.#closing.delete(closing);
    }).catch((error: unknown) => {
      this.#reapingFailure = error instanceof Error ? error : new Error("Corpus reader shutdown failed", { cause: error });
      this.#options.onDiagnostic?.("corpus reader shutdown failed", error);
      this.#wake();
    });
    return closing;
  }

  /** A slow read says nothing about the helper; one that answers no ping is replaced. */
  #askAfterStall(generation: Generation): void {
    if (this.#generation !== generation || generation.asking) return;
    generation.asking = true;
    void generation.session.ping().then(() => { generation.asking = false; }, (error: unknown) => {
      this.#options.onDiagnostic?.("corpus reader answers nothing", error);
      this.#retire(generation);
    });
  }

  #retire(generation: Generation): void {
    if (this.#generation !== generation) return;
    this.#generation = undefined;
    this.#overSince = undefined;
    this.#cancelQuiet();
    this.#lose(generation);
    this.#schedule(this.#close(generation.session));
  }

  #lose(generation: Generation): void {
    for (const settle of generation.pending) settle();
    generation.pending.clear();
  }

  /** False at once for a stopped or failing reader, and when the wait ends without a ready one. */
  #readyInTime(signal: AbortSignal | undefined): Promise<boolean> {
    // Allow waiting before start() so reads arriving while the connector boots wait instead of failing at once.
    if (this.#stopped || this.current().state === "failing") return Promise.resolve(false);
    return new Promise((resolveReady, rejectReady) => {
      const done = (): void => {
        this.#timer.clearTimeout(limit);
        this.#waiting.delete(woken);
        signal?.removeEventListener("abort", abort);
      };
      const woken = (): void => {
        const ready = this.#running && this.#generation?.ready === true;
        if (!ready && !this.#stopped && this.current().state !== "failing") return;
        done();
        resolveReady(ready);
      };
      const abort = (): void => { done(); rejectReady(signal!.reason as Error); };
      const limit = this.#timer.setTimeout(() => { done(); resolveReady(false); }, CORPUS_READER_WAIT_MS);
      this.#waiting.add(woken);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  #wake(): void {
    for (const woken of [...this.#waiting]) woken();
  }

  /** Looked at when a read ends, so only a reader with no read in flight is ever replaced. */
  #replaceWhenOver(): void {
    this.#cancelQuiet();
    const generation = this.#generation;
    if (!this.#running || generation === undefined || generation.pending.size > 0 || this.#overSince === undefined) return;
    const now = this.#now();
    const spacing = this.#replacedAt === undefined ? 0 : this.#replacedAt + CORPUS_READER_REPLACE_HOUR_MS - now;
    if (spacing <= 0 && now - this.#overSince >= CORPUS_READER_REPLACE_HOUR_MS) { this.#replace(generation); return; }
    this.#quiet = this.#timer.setTimeout(() => { this.#quiet = undefined; this.#replace(generation); }, Math.max(CORPUS_READER_REPLACE_QUIET_MS, spacing));
  }

  #cancelQuiet(): void {
    if (this.#quiet !== undefined) this.#timer.clearTimeout(this.#quiet);
    this.#quiet = undefined;
  }

  /** A planned replacement is no exit: it does not count toward a failing reader. */
  #replace(generation: Generation): void {
    if (!this.#running || this.#generation !== generation || generation.pending.size > 0) return;
    this.#options.onDiagnostic?.("corpus reader replaced: it holds more memory than its limit");
    this.#replacedAt = this.#now();
    this.#overSince = undefined;
    this.#generation = undefined;
    void this.#close(generation.session).then(() => {
      if (this.#running && this.#generation === undefined && this.#restart === undefined) this.#launch();
    }, (error: unknown) => this.#options.onDiagnostic?.("corpus reader could not be reaped", error));
  }

  #recentExits(now: number): number[] {
    return this.#exits.filter((at) => now - at < CORPUS_READER_EXIT_WINDOW_MS);
  }

  #schedule(closed: Promise<void>): void {
    const exitedAt = this.#now();
    this.#exits = this.#recentExits(exitedAt);
    this.#exits.push(exitedAt);
    this.#wake();
    const delay = Math.min(CORPUS_READER_BACKOFF_INITIAL_MS * 2 ** (this.#exits.length - 1), CORPUS_READER_BACKOFF_MAX_MS);
    void closed.then(() => {
      if (!this.#running) return;
      this.#restart = this.#timer.setTimeout(() => { this.#restart = undefined; if (this.#running) this.#launch(); }, delay);
    }, (error: unknown) => this.#options.onDiagnostic?.("corpus reader could not be reaped", error));
  }
}
