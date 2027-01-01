import type { AgentPermissionMode, AgentRole, CodexSpeed } from "@cairn/contract";
import { isResumeSessionId, isValidAgentName } from "@cairn/contract";
import type { ManagedRoute, ModelPair, UplinkRefusalCode } from "@cairn/contract/fleet";
import type { KeptClaudeMode } from "./claude-mode.ts";
import { parseProcessIdentity, parseSavedLaunchSettings, type ProcessIdentity, type SavedLaunchSettings } from "./agent-identities.ts";
import { isAbsolute } from "node:path";
import { readLocalLine } from "./local-socket.ts";
import { withSpawnRelayConnection } from "./spawn-relay-client.ts";

export type LocalResume = Readonly<{
  type: "session.resume";
  kind: "claude" | "codex" | "gemini" | "muse";
  name: string;
  paneId: string;
  terminalId: string;
  /** Absent: the folder the pane is in. */
  cwd?: string;
  /** Where the agent is started, when that is not the pane's folder. Set in process only. */
  startFolder?: string;
  sessionId: string;
  duringUpgrade?: true;
  priorTerminalId?: string;
  legacySettings?: SavedLaunchSettings;
  priorProcess?: ProcessIdentity;
  /** Start nothing where the CLI would stop to ask. Set in process only; the local socket refuses it. */
  unasked?: true;
  /** Asked right before the start is typed; false is held, undefined is unreadable. */
  stillFree?: () => Promise<boolean | undefined>;
  /**
   * A saved switch's alone, asked before each line is typed: "busy" is asked again, and "unproved" types without
   * dropping what stands in the input line. Set in process only.
   */
  readyLine?: () => Promise<"ready" | "unproved" | "busy" | "refused">;
  /** Overrides the mode the session was launched with; the machine still decides whether bypass is allowed. */
  permissionMode?: AgentPermissionMode;
  /** The saved switch this start is for: the one start an open switch lets through. Set in process only. */
  switchId?: string;
  /** A model switch's pair: this start takes it, and the record keeps the old one until the start is confirmed. */
  launch?: ModelPair;
  returningModel?: true;
  codexSpeed?: CodexSpeed;
  /** The route a saved switch was accepted on. Set in process only. */
  expectedRoute?: ManagedRoute;
  /** A saved switch accepted on the machine's own login: it starts through no route. Set in process only. */
  ownLogin?: true;
  /** A saved switch to default names its mode, which settings naming bypass would otherwise override. */
  sayDefaultMode?: true;
  /** The other Claude mode a restart for the role names, so that it comes back in it. Set in process only. */
  keptMode?: KeptClaudeMode;
  /** The role a saved switch carries; null is none. Set in process only. */
  agentRole?: AgentRole | null;
  /** The paid key a saved switch names, null for none; absent, the last launch's own is used. Set in process only. */
  paidKey?: string | null;
}>;

export type LocalResumeNotice = "launch-settings-unavailable" | "permission-defaulted" | "bypass-denied";

export const LOCAL_RESUME_BUDGET_MS = 60_000;

/** A restored Windows PowerShell names its folder with a closing separator until the shell reports it. */
export const withoutClosingSeparator = (path: string): string => path.replace(/(?<![:\\/])[\\/]+$/u, "");

/** A resume the executor answered with a refusal, told apart by its fields, never by its words. */
export class LocalResumeRefusal extends Error {
  public readonly code: UplinkRefusalCode;
  /** Nothing reached the pane, so the same start may be tried again. */
  public readonly unwritten: boolean;
  public readonly routeMissing: boolean;
  /** Herdr refused the launch's own arguments, so retrying will not help. */
  public readonly final: boolean;
  /** The CLI would have stopped to ask the operator, so nothing was started. */
  public readonly asks: boolean;
  public readonly paid: boolean;
  /** The refusal's own sentence, where it carried one. */
  public readonly refusalCause: string | undefined;

  public constructor(message: string, code: UplinkRefusalCode, unwritten: boolean, routeMissing = false, final = false, asks = false, paid = false,
    refusalCause?: string) {
    super(message);
    this.refusalCause = refusalCause;
    this.code = code;
    this.unwritten = unwritten;
    this.routeMissing = routeMissing;
    this.final = final;
    this.asks = asks;
    this.paid = paid;
  }
}

