import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { budgetTransfer, type BudgetTransfer, type SessionBudget } from "../../src/windows-atomic-budget.ts";
import { decodeBoundPayload, encodeBudgetPayload, encodeFrame, FrameDecoder, type Frame, type FrameKind } from "../../src/windows-atomic-frame.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./hang-ceiling.mts";
import { ATOMIC_GUARDIAN_SOURCE } from "../../src/windows-atomic-guardian.ts";
import { ATOMIC_JOB_SOURCE } from "../../src/windows-atomic-job.ts";
import { ATOMIC_LAUNCHER_SOURCE } from "../../src/windows-atomic-launcher.ts";
import { ownerProof, type OwnerRole, type OwnerTranscript } from "../../src/windows-atomic-proof.ts";
import { launchPayload } from "../../src/windows-atomic-request.ts";
import { ATOMIC_SESSION_SOURCE } from "../../src/windows-atomic-session.ts";
import { decodeStaged, verifyStaged, type StagedDirectory } from "../../src/windows-atomic-staged.ts";
import { terminalAck } from "../../src/windows-atomic-terminal.ts";

export const PROTOCOL = "cairn-atomic-1";
const FRAMEWORK_COMPILER = join(process.env.windir ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");

export type BuiltGuardian = Readonly<{ executable: string; dispose(): Promise<void> }>;

const replaceSource = (source: string, edits: readonly (readonly [from: string, to: string])[]): string => {
  let result = source;
  for (const [from, to] of edits) {
    if (result.split(from).length !== 2) throw new Error(`scratch replacement did not match once: ${from}`);
    result = result.replace(from, () => to);
  }
  return result;
};

async function compileGuardian(sessionSource: string, replacements: readonly (readonly [from: string, to: string])[], nativeReplacements: readonly (readonly [from: string, to: string])[]): Promise<BuiltGuardian> {
  const session = replaceSource(sessionSource, replacements);
  const directory = await mkdtemp(join(tmpdir(), "cairn-atomic-session-"));
  const sources = new Map([
    ["native.cs", replaceSource(ATOMIC_JOB_SOURCE, nativeReplacements)],
    ["guardian.cs", `using System;\nusing System.ComponentModel;\nusing System.Runtime.InteropServices;\nusing System.Text;\n${ATOMIC_GUARDIAN_SOURCE}`],
    ["session.cs", session], ["launcher.cs", ATOMIC_LAUNCHER_SOURCE],
  ]);
  for (const [name, source] of sources) await writeFile(join(directory, name), source);
  const executable = join(directory, "guardian.exe");
  const compiled = spawnSync(FRAMEWORK_COMPILER, ["/nologo", "/target:exe", "/platform:x64", "/main:CairnAtomicLauncher", `/out:${executable}`, "/reference:System.dll", "/reference:System.Core.dll", ...sources.keys()], {
    cwd: directory, encoding: "utf8", windowsHide: true,
  });
  if (compiled.status !== 0) throw new Error(`guardian did not compile: ${compiled.stdout}`);
  return { executable, dispose: () => rm(directory, { recursive: true, force: true }) };
}

/**
 * Compiles the guardian from source with the in-box compiler. Each replacement must match once, so a
 * scratch build that was meant to differ from production cannot silently match the production build.
 */
export async function buildGuardian(replacements: readonly (readonly [from: string, to: string])[] = [], nativeReplacements: readonly (readonly [from: string, to: string])[] = []): Promise<BuiltGuardian> {
  return compileGuardian(ATOMIC_SESSION_SOURCE, replacements, nativeReplacements);
}

export async function buildB2Guardian(replacements: readonly (readonly [from: string, to: string])[] = [], nativeReplacements: readonly (readonly [from: string, to: string])[] = []): Promise<BuiltGuardian> {
  const sessionSource = replaceSource(ATOMIC_SESSION_SOURCE, [
    ['static readonly string WorkerProgram = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");', 'static readonly string WorkerProgram = Path.Combine(Environment.SystemDirectory, "cmd.exe");'],
    ['const string WorkerArguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File";', 'const string WorkerArguments = "/d /c exit 0";'],
    [String.raw`WorkerArguments + " \"" + worker.SourcePath + "\""`, "WorkerArguments"],
  ]);
  return compileGuardian(sessionSource, replacements, nativeReplacements);
}

export type Guardian = Readonly<{
  run: string;
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  outputEof: Promise<void>;
  /** The exit code, or null when a signal terminated it. */
  exit: Promise<number | null>;
}>;

export function startGuardian(executable: string, options: Readonly<{ run?: string; ownerPid?: number }> = {}): Guardian {
  const run = options.run ?? randomUUID();
  const child = spawn(executable, ["guardian", "--protocol", PROTOCOL, "--owner-pid", String(options.ownerPid ?? process.pid), "--run", run], {
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  child.stdout.on("data", () => undefined);
  child.stderr.on("data", () => undefined);
  const outputEof = Promise.all([
    new Promise<void>((resolve) => child.stdout.once("end", resolve)),
    new Promise<void>((resolve) => child.stderr.once("end", resolve)),
  ]).then(() => undefined);
  return { run, child, outputEof, exit: new Promise((resolve) => child.once("exit", (code) => resolve(code))) };
}

export const pipePath = (run: string): string => `\\\\.\\pipe\\cairn-atomic-${run}-owner`;

/** Whichever comes first: the wait's own answer, the test ending, or the hang ceiling. */
export function within<Value>(signal: AbortSignal, wait: Promise<Value>): Promise<Value> {
  const ceiling = AbortSignal.any([signal, AbortSignal.timeout(HOST_SERVICE_TEST_HANG_CEILING_MS)]);
  return new Promise<Value>((resolve, reject) => {
    const abort = (): void => reject(new Error("hang ceiling or test end reached"));
    if (ceiling.aborted) return abort();
    ceiling.addEventListener("abort", abort, { once: true });
    wait.then(resolve, reject).finally(() => ceiling.removeEventListener("abort", abort));
  });
}

/** One connection to the owner pipe, with a sequence per direction. */
export class Link {
  private readonly decoder: FrameDecoder;
  private readonly queue: Frame[] = [];
  private waiting: Readonly<{ resolve: (frame: Frame) => void; reject: (error: Error) => void }> | undefined;
  private ended: Error | undefined;
  private sequence = 1n;
  private observedReady: Readonly<{ pid: number; birth: bigint; effectiveCutoff: number }> | undefined;
  public readonly socket: Socket;
  public readonly run: string;

  public constructor(socket: Socket, run: string) {
    this.socket = socket;
    this.run = run;
    this.decoder = new FrameDecoder(run);
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const frame of this.decoder.push(chunk)) this.deliver(frame);
      } catch (error) {
        this.end(error instanceof Error ? error : new Error("bad frame"));
      }
    });
    socket.on("error", () => undefined);
    socket.on("close", () => this.end(new Error("owner pipe closed")));
  }

  private deliver(frame: Frame): void {
    if (this.waiting === undefined) return void this.queue.push(frame);
    const { resolve } = this.waiting;
    this.waiting = undefined;
    resolve(frame);
  }

  private end(error: Error): void {
    this.ended ??= error;
    const waiting = this.waiting;
    this.waiting = undefined;
    waiting?.reject(this.ended);
  }

  /** The next frame the guardian sends, or a rejection once the pipe closes with nothing left. */
  public async receiveFrame(signal: AbortSignal): Promise<Frame> {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.ended !== undefined) return Promise.reject(this.ended);
    return within(signal, new Promise<Frame>((resolve, reject) => {
      this.waiting = { resolve, reject };
    }));
  }

  public async receive(signal: AbortSignal): Promise<Frame> {
    for (;;) {
      const frame = await this.receiveFrame(signal);
      if (frame.kind !== "ready") return frame;
      if (this.observedReady !== undefined) throw new Error("duplicate ready frame");
      const payload = frame.payload;
      const pid = payload.byteLength === 20 ? payload.readUInt32LE(0) : 0;
      const birth = payload.byteLength === 20 ? payload.readBigUInt64LE(4) : 0n;
      const cutoff = payload.byteLength === 20 ? payload.readBigUInt64LE(12) : 0n;
      const effectiveCutoff = Number(cutoff);
      if (payload.byteLength !== 20 || pid === 0 || birth === 0n || cutoff === 0n || !Number.isSafeInteger(effectiveCutoff) || effectiveCutoff <= 0) {
        throw new Error("invalid ready frame");
      }
      this.observedReady = { pid, birth, effectiveCutoff };
    }
  }

  public get ready(): Readonly<{ pid: number; birth: bigint; effectiveCutoff: number }> | undefined {
    return this.observedReady;
  }

  public send(kind: FrameKind, payload: Buffer, sequence = this.sequence): void {
    if (sequence === this.sequence) this.sequence += 1n;
    this.socket.write(encodeFrame({ kind, runId: this.run, sequence, payload }));
  }

  public get nextSequence(): bigint {
    return this.sequence;
  }
}

