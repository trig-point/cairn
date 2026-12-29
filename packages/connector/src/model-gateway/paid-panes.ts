import { readFileSync, readdirSync } from "node:fs";
import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";
import { monotonicNowMs } from "@cairn/herdr-client";
import { errorText } from "../durable-write.ts";
import { recordedPaidKey, type LaunchAccount } from "../paid-conversations.ts";
import { PAID_KEY_PREFIX, paidKeyName } from "@cairn/contract";
import { PAID_CODEX_PROVIDER } from "./codex-default.ts";
import { agentProcessId, flagValues, harnessArgv, programName, settingsFilePath } from "../launch-readback.ts";
import type { PaidSeenUpdate } from "../agent-identities.ts";

/** Names a paid key in a lane's settings file, outside `env`, so a restarted connector knows the lane is paid. */
export const PAID_KEY_SETTING = "cairnPaidKey";
export const PAID_MARKER_SETTING = "cairnPaidMarker";

/** Claude Code by name, or by the version its Mac binary is installed as. */
const CLAUDE_PROGRAM = /^(?:claude|\d+(?:\.\d+)+)$/u;

export type PaidPort = Readonly<{ key: string; marker: string }>;

/**
 * What a row runs on: a key, unreadable (the conversation's record or the pane's process can't be read),
 * unmatched (a paid conversation in a process not started on its key), or (undefined) no paid key.
 */
type PaidPane = Readonly<{ key: string }> | "unreadable" | "unmatched" | undefined;

/** The key the process that ran in a pane was started on, for the conversation it listed when it was read. */
type Reading = Readonly<{ paneId: string; session: string; key: LaunchAccount }>;

export type PaidPaneReaderOptions = Readonly<{
  conversations: string;
  /** The daemon's `pane.process_info` result for one pane. */
  readProcessInfo: (paneId: string) => Promise<unknown>;
  onDiagnostic: (message: string) => void;
  now?: () => number;
}>;

/** A read this long unanswered, over two lists or more, leaves the last answer worth nothing. */
const UNRENEWED_AFTER_MS = 1_000;

/**
 * Reads what a pane runs on from the arguments of the process in it now, never from its pane, terminal or
 * conversation. Only panes with a recorded paid conversation are read, on every list, so a reading is at
 * most one list behind a change of process; while a read is still on its way, two lists or up to a second.
 */
export class PaidPaneReader {
  readonly #options: PaidPaneReaderOptions;
  readonly #readings = new Map<string, Reading>();
  /** The read in flight for each terminal; dropped with the reading, so a late answer sets nothing. */
  readonly #pending = new Map<string, { askedAtMs: number; missed: number }>();
  readonly #said = new Set<string>();

  public constructor(options: PaidPaneReaderOptions) {
    this.#options = options;
  }

  /** Stamps each Claude row with a recorded conversation, and reads its process for the next list. */
  public apply(event: RawFeedEvent): RawFeedEvent {
    if (event.event !== "agent.list") return event;
    const recorded = this.#recorded();
    const listed = new Set<string>();
    const agents = event.agents.map((agent) => {
      const session = openSession(agent);
      if (session === undefined || recorded !== "unknown" && !recorded.has(session)) return agent;
      listed.add(agent.terminal_id);
      this.#read(agent, session);
      const mark = this.#mark(agent, session);
      if (mark === undefined) return agent;
      return typeof mark === "string" ? { ...agent, paid_record: mark } : { ...agent, paid_key: mark.key };
    });
    for (const terminalId of [...this.#readings.keys(), ...this.#pending.keys()]) {
      if (listed.has(terminalId)) continue;
      this.#readings.delete(terminalId);
      this.#pending.delete(terminalId);
    }
    return { ...event, agents };
  }

  /** What the processes of these bound agents were last seen on, for their records. */
  public seen(agents: readonly RawAgentSnapshot[]): readonly PaidSeenUpdate[] {
    return agents.flatMap((agent) => {
      const { cairn_agent_id: cairnAgentId, cairn_agent_id_status: status, agent_session: session } = agent;
      const reading = this.#current(agent);
      if (status !== "bound" || !cairnAgentId || reading === undefined || session?.kind !== "id") return [];
      const recorded = this.#conversationKey(session.value);
      if (recorded === undefined) return [];
      const key = reading.key !== null && reading.key === recorded ? reading.key : null;
      return [{ cairnAgentId, paidSeen: { tuple: session, key } }];
    });
  }

  #mark(agent: RawAgentSnapshot, session: string): PaidPane {
    const conversation = this.#conversationKey(session);
    if (conversation === undefined) return "unreadable";
    if (conversation === null) return undefined;
    const reading = this.#current(agent);
    if (reading === undefined) return "unreadable";
    return reading.key === conversation ? { key: conversation } : "unmatched";
  }