export class UnwrittenResumeFenceError extends LocalResumeRefusal {
  public constructor() { super("Session resume refused (stale-fence).", "stale-fence", true); }
}

export const LOCAL_RESUME_READY = "session.resume.ready";

export function parseLocalResume(value: unknown): LocalResume | undefined {
  if (typeof value !== "object" || value === null || !("type" in value) || value.type !== "session.resume") return undefined;
  const { kind, name, paneId, terminalId, cwd, sessionId, duringUpgrade, priorTerminalId, legacySettings, priorProcess, permissionMode } = value as Partial<LocalResume>;
  if (Object.keys(value).length !== (6 + Number(cwd !== undefined) + Number(duringUpgrade === true) + Number(priorTerminalId !== undefined) + Number(legacySettings !== undefined) + Number(priorProcess !== undefined) + Number(permissionMode !== undefined))
    || (permissionMode !== undefined && permissionMode !== "default" && permissionMode !== "bypass")
    || (priorProcess !== undefined && priorTerminalId === undefined)
    || (legacySettings !== undefined && priorTerminalId === undefined)
    || (priorTerminalId !== undefined && (duringUpgrade !== true || typeof priorTerminalId !== "string"
      || priorTerminalId.length === 0 || priorTerminalId === terminalId))
    || (duringUpgrade !== undefined && duringUpgrade !== true) || (kind !== "claude" && kind !== "codex" && kind !== "gemini" && kind !== "muse")
    || typeof name !== "string" || !isValidAgentName(name)
    || typeof paneId !== "string" || paneId.length === 0 || typeof terminalId !== "string" || terminalId.length === 0
    || (cwd === undefined ? duringUpgrade === true : typeof cwd !== "string" || !isAbsolute(cwd)) || !isResumeSessionId(sessionId)) {
    throw new Error("Invalid session resume request.");
  }
  const settings = parseSavedLaunchSettings(legacySettings, kind);
  const process = parseProcessIdentity(priorProcess);
  return { type: "session.resume", kind, name, paneId, terminalId, ...(cwd === undefined ? {} : { cwd }), sessionId,
    ...(duringUpgrade === true ? { duringUpgrade } : {}), ...(priorTerminalId === undefined ? {} : { priorTerminalId }),
    ...(settings === undefined ? {} : { legacySettings: settings }), ...(process === undefined ? {} : { priorProcess: process }), ...(permissionMode === undefined ? {} : { permissionMode }) };
}

export async function requestLocalResume(socketPath: string, key: Buffer, request: LocalResume, signal: AbortSignal): Promise<LocalResumeNotice | void> {
  let sent = false;
  const refusal = await withSpawnRelayConnection(socketPath, key, signal, async socket => {
    sent = true;
    socket.write(`${JSON.stringify(request)}\n`);
    const result: unknown = JSON.parse(await readLocalLine(socket, 4096, signal));
    if (typeof result === "object" && result !== null && "resumed" in result) {
      if (result.resumed === true) {
        return "notice" in result && (result.notice === "launch-settings-unavailable" || result.notice === "permission-defaulted" || result.notice === "bypass-denied")
          ? result.notice : undefined;
      }
      if (result.resumed === false && "message" in result && typeof result.message === "string" && result.message.length > 0) {
        return "unwrittenStaleFence" in result && result.unwrittenStaleFence === true
          ? new UnwrittenResumeFenceError() : new Error(result.message);
      }
    }
    throw new Error("Invalid resume reply.");
  }).catch(() => { throw new Error(sent ? "Session resume is unconfirmed." : "Connector resume socket unavailable."); });
  if (refusal instanceof Error) throw refusal;
  return refusal;
}

export async function localResumeReady(socketPath: string, key: Buffer, signal: AbortSignal): Promise<boolean> {
  return await withSpawnRelayConnection(socketPath, key, signal, async socket => {
    socket.write(`${JSON.stringify({ type: LOCAL_RESUME_READY })}\n`);
    const reply: unknown = JSON.parse(await readLocalLine(socket, 4096, signal));
    return typeof reply === "object" && reply !== null && "ready" in reply && reply.ready === true;
  }).catch(() => false);
}
