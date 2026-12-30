import { herdrSessionSourceFor, isResumeSessionId } from "@cairn/contract";
import type { RawAgentSnapshot } from "@cairn/contract/fleet";
import { Deadline, type DaemonRequestOptions, type MonotonicClock } from "@cairn/herdr-client";
import type { ProcessIdentity } from "../agent-identities.ts";
import type { ProcessReadBounds } from "../agent-process-reader.ts";
import { readGeminiChildEnvironment } from "../gemini-launch-env.ts";
import { isMarkedGeminiAgent, type StarterRecordPrivacy } from "../gemini-agent-proof.ts";
import { geminiLaunchOwner, isRunning } from "../gemini-windows-launcher.ts";
import { foregroundShellVerdict } from "../environment-probe.ts";
import { agentProcessId, harnessArgv, programName } from "../launch-readback.ts";
import { windowsShellState } from "../process-capture.ts";
import type { ProcessTableRead } from "../process-table.ts";
import { markedProcess } from "../managed-pane-launch.ts";
import type { GeminiGatewayLane, StartAttempts } from "./start-attempts.ts";

const UNROUTED = "unrouted-agy";
const UNREAD = "agy-could-not-check";
const GRACE_MS = 2_000;
/** The agent list's own limit on Windows: no write waits on it, and a full proof was measured at up to 7 s on a loaded machine. */
export const WINDOWS_GEMINI_LIST_PROOF_MS = 15_000;
type Refusal = typeof UNROUTED | typeof UNREAD;
/** A proven Windows verdict keeps what it rested on, and the starter that holds agy's process. */
type Verdict = { status: "clear" | "verified" | Refusal; process?: ProcessIdentity; laneId?: string; terminalId?: string; proof?: string;
  starter?: number; conversation?: string };
type Options = {
  attempts: StartAttempts;
  read: (method: string, params: { pane_id: string }, expected: string, options: DaemonRequestOptions) =>
    Promise<Readonly<Record<string, unknown>>>;
  coverage: () => { served: boolean | undefined; baseUrl: string | undefined };
  daemonIdentity: () => string | undefined;
  /** Windows only: reads which Herdr is running, and checks the starter's record. */
  windows?: Readonly<{ privacy: StarterRecordPrivacy; prepare: (paneId: string, generation: number, deadline: Deadline) => Promise<void> }>;
  listedAgent: (paneId: string) => Pick<RawAgentSnapshot, "agent" | "agent_session"> | undefined;
  generation: () => number | undefined;
  readBirth: (pid: number, bounds: ProcessReadBounds) => Promise<ProcessIdentity | undefined>;
  processStartResolutionMs: number;
  clock: MonotonicClock;
  wallClock?: () => number;
  timer: (callback: () => void, milliseconds: number) => void;
  diagnose: (message: string, error?: unknown) => void;
  signal?: (pid: number, signal: 0 | "SIGTERM" | "SIGKILL") => void;
  readEnvironment?: typeof readGeminiChildEnvironment;
  readTable?: () => Promise<ProcessTableRead>;
};

export class UnroutedGemini {
  private readonly observing = new Map<string, number>();
  private readonly stopping = new Set<string>();
  private readonly lastStatus = new Map<string, Verdict>();

  private readonly options: Options;

  public constructor(options: Options) { this.options = options; }