/** Tries the pipe until the guardian creates it; the test ending or the hang ceiling stops retries. */
export async function openLink(run: string, signal: AbortSignal): Promise<Link> {
  const ceiling = AbortSignal.any([signal, AbortSignal.timeout(HOST_SERVICE_TEST_HANG_CEILING_MS)]);
  for (;;) {
    ceiling.throwIfAborted();
    const socket = await new Promise<Socket | undefined>((resolve) => {
      const attempt = connect(pipePath(run));
      attempt.once("connect", () => resolve(attempt));
      attempt.once("error", () => resolve(undefined));
    });
    if (socket !== undefined) return new Link(socket, run);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export type Hello = Readonly<{ guardianPid: number; guardianBirth: bigint; ownerPid: number; ownerBirth: bigint; nativeOrigin: number; serverChallenge: Buffer }>;

export function parseHello(frame: Frame): Hello {
  const payload = frame.payload;
  if (frame.kind !== "server-hello" || payload.byteLength !== 64) throw new Error("not a server hello");
  return {
    guardianPid: payload.readUInt32LE(0), guardianBirth: payload.readBigUInt64LE(4), ownerPid: payload.readUInt32LE(12), ownerBirth: payload.readBigUInt64LE(16),
    nativeOrigin: Number(payload.readBigUInt64LE(24)), serverChallenge: Buffer.from(payload.subarray(32)),
  };
}

const transcriptOf = (run: string, hello: Hello, clientChallenge: Buffer): OwnerTranscript => ({
  protocol: PROTOCOL, runId: run, owner: { pid: hello.ownerPid, birth: hello.ownerBirth }, guardian: { pid: hello.guardianPid, birth: hello.guardianBirth },
  nativeOrigin: hello.nativeOrigin, serverChallenge: hello.serverChallenge, clientChallenge,
});

/** Feeds the bootstrap secret and closes the guardian's stdin, as the real owner does. */
export function feedSecret(guardian: Guardian, secret: Buffer): void {
  guardian.child.stdin.on("error", () => undefined);
  guardian.child.stdin.end(secret);
}

export type Authenticated = Readonly<{ link: Link; hello: Hello; transcript: OwnerTranscript; serverProof: Frame }>;
const outputEofByLink = new WeakMap<Link, Promise<void>>();

/** The honest owner side of the proof; `role` and `secret` let a control deviate from it. */
export async function authenticate(guardian: Guardian, secret: Buffer, signal: AbortSignal, deviation: Readonly<{ role?: OwnerRole; proofSecret?: Buffer }> = {}): Promise<Authenticated> {
  const link = await openLink(guardian.run, signal);
  outputEofByLink.set(link, guardian.outputEof);
  const hello = parseHello(await link.receive(signal));
  const clientChallenge = randomBytes(32);
  const transcript = transcriptOf(guardian.run, hello, clientChallenge);
  link.send("client-proof", Buffer.concat([clientChallenge, ownerProof(deviation.role ?? "client", deviation.proofSecret ?? secret, transcript)]));
  const serverProof = await link.receive(signal);
  return { link, hello, transcript, serverProof };
}

/** The guardian's staged frame, checked and acknowledged the way the owner must before any worker starts. */
export async function acceptStaged(link: Link, signal: AbortSignal): Promise<StagedDirectory> {
  const frame = await link.receive(signal);
  if (frame.kind !== "staged") throw new Error("not a staged frame");
  const staged = decodeStaged(frame.payload);
  await verifyStaged(staged);
  const ack = Buffer.alloc(8);
  ack.writeBigUInt64LE(frame.sequence);
  link.send("staged-ack", ack);
  return staged;
}

/** Sends the current budget and returns what was sent with the guardian's bound frame, then the accepted staging unless the test takes it over. */
export async function sendBudget(link: Link, budget: SessionBudget, origin: number, signal: AbortSignal, options: Readonly<{ accept?: boolean }> = {}): Promise<Readonly<{ transfer: BudgetTransfer; bound: ReturnType<typeof decodeBoundPayload>; staged: StagedDirectory | undefined }>> {
  const transfer = budgetTransfer(origin, Math.floor(performance.now()), budget);
  link.send("budget", encodeBudgetPayload(transfer));
  const bound = await link.receive(signal);
  if (bound.kind !== "budget-bound") throw new Error("not a budget bound");
  const staged = options.accept === false ? undefined : await acceptStaged(link, signal);
  if (staged !== undefined) sendLaunch(link);
  return { transfer, bound: decodeBoundPayload(bound.payload), staged };
}

export function sendLaunch(link: Link, source = "exit 0", requestBudget?: number): void {
  link.send("launch", launchPayload(source, requestBudget));
}

/** A child that owns one named event until its stdin ends, so a test can make the guardian's own creation collide. */
export async function holdEvent(name: string, signal: AbortSignal): Promise<ChildProcessByStdio<Writable, Readable, null>> {
  const script = `$held=New-Object Threading.EventWaitHandle($false,[Threading.EventResetMode]::ManualReset,'${name}');[Console]::Out.WriteLine('ready');[void][Console]::In.ReadLine()`;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  await within(signal, new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("exit", () => reject(new Error("event holder ended before it was ready")));
  }));
  return child;
}

/** The owner's acknowledgement follows EOF on both guardian output streams. */
export async function acknowledge(link: Link, terminal: Frame): Promise<void> {
  const outputEof = outputEofByLink.get(link);
  if (outputEof === undefined) throw new Error("guardian output streams are not registered");
  await within(AbortSignal.timeout(HOST_SERVICE_TEST_HANG_CEILING_MS), outputEof);
  link.send("terminal-ack", terminalAck(terminal, link.nextSequence).payload);
}
