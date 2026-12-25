import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";
import { errorText } from "../durable-write.ts";
import { recordedPaidKey } from "../paid-conversations.ts";
import { paidKeyName } from "@cairn/contract";
import { AGENT_RECORD, settingsFilePane } from "./claude-settings-files.ts";

/** Names a paid key in a lane's settings file, outside `env`, so a restarted connector knows the lane is paid. */
export const PAID_KEY_SETTING = "cairnPaidKey";
export const PAID_MARKER_SETTING = "cairnPaidMarker";

export type PaidPort = Readonly<{ key: string; marker: string }>;

/**
 * What a pane runs on, as far as this machine's files say: a key, unreadable, or (undefined) no paid key.
 * Unmatched is a conversation recorded on a key that the pane was not started on.
 */
export type PaidPane = Readonly<{ key: string }> | "unreadable" | "unmatched" | undefined;

type AgentRecord = Readonly<{ terminalId?: unknown; sessionId?: unknown; paneId?: unknown }>;

/** Reads the paid mark from the files a connector keeps, so its own rows and the host's local ones agree. */
export class PaidPaneReader {
  readonly #folder: string;
  readonly #conversations: string;
  readonly #onDiagnostic: (message: string) => void;
  /** A settings file is written once under a new name, so what it says is read once. */
  #settings = new Map<string, PaidPort | null>();
  readonly #said = new Set<string>();

  public constructor(folder: string, conversations: string, onDiagnostic: (message: string) => void) {
    this.#folder = folder;
    this.#conversations = conversations;
    this.#onDiagnostic = onDiagnostic;
  }

  public apply(event: RawFeedEvent): RawFeedEvent {
    if (event.event !== "agent.list") return event;
    const paid = this.read(event.agents);
    return { ...event, agents: event.agents.map((agent, index) => {
      const mark = paid[index];
      // What the identities already found off its key keeps no key here.
      if (mark === undefined || agent.paid_record !== undefined) return agent;
      return typeof mark === "string" ? { ...agent, paid_record: mark } : { ...agent, paid_key: mark.key };
    }) };
  }

  /** One answer for each agent, in the order given. */
  public read(agents: readonly RawAgentSnapshot[]): readonly PaidPane[] {
    const held = this.#held(agents);
    const recorded = this.#recorded();
    return agents.map((agent, index) => held[index] ?? this.#unmatched(agent, recorded));
  }

  /** What the settings of each agent's pane say. */
  #held(agents: readonly RawAgentSnapshot[]): readonly PaidPane[] {
    let names: readonly string[];
    try {
      names = readdirSync(this.#folder);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return agents.map(() => undefined);
      this.#report("the paid lanes could not be listed", error);
      return agents.map((agent) => agent.agent === "claude" ? "unreadable" : undefined);
    }
    const known = this.#settings;
    this.#settings = new Map();
    const paneFiles = names.flatMap((file) => {
      const pane = settingsFilePane(file);
      return pane === undefined ? [] : [{ file, pane, paid: this.#paid(file, known) }];
    }).filter(({ paid }) => paid !== null);
    const records = new Map(paneFiles.map(({ file }) => [file, this.#record(file)]));
    return agents.map((agent) => {
      if (agent.agent !== "claude") return undefined;
      let answer: PaidPane;
      for (const { file, pane, paid } of paneFiles) {
        if (!runsIn(agent, pane, records.get(file))) continue;
        const mark = paid === "unreadable" ? paid : this.#mark(paid!, agent);
        if (mark === "unreadable") return mark;
        answer ??= mark;
      }
      return answer;
    });
  }

  /** The conversations on record, listed once so that a pane with another one costs no read. */
  #recorded(): ReadonlySet<string> | "unknown" {
    try {
      return new Set(readdirSync(this.#conversations));
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
      this.#report("the paid conversations could not be listed", error);
      return "unknown";
    }
  }

  // A switch resumes by the record, so it would move this agent onto the key.
  #unmatched(agent: RawAgentSnapshot, recorded: ReadonlySet<string> | "unknown"): PaidPane {
    const session = agent.agent_session;
    if (agent.agent !== "claude" || session?.kind !== "id" || recorded !== "unknown" && !recorded.has(session.value)) return undefined;
    try {
      return recordedPaidKey(this.#conversations, session.value) === null ? undefined : "unmatched";
    } catch (error: unknown) {
      this.#report("a paid conversation's record could not be read", error);
      return "unreadable";
    }
  }

  #paid(file: string, known: ReadonlyMap<string, PaidPort | null>): PaidPort | "unreadable" | null {
    let paid = known.get(file);
    if (paid === undefined) {
      try {
        paid = settingsPaid(join(this.#folder, file)) ?? null;
      } catch (error: unknown) {
        // Removed since the folder was listed.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        this.#report("a lane's settings could not be read", error);
        return "unreadable";
      }
    }
    this.#settings.set(file, paid);
    return paid;
  }

  #record(file: string): AgentRecord | undefined {
    try {
      return JSON.parse(readFileSync(join(this.#folder, `${file}${AGENT_RECORD}`), "utf8")) as AgentRecord;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.#report("a paid lane's saved terminal could not be read", error);
      return undefined;
    }
  }

  #mark(paid: PaidPort, agent: RawAgentSnapshot): PaidPane {
    // The record alone says so: the paid hook removes the marker when it cannot read it.
    if (agent.agent_session?.kind !== "id") return undefined;
    try {
      return recordedPaidKey(this.#conversations, agent.agent_session.value) === paid.key ? { key: paid.key } : undefined;
    } catch (error: unknown) {
      this.#report("a paid conversation's record could not be read", error);
      return "unreadable";
    }
  }

  /** Said once for each cause, or every listing would repeat it. */
  #report(what: string, error: unknown): void {
    const message = `model gateway: ${what} (${errorText(error)})`;
    if (this.#said.has(message)) return;
    this.#said.add(message);
    this.#onDiagnostic(message);
  }
}

/** By terminal, which a move keeps; else by pane, unless the saved record names another conversation. */
function runsIn(agent: RawAgentSnapshot, namePane: string, record: AgentRecord | undefined): boolean {
  if (record === undefined) return agent.pane_id === namePane;
  if (agent.terminal_id === record.terminalId) return true;
  if (agent.pane_id !== (record.paneId ?? namePane)) return false;
  return record.sessionId === undefined || (agent.agent_session?.value ?? record.sessionId) === record.sessionId;
}

export function settingsPaid(path: string): PaidPort | undefined {
  const settings = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const [name, marker] = [settings[PAID_KEY_SETTING], settings[PAID_MARKER_SETTING]];
  if (name === undefined) return undefined;
  if (typeof marker !== "string") throw new Error(`${path} names a paid key and no marker`);
  return { key: paidKeyName.parse(name), marker };
}