  public observe(agents: readonly RawAgentSnapshot[], generation: number): readonly RawAgentSnapshot[] {
    const listed = new Set(agents.filter(agent => agent.agent === "agy").map(agent => agent.pane_id));
    const served = listed.size === 0 ? false : this.options.coverage().served;
    for (const paneId of this.lastStatus.keys()) {
      if (!listed.has(paneId)) this.lastStatus.delete(paneId);
    }
    if (served === false) return agents;
    return agents.map(agent => {
      const paneId = agent.pane_id;
      if (agent.agent !== "agy") return agent;
      const target = { paneId, workspaceId: agent.workspace_id, terminalId: agent.terminal_id };
      const lane = this.lane(target, geminiSessionOf(agent.agent_session));
      if (this.observing.get(paneId) !== generation) {
        this.observing.set(paneId, generation);
        void this.refusal(paneId, generation, Deadline.after(this.options.windows === undefined ? GRACE_MS : WINDOWS_GEMINI_LIST_PROOF_MS, this.options.clock), undefined, undefined, agent.terminal_id, true).finally(() => {
          if (this.observing.get(paneId) === generation) this.observing.delete(paneId);
        });
      }
      const last = this.lastStatus.get(paneId);
      const session = geminiSessionOf(agent.agent_session);
      const verified = last?.status === "verified" && last.terminalId === agent.terminal_id
        // /clear and /resume move the conversation; elsewhere the session sync records that before it matters.
        && (this.options.windows === undefined || session === undefined || last.conversation === undefined || last.conversation === session);
      const refused = (last?.status === UNROUTED || last?.status === UNREAD) && last.terminalId === agent.terminal_id;
      return lane === null || (lane !== undefined && (!verified || served !== true)) || refused
        ? { ...agent, interactive_ready: false } : agent;
    });
  }

  public generationChanged(): void {
    this.lastStatus.clear();
  }

  public tracks(paneId: string, ...sample: [] | [unknown]): boolean {
    const listed = this.options.listedAgent(paneId);
    if (isOtherAgent(listed?.agent)) return false;
    if (sample.length !== 0 && listed?.agent !== "agy" && geminiSessionOf(listed?.agent_session) === undefined && !isAgy(sample[0])) return false;
    return this.options.coverage().served !== false;
  }

  public async refusal(paneId: string, generation: number, deadline: Deadline, signal?: AbortSignal, foreground?: unknown,
    observedTerminal?: string, reuse = false): Promise<Refusal | undefined> {
    if (this.options.coverage().served === false) return undefined;
    const verdict = await this.inspect(paneId, generation, deadline, signal, foreground, observedTerminal, reuse);
    if (signal?.aborted || this.options.generation() !== generation) return verdict.status === "clear" ? undefined : UNREAD;
    const { status, process: identity } = verdict;
    const previous = this.lastStatus.get(paneId);
    if (status === "clear") this.lastStatus.delete(paneId);
    else this.lastStatus.set(paneId, verdict);
    const report = (reading: string) => this.options.diagnose(`Gemini gateway pane ${paneId}: ${reading}`);
    if (status === UNROUTED && identity !== undefined && !this.stopping.has(paneId)) {
      this.stopping.add(paneId);
      void this.stop(paneId, generation, identity, verdict.laneId).then(
        () => report("unrouted-agy, stopped"),
        () => report("unrouted-agy, exit unconfirmed"),
      ).finally(() => this.stopping.delete(paneId));
    } else if (status !== "clear" && status !== previous?.status && !this.stopping.has(paneId)) {
      report(status === "verified" ? "checked, 0 unrouted" : status);
    }
    return status === UNREAD || status === UNROUTED ? status : undefined;
  }

  private lane(target: Pick<GeminiGatewayLane, "paneId" | "workspaceId" | "terminalId">, session: string | undefined): GeminiGatewayLane | null | undefined {
    try {
      const identity = this.options.daemonIdentity();
      if (identity !== undefined) return this.options.attempts.geminiGatewayLane(target, identity, session, this.options.windows !== undefined);
      // A Windows pipe has no socket identity; only a pane or conversation the gateway used is unreadable.
      const { attempts } = this.options;
      return attempts.hasGeminiGatewayLane(target.paneId)
        || (session !== undefined && attempts.geminiGatewayConversation(session)) ? null : undefined;
    } catch { return null; }
  }

