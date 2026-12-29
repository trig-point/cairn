import { corpusAvailabilityLine, SETUP_CHECK_CORPUS_TOOL, type ServerMessage, type TranscriptPageMessage } from "@cairn/contract";

/**
 * Whose fault a failed check is. "uncertain" is its own answer, never a guess at the other two. The check names facts:
 * the caller decides by the code, together with what it knows itself, such as whether its own update had finished.
 */
export type SetupCheckFault = "build" | "outside" | "uncertain";
export class SetupCheckFailure extends Error {
  readonly fault: SetupCheckFault;
  readonly code: string;
  constructor(fault: SetupCheckFault, code: string, reason: string) {
    super(reason);
    this.fault = fault;
    this.code = code;
  }
}

// A copy of CANARY_FAILURES in scripts/host-deploy-runner.mts, which owns it and imports nothing; a test compares the two.
export const CANARY_FAILURES = {
  "relay:start-only-unsupported": "rollback", "admission:start-only-unavailable": "rollback", "admission:spawn-unavailable": "rollback",
  "workspace.create:internal": "rollback", "workspace.create:transport-failed": "rollback", "workspace.create:unsupported-action": "rollback",
  "pane.readiness:internal": "rollback", "pane.readiness:transport-failed": "rollback",
  "agent.start:internal": "rollback", "agent.start:transport-failed": "rollback", "agent.start:unsupported-action": "rollback",
  "agent.start:invalid-payload": "rollback", "agent.start:not-authorized": "rollback", "agent.start:invalid-start-report": "rollback",
  "agent.start:claude-signed-out": "external", "agent.start:codex-signed-out": "external",
  "agent.start:claude-cli-missing": "external", "agent.start:codex-cli-missing": "external", "agent.start:gemini-cli-missing": "external",
  "agent.start:muse-cli-missing": "external", "agent.start:codex-path-not-set": "external", "agent.start:agent-cli-resolved-to-script": "external",
  "agent.start:agent-presence-unavailable": "external", "agent.start:codex-version-mismatch": "external", "agent.start:claude-home-folder": "external",
  "agent.start:gateway-unreachable": "external", "agent.start:gateway_unreachable": "external", "agent.start:not-connected": "external",
  "workspace.create:not-connected": "external", "pane.readiness:not-connected": "external",
  "validation:agent-name-taken": "cleanup", "agent.start:agent-name-taken": "cleanup", "agent.start:name-taken": "cleanup",
  "relay:machine-not-connected": "retry", "validation:machine-not-connected": "retry",
  "workspace.create:stale-fence": "retry", "agent.start:stale-fence": "retry",
} as const;

/** The plane's refusal of a start; it names no stage, so its daemon code is read as the start's own. */
export function startRefusalFault(history: readonly ServerMessage[], requestId: string | undefined): { fault: SetupCheckFault; code: string } | undefined {
  const reply = history.find(message => message.type === "error" && message.requestId === requestId);
  if (requestId === undefined || reply?.type !== "error") return undefined;
  // The plane's own code is its catch-all for anything thrown, so only the daemon's says why a start was refused.
  const key = `agent.start:${reply.daemonCode}`;
  const known = Object.hasOwn(CANARY_FAILURES, key) ? CANARY_FAILURES[key as keyof typeof CANARY_FAILURES] : undefined;
  return { code: reply.daemonCode ?? reply.code, fault: known === "rollback" ? "build" : known === "external" ? "outside" : "uncertain" };
}

// Claude names it mcp__server__tool; Codex and Gemini server.tool.
const CHECK_TOOL = new RegExp(`(?:^|__)cairn-corpus(?:__|[._])${SETUP_CHECK_CORPUS_TOOL}$`, "u");

/** Passes only on the tool's own status lines, which a refusal or an unreachable host never prints. */
export function requireToolAnswer(sincePrompt: TranscriptPageMessage["items"]): void {
  const calls = sincePrompt.flatMap(item => item.kind === "tool" && !item.abandoned && CHECK_TOOL.test(item.toolName) ? [item] : []);
  if (calls.some(call => call.failed !== true && /^engine: \S/mu.test(call.text ?? "") && /^docs: \d+$/mu.test(call.text ?? ""))) return;
  if (calls.length === 0) throw new SetupCheckFailure("uncertain", "tool-not-called", "The agent did not call Cairn's tool.");
  const answer = calls.at(-1)?.text ?? "";
  // The first text is Claude's, the second agy's.
  if (/No such tool available|is not enabled for server/u.test(answer)) throw new SetupCheckFailure("uncertain", "tool-missing", "Cairn's tool is missing from the agent.");
  const refusal = corpusAvailabilityLine(answer);
  if (refusal !== undefined) throw new SetupCheckFailure("uncertain", "tool-unavailable", refusal);
  if (calls.at(-1)?.failed === true) throw new SetupCheckFailure("uncertain", "tool-failed", "Cairn's tool call failed.");
  throw new SetupCheckFailure("uncertain", "tool-no-answer", "Cairn's tool did not answer.");
}
