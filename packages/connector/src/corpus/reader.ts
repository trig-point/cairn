import { CORPUS_READ_TOOL_NAMES, typedCorpusDocumentSchema, wantsTypedCorpusRead, type CorpusHelperReading, type CorpusReadToolName } from "@cairn/contract";
import type { CorpusReadResult } from "@cairn/contract/fleet";
import type { UplinkTimer } from "../uplink/socket.ts";
import type { PublisherCommand } from "./mcp-stdio.ts";
import { createCorpusReaderSession, type CorpusReaderSession } from "./reader-transport.ts";

// Retry without a tight crash loop, but keep recovery fast.
const CORPUS_READER_BACKOFF_INITIAL_MS = 1_000;
const CORPUS_READER_BACKOFF_MAX_MS = 30_000;
export const CORPUS_READER_EXIT_WINDOW_MS = 5 * 60_000;
const CORPUS_READER_FAILING_EXITS = 3;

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
  call(tool: CorpusReadToolName, arguments_: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<CorpusReaderReply>;
}

type Generation = { session: CorpusReaderSession; ready: boolean; pending: Set<() => void> };
const restarting = (): CorpusReaderReply => ({ outcome: "refused", refusal: "host-corpus-restarting", message: "Corpus reader restarting" });
const systemTimer: UplinkTimer = {
  setTimeout: (callback, delay) => setTimeout(callback, delay).unref(),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export class CorpusReader implements CorpusReaderPort {
  #generation: Generation | undefined;
  #running = false;
  #stop: Promise<void> | undefined;
  #restart: unknown;
  #exits: number[] = [];
  #reapingFailure: Error | undefined;
  readonly #closing = new Set<Promise<void>>();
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
    return { state: this.#reapingFailure !== undefined || this.#exits.length >= CORPUS_READER_FAILING_EXITS ? "failing"
      : this.#generation?.ready === true ? "ready" : "restarting", exitsInWindow: this.#exits.length };
  }

  public async call(tool: CorpusReadToolName, arguments_: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<CorpusReaderReply> {
    signal?.throwIfAborted();
    if (!this.#canonical()) return { outcome: "refused", refusal: "not-canonical-host", message: "This machine is not the canonical corpus host" };
    if (!(CORPUS_READ_TOOL_NAMES as readonly string[]).includes(tool)) throw new Error("Forbidden corpus read tool");
    const generation = this.#generation;
    if (!this.#running || generation?.ready !== true) return restarting();
    const typed = wantsTypedCorpusRead(tool, arguments_);
    const called = generation.session.call(tool, arguments_, signal).then(({ isError, text, structuredContent }): CorpusReaderReply => {
      if (this.#generation !== generation) return restarting();
      const answer = { outcome: "answered", isError, text } as const;
      if (!typed || isError) return answer;
      const structured = typedCorpusDocumentSchema.safeParse(structuredContent);
      return structured.success ? { ...answer, structuredContent: structured.data }
        : { outcome: "refused", refusal: "typed-read-unavailable", message: "The corpus reader returned no valid structured document" };
    },
    (error: unknown) => {
      signal?.throwIfAborted();
      this.#options.onDiagnostic?.("corpus reader call failed", error);
      this.#retire(generation);
      return restarting();
    });
    let settleLost!: () => void;
    const lost = new Promise<CorpusReaderReply>((resolveLost) => { settleLost = () => resolveLost(restarting()); });
    generation.pending.add(settleLost);
    try { return await Promise.race([called, lost]); }
    finally { generation.pending.delete(settleLost); }
  }

  public stop(): Promise<void> {
    if (this.#stop !== undefined) return this.#stop;
    this.#running = false;
    if (this.#restart !== undefined) this.#timer.clearTimeout(this.#restart);
    this.#restart = undefined;
    const generation = this.#generation;
    this.#generation = undefined;
    if (generation !== undefined) { this.#lose(generation); void this.#close(generation.session); }
    return this.#stop = Promise.all([...this.#closing]).then(() => { if (this.#reapingFailure !== undefined) throw this.#reapingFailure; });
  }

  #canonical(): boolean { return this.#options.canonicalNodeId === this.#options.nodeId; }

  #launch(): void {
    let session: CorpusReaderSession;
    try { session = this.#create(); }
    catch (error) { this.#options.onDiagnostic?.("corpus reader launch failed", error); this.#schedule(Promise.resolve()); return; }
    const generation: Generation = { session, ready: false, pending: new Set() };
    this.#generation = generation;
    generation.session.onExit = () => this.#retire(generation);
    let initialized: Promise<void>;
    try { initialized = generation.session.initialize(); }
    catch (error) { initialized = Promise.reject(error instanceof Error ? error : new Error("Corpus reader initialize failed", { cause: error })); }
    void initialized.then(() => {
      if (this.#running && this.#generation === generation) generation.ready = true;
    }, (error: unknown) => { this.#options.onDiagnostic?.("corpus reader initialize failed", error); this.#retire(generation); });
  }

  #close(session: CorpusReaderSession): Promise<void> {
    const closing = Promise.resolve().then(() => session.close());
    this.#closing.add(closing);
    void closing.finally(() => this.#closing.delete(closing)).catch((error: unknown) => {
      this.#reapingFailure = error instanceof Error ? error : new Error("Corpus reader shutdown failed", { cause: error });
      this.#options.onDiagnostic?.("corpus reader shutdown failed", error);
    });
    return closing;
  }

  #retire(generation: Generation): void {
    if (this.#generation !== generation) return;
    this.#generation = undefined;
    this.#lose(generation);
    this.#schedule(this.#close(generation.session));
  }

  #lose(generation: Generation): void {
    for (const settle of generation.pending) settle();
    generation.pending.clear();
  }

  #recentExits(now: number): number[] {
    return this.#exits.filter((at) => now - at < CORPUS_READER_EXIT_WINDOW_MS);
  }

  #schedule(closed: Promise<void>): void {
    const exitedAt = this.#now();
    this.#exits = this.#recentExits(exitedAt);
    this.#exits.push(exitedAt);
    const delay = Math.min(CORPUS_READER_BACKOFF_INITIAL_MS * 2 ** (this.#exits.length - 1), CORPUS_READER_BACKOFF_MAX_MS);
    void closed.then(() => {
      if (!this.#running) return;
      this.#restart = this.#timer.setTimeout(() => { this.#restart = undefined; if (this.#running) this.#launch(); }, delay);
    }, (error: unknown) => this.#options.onDiagnostic?.("corpus reader could not be reaped", error));
  }
}