  private async inspect(paneId: string, generation: number, deadline: Deadline, signal?: AbortSignal, foreground?: unknown,
    observedTerminal?: string, reuse = false): Promise<Verdict> {
    const params = { pane_id: paneId };
    const request = { expectedGeneration: generation, deadline };
    let terminalId: string | undefined;
    try {
      // Awaiting nothing would still put the pane reads a tick late elsewhere.
      if (this.options.windows !== undefined) await this.options.windows.prepare(paneId, generation, deadline);
      const { pane: rawPane } = await this.options.read("pane.get", params, "pane_info", request);
      const pane = asRecord(rawPane);
      if (pane?.pane_id !== paneId || typeof pane.terminal_id !== "string" || typeof pane.workspace_id !== "string") throw new Error("Unreadable pane");
      if (isOtherAgent(pane.agent)) return { status: "clear" };
      terminalId = pane.terminal_id;
      const reported = geminiSessionOf(pane.agent_session);
      const target = { paneId, terminalId, workspaceId: pane.workspace_id };
      const lane = this.lane(target, reported);
      const hasAgy = pane.agent === "agy" || isAgy(foreground);
      // A released shell can still report the old gateway conversation, which holds nothing back.
      if (!hasAgy && this.options.attempts.releasedGeminiTerminal(target)) return { status: "clear" };
      if (lane === undefined && !hasAgy) return { status: "clear" };
      if (lane === null && !hasAgy && reported === undefined) return { status: "clear" };
      // A restored plain shell still finds its old lane, and has no agy to refuse.
      if (!hasAgy && await this.shellHasNoAgy(paneId, request, foreground)) return { status: "clear" };
      if (lane === null || deadline.expired()) return { status: UNREAD, terminalId };
      return await this.inspectForeground(target, lane, reported, request, signal, foreground, reuse);
    } catch {
      terminalId ??= observedTerminal;
      if (terminalId !== undefined) return { status: UNREAD, terminalId };
      try { return { status: this.options.attempts.hasGeminiGatewayLane(paneId) ? UNREAD : "clear" }; }
      catch { return { status: UNREAD }; }
    }
  }

  private async shellHasNoAgy(paneId: string, request: DaemonRequestOptions, foreground: unknown): Promise<boolean> {
    const { read, readTable } = this.options;
    if (readTable === undefined) return false;
    const info = foreground ?? (await read("pane.process_info", { pane_id: paneId }, "pane_process_info", request)).process_info;
    if (this.options.windows === undefined) return noAgyUnderShell(info, await readTable());
    // The shell's own children are enough: agy ends with its starter, so it never outlives it.
    const shellPid = asRecord(info)?.shell_pid;
    return typeof shellPid === "number" && windowsShellState(await readTable(), shellPid).kind === "idle";
  }

  private async inspectForeground(target: Pick<GeminiGatewayLane, "paneId" | "workspaceId" | "terminalId">, recorded: GeminiGatewayLane | undefined,
    reported: string | undefined, request: { expectedGeneration: number; deadline: Deadline }, signal?: AbortSignal, foreground?: unknown,
    reuse = false): Promise<Verdict> {
    const { read, attempts } = this.options;
    const { terminalId } = target;
    const { deadline } = request;
    const info = foreground ?? (await read("pane.process_info", { pane_id: target.paneId }, "pane_process_info", request)).process_info;
    const argv = foregroundArgv(info);
    if (argv === undefined || deadline.expired()) return { status: UNREAD, terminalId };
    const pid = agentProcessId(info);
    if (pid === undefined || !isAgy(info)) {
      return { status: recorded === undefined ? "clear" : recorded.unsavedDaemon === undefined ? UNROUTED : UNREAD, terminalId };
    }
    const conversation = conversationOf(argv, reported);
    const lane = recorded ?? this.lane(target, conversation);
    if (lane === null) return { status: UNREAD, terminalId };
    if (lane === undefined) return { status: "clear" };
    const seen = conversation ?? reported;
    let status: Verdict["status"] = UNREAD;
    try {
      const verdict = await this.judgeAgy(target, lane, conversation, reported, pid, info, request, signal, reuse);
      status = verdict.status;
      return verdict;
    } finally {
      // Whatever begins here while the lane is not verified has no route that can be trusted yet.
      // On Windows "unread" is often a check that failed, which must mark nothing.
      if (status !== "verified" && !(status === UNREAD && this.options.windows !== undefined) && lane.terminalId === terminalId && seen !== undefined) {
        // A mark that cannot be written must not replace the verdict, which may stop an unrouted agy.
        try { attempts.recordUnclearGeminiConversation(seen, status === UNROUTED); }
        catch (error: unknown) {
          const { diagnose: onDiagnostic } = this.options;
          onDiagnostic("Gemini gateway conversation mark was not recorded.", error);
        }
      }
    }
  }