  #current(agent: RawAgentSnapshot): Reading | undefined {
    const reading = this.#readings.get(agent.terminal_id);
    return reading !== undefined && reading.paneId === agent.pane_id && reading.session === openSession(agent) ? reading : undefined;
  }

  /** Undefined is a record that cannot be read. */
  #conversationKey(session: string): LaunchAccount | undefined {
    try {
      return recordedPaidKey(this.#options.conversations, session);
    } catch (error: unknown) {
      this.#report("a paid conversation's record could not be read", error);
      return undefined;
    }
  }

  /** The conversations on record, listed once so that a pane with another one costs no read. */
  #recorded(): ReadonlySet<string> | "unknown" {
    try {
      return new Set(readdirSync(this.#options.conversations));
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
      this.#report("the paid conversations could not be listed", error);
      return "unknown";
    }
  }

  #read(agent: RawAgentSnapshot, session: string): void {
    const { terminal_id: terminalId, pane_id: paneId, agent: kind } = agent;
    const now = this.#options.now ?? monotonicNowMs;
    const waiting = this.#pending.get(terminalId);
    if (waiting !== undefined) {
      waiting.missed += 1;
      // One list may pass a read that is merely slower than the lists, and a burst of lists takes no time at all.
      if (waiting.missed > 1 && now() - waiting.askedAtMs >= UNRENEWED_AFTER_MS) this.#readings.delete(terminalId);
      return;
    }
    const asked = { askedAtMs: now(), missed: 0 };
    this.#pending.set(terminalId, asked);
    void this.#options.readProcessInfo(paneId).then((info) => {
      if (this.#pending.get(terminalId) !== asked) return;
      const key = this.#startedOn(kind, info);
      if (key === undefined) this.#readings.delete(terminalId);
      else this.#readings.set(terminalId, { paneId, session, key });
    }).catch((error: unknown) => {
      if (this.#pending.get(terminalId) === asked) this.#readings.delete(terminalId);
      this.#report("a paid conversation's process could not be read", error);
    }).finally(() => {
      if (this.#pending.get(terminalId) === asked) this.#pending.delete(terminalId);
    });
  }

  /** Undefined where no process, or nothing about it, can be read. */
  #startedOn(kind: string | undefined | null, info: unknown): LaunchAccount | undefined {
    const argv = harnessArgv(info);
    if (argv === undefined || argv.length === 0) return undefined;
    if (kind === "codex") return agentProcessId(info) === undefined ? undefined : paidCodexKey(argv);
    return claudePaidKey(info) ?? null;
  }

  /** Said once for each cause, or every listing would repeat it. */
  #report(what: string, error: unknown): void {
    const message = `model gateway: ${what} (${errorText(error)})`;
    if (this.#said.has(message)) return;
    this.#said.add(message);
    this.#options.onDiagnostic(message);
  }
}

export function claudePaidKey(info: unknown): LaunchAccount | undefined {
  const argv = harnessArgv(info);
  if (argv === undefined || agentProcessId(info) === undefined || !CLAUDE_PROGRAM.test(programName(argv[0] ?? ""))) return undefined;
  const path = settingsFilePath(argv);
  return path === undefined ? null : settingsPaid(path)?.key ?? null;
}

function openSession(agent: RawAgentSnapshot): string | undefined {
  const session = agent.agent_session;
  return (agent.agent === "claude" || agent.agent === "codex") && session?.kind === "id" ? session.value : undefined;
}

/** Null unless the process was started on Cairn's paid provider; undefined where its model names no key. */
function paidCodexKey(argv: readonly string[]): LaunchAccount | undefined {
  const config = new Map<string, string>();
  for (const override of flagValues(argv, ["-c", "--config"])) {
    const at = override.indexOf("=");
    if (at > 0) config.set(override.slice(0, at).trim(), override.slice(at + 1).trim().replace(/^(["'])(.*)\1$/u, "$2"));
  }
  if (config.get("model_provider") !== PAID_CODEX_PROVIDER) return null;
  const model = flagValues(argv, ["-m", "--model"]).at(-1) ?? config.get("model") ?? "";
  const [prefixed = ""] = model.split("/");
  const name = prefixed.startsWith(PAID_KEY_PREFIX) ? paidKeyName.safeParse(prefixed.slice(PAID_KEY_PREFIX.length)) : undefined;
  return name?.success ? name.data : undefined;
}

/** What `claudePaidKey` answers, for a Codex process. */
export function codexPaidKey(info: unknown): LaunchAccount | undefined {
  const argv = harnessArgv(info);
  return argv === undefined || agentProcessId(info) === undefined ? undefined : paidCodexKey(argv);
}

export function settingsPaid(path: string): PaidPort | undefined {
  const settings = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const [name, marker] = [settings[PAID_KEY_SETTING], settings[PAID_MARKER_SETTING]];
  if (name === undefined) return undefined;
  if (typeof marker !== "string") throw new Error(`${path} names a paid key and no marker`);
  return { key: paidKeyName.parse(name), marker };
}