  private async judgeAgy(target: Pick<GeminiGatewayLane, "paneId" | "workspaceId" | "terminalId">, lane: GeminiGatewayLane,
    conversation: string | undefined, reported: string | undefined, pid: number, info: unknown, request: { expectedGeneration: number; deadline: Deadline },
    signal?: AbortSignal, reuse = false): Promise<Verdict> {
    const { readBirth, attempts } = this.options;
    const { terminalId } = target;
    const { expectedGeneration, deadline } = request;
    if (this.options.coverage().served !== true) return { status: UNREAD, terminalId };
    const proof = this.proofKey(target, lane, pid, info, expectedGeneration);
    // Windows proves through PowerShell, too slow to repeat on every agent list; writes and the stop never reuse.
    const seen = conversation ?? reported;
    const kept = reuse ? this.rested(lane, terminalId, this.proven(target.paneId, proof), seen) : undefined;
    if (kept !== undefined) return kept;
    const birth = await readBirth(pid, { timeoutMs: deadline.remainingMs(), signal });
    if (this.options.generation() !== expectedGeneration) return { status: UNREAD, terminalId };
    if (birth === undefined || deadline.expired()) return this.slow(target, proof, deadline);
    const marked = lane.terminalId === terminalId ? await this.verifyMark(lane, info, birth, expectedGeneration, request, signal) : "unmarked";
    if (marked === "unread") return this.slow(target, proof, deadline);
    // Nothing says this launch is of another Herdr, so only the record's proof of this agy decides, and it saves the answer.
    if (lane.unsavedDaemon !== undefined) {
      if (marked !== "verified") return { status: UNREAD, terminalId };
      attempts.saveGeminiLaunchDaemon(lane.id, lane.unsavedDaemon);
    }
    if (marked === "stale") return { status: UNROUTED, terminalId };
    if (marked === "verified") {
      const verdict = verifiedConversation(attempts, lane, terminalId, conversation ?? reported);
      const starter = proof === undefined || verdict.status !== "verified" ? undefined : await this.starterOf(lane);
      return { ...verdict, ...(starter !== undefined && { proof: proof!, starter }), ...(seen !== undefined && { conversation: seen }) };
    }
    return conversation !== undefined && attempts.geminiLaneHolds(lane.id, conversation)
      ? { status: UNROUTED, process: birth, laneId: lane.id, terminalId } : { status: UNROUTED, terminalId };
  }

  /**
   * The kept verdict for this conversation. A new agy has none until its first prompt: its first one is no change,
   * and another one needs a new proof.
   */
  private rested(lane: GeminiGatewayLane, terminalId: string, kept: Verdict | undefined, seen: string | undefined): Verdict | undefined {
    if (kept === undefined || kept.conversation !== undefined && kept.conversation !== seen) return undefined;
    const verdict = verifiedConversation(this.options.attempts, lane, terminalId, seen);
    return verdict.status !== "verified" ? verdict
      : { ...verdict, proof: kept.proof!, starter: kept.starter!, ...(seen !== undefined && { conversation: seen }) };
  }

  private async starterOf(lane: GeminiGatewayLane): Promise<number | undefined> {
    try { return await geminiLaunchOwner(lane.marker.script); }
    catch (error: unknown) {
      const { diagnose: onDiagnostic } = this.options;
      onDiagnostic("The Gemini starter could not be named.", error);
      return undefined;
    }
  }

  /**
   * The kept verdict, while it rests on the same things. Its starter holds agy's process handle, so Windows gives
   * agy's ID to no other process while that starter runs: the start time need not be read again.
   */
  private proven(paneId: string, proof: string | undefined): Verdict | undefined {
    const last = this.lastStatus.get(paneId);
    return proof !== undefined && last?.status === "verified" && last.proof === proof && last.starter !== undefined
      && isRunning(last.starter) ? last : undefined;
  }

  /** All a Windows proof rests on that costs no process read. */
  private proofKey(target: Pick<GeminiGatewayLane, "paneId" | "terminalId">, lane: GeminiGatewayLane, 
    pid: number, info: unknown, generation: number): string | undefined {
    const { baseUrl } = this.options.coverage();
    if (this.options.windows === undefined || !lane.currentDaemon || lane.terminalId !== target.terminalId
      || lane.marker.childEnv === undefined || baseUrl !== lane.marker.childEnv.set.GOOGLE_GEMINI_BASE_URL
      || markedProcess(info, lane.marker) !== pid) return undefined;
    return JSON.stringify([target.terminalId, pid, generation, lane.id, foregroundArgv(info), baseUrl]);
  }

  /** A read that ran out of time says nothing new about a process already proven; any other failure does. */
  private slow(target: Pick<GeminiGatewayLane, "paneId" | "terminalId">, proof: string | undefined, deadline: Deadline): Verdict {
    const { terminalId } = target;
    const kept = deadline.expired() && this.options.coverage().served === true ? this.proven(target.paneId, proof) : undefined;
    return kept ?? { status: UNREAD, terminalId };
  }

  private async verifyMark(lane: GeminiGatewayLane, info: unknown, birth: ProcessIdentity, generation: number,
    request: DaemonRequestOptions & { deadline: Deadline }, signal?: AbortSignal): Promise<"verified" | "unmarked" | "stale" | "unread"> {
    const { pid } = birth;
    const { windows } = this.options;
    const expected = lane.marker.childEnv;
    if (expected === undefined || markedProcess(info, lane.marker) !== pid) return "unmarked";
    const matches = await isMarkedGeminiAgent({ ...lane.marker, childEnv: expected }, birth, {
      platform: windows === undefined ? "linux" : "win32", readEnvironment: this.options.readEnvironment ?? readGeminiChildEnvironment,
      windowsPrivacy: windows?.privacy, onDiagnostic: this.options.diagnose,
      bounds: { timeoutMs: request.deadline.remainingMs(), signal },
    });
    if (matches === undefined || request.deadline.expired() || this.options.generation() !== generation) return "unread";
    if (!matches) return "unmarked";
    const reread = await this.options.read("pane.process_info", { pane_id: lane.paneId }, "pane_process_info", request);
    if (request.deadline.expired() || this.options.generation() !== generation) return "unread";
    const { served, baseUrl } = this.options.coverage();
    if (served !== true || baseUrl === undefined) return "unread";
    return (lane.currentDaemon || lane.unsavedDaemon !== undefined) && baseUrl === expected.set.GOOGLE_GEMINI_BASE_URL && markedProcess(reread.process_info, lane.marker) === pid
      ? "verified" : "stale";
  }

  private async stop(paneId: string, generation: number, identity: ProcessIdentity, laneId: string | undefined): Promise<void> {
    const send = (signal: 0 | "SIGTERM" | "SIGKILL") => {
      try {
        (this.options.signal ?? process.kill)(identity.pid, signal);
        return true;
      } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
    };
    const oldEnoughAt = identity.startedAtMs + 2 * this.options.processStartResolutionMs;
    const wallClock = this.options.wallClock ?? Date.now;
    const marginLimit = 3 * this.options.processStartResolutionMs;
    const wait = Deadline.after(marginLimit, this.options.clock);
    for (let margin = oldEnoughAt - wallClock(); margin > 0; margin = oldEnoughAt - wallClock()) {
      if (margin > marginLimit || wait.expired() || this.options.generation() !== generation
        || this.options.coverage().served !== true) throw new Error("agy ownership changed");
      await new Promise<void>(resolve => { this.options.timer(resolve, wait.capWait(Math.min(50, margin))); });
    }
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      if (this.options.generation() !== generation || this.options.coverage().served !== true) throw new Error("agy ownership changed");
      if (signal === "SIGKILL" && !send(0)) return;
      const deadline = Deadline.after(GRACE_MS, this.options.clock);
      const current = await this.inspect(paneId, generation, deadline);
      if (current.status !== UNROUTED || current.laneId !== laneId || current.process?.pid !== identity.pid
        || current.process.startedAtMs !== identity.startedAtMs || this.options.generation() !== generation
        || this.options.coverage().served !== true || deadline.expired()
        || wallClock() < oldEnoughAt) throw new Error("agy ownership changed");
      if (!send(signal)) return;
      const grace = Deadline.after(GRACE_MS, this.options.clock);
      while (!grace.expired() && this.options.generation() === generation) {
        if (!send(0)) return;
        await new Promise<void>(resolve => { this.options.timer(resolve, grace.capWait(50)); });
      }
    }
    if (send(0)) throw new Error("agy did not exit");
  }
}

function foregroundArgv(info: unknown): readonly string[] | undefined {
  const pid = asRecord(info)?.shell_pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const argv = harnessArgv(info);
  return argv?.[0] ? argv : undefined;
}

/** A suspended agy leaves the shell in front, so the shell's children are read as well. */
export function noAgyUnderShell(info: unknown, table: ProcessTableRead): boolean {
  const shellPid = asRecord(info)?.shell_pid;
  if (foregroundShellVerdict(info) !== "qualified" || table.kind !== "ok") return false;
  return table.rows.some(row => row.pid === shellPid)
    && !table.rows.some(row => row.parentPid === shellPid && (row.kind !== "valid" || programName(row.basename) === "agy"));
}

export function geminiSessionOf(value: unknown): string | undefined {
  const session = asRecord(value);
  return session?.agent === "agy" && session.kind === "id" && session.source === herdrSessionSourceFor("gemini")
    && typeof session.value === "string" && isResumeSessionId(session.value.toLowerCase()) ? session.value : undefined;
}

function verifiedConversation(attempts: StartAttempts, lane: GeminiGatewayLane, terminalId: string,
  conversation: string | undefined): Verdict {
  // One with an unrouted sighting stays unrecorded; the verified agy holding it is left running.
  if (conversation !== undefined && !attempts.recordGeminiGatewayConversation(lane.id, conversation)
    && attempts.rememberedGeminiRoute(conversation) !== "unrouted") {
    return { status: UNROUTED, terminalId };
  }
  return { status: "verified", terminalId };
}

function isOtherAgent(agent: unknown): boolean { return typeof agent === "string" && agent !== "agy"; }

function isAgy(info: unknown): boolean { return programName(harnessArgv(info)?.[0] ?? "") === "agy"; }

function conversationOf(argv: readonly string[], reported: string | undefined): string | undefined {
  const flags = argv.flatMap((arg, index) => arg === "--conversation" ? [argv[index + 1]]
    : arg.startsWith("--conversation=") ? [arg.slice("--conversation=".length)] : []);
  const requested = flags[0];
  return flags.length === 1 && isResumeSessionId(requested) && (reported === undefined || requested === reported)
    ? requested : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
