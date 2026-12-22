import type { AgentRole } from "./agent-role.ts";
import {
  fleetParentRefFromWire, fleetParentRefKey, resolveFleetParentRef, stableAgentRef,
  type FleetGroupableAgent, type FleetResolvableAgent,
} from "./fleet/parent-ref.ts";

export const PROMPT_SENDER_KINDS = ["operator", "director", "orchestrator", "lane", "automation"] as const;
export const PROMPT_SENDER_RELATIONS = ["your", "other"] as const;
export const PROMPT_SENDER_VIAS = ["web", "ask"] as const;
export const PROMPT_SENDER_REF_KINDS = ["cairn", "session", "pane"] as const;
export const PROMPT_SENDER_ID_PATTERN = /^[0-9a-f]{12,32}$/u;

export type PromptSenderKind = (typeof PROMPT_SENDER_KINDS)[number];
export type PromptSenderRelation = (typeof PROMPT_SENDER_RELATIONS)[number];
export type PromptSenderVia = (typeof PROMPT_SENDER_VIAS)[number];
export type PromptSenderRef = Readonly<{ kind: (typeof PROMPT_SENDER_REF_KINDS)[number]; value: string }>;
export type PromptSender = Readonly<{
  kind: PromptSenderKind;
  relation?: PromptSenderRelation | undefined;
  name?: string | undefined;
  machine?: string | undefined;
  via?: PromptSenderVia | undefined;
}>;

const MAX_HEADER_TOKEN_CHARS = 64;
const UTF8_ENCODER = new TextEncoder();
const SENDER_LINE_PATTERN = /^((?:\[Image #\d+\] ?)*)(\r?\n?)(\[cairn-sender:[^\r\n\]]*\bid=([0-9a-f]{12,32})\](?:\r?\n|$))/u;
const LATER_SENDER_LINE_PATTERN = /(?<=^|\n)((?:(?:\[Image #\d+\] ?)+(?:\r?\n)?)?)(\[cairn-sender:[^\r\n\]]*\bid=([0-9a-f]{12,32})\](?:\r?\n|$))/gu;

function sanitizeToken(raw: string): string {
  let safe = "";
  for (const ch of raw.replace(/\s+/gu, " ")) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0x1f && code !== 0x7f && ch !== "[" && ch !== "]") safe += ch;
  }
  return [...safe.trim().replace(/\s+/gu, "-")].slice(0, MAX_HEADER_TOKEN_CHARS).join("");
}

function roleToken(sender: PromptSender): string {
  if (sender.kind === "director") return sender.relation === "your" ? "your-director" : "other-director";
  if (sender.kind === "orchestrator") return sender.relation === "your" ? "your-orchestrator" : "other-orchestrator";
  return sender.kind;
}

/** True when the first word starts with "/"; a first word with another "/" is a pasted path, not a command (CAI-6001). */
export function isSlashPrompt(prompt: string): boolean {
  const firstWord = prompt.trimStart().split(/\s/u, 1)[0] ?? "";
  return firstWord.startsWith("/") && !firstWord.includes("/", 1);
}

/** Formats the single system-set sender line placed ahead of a prompt delivered by Cairn. */
export function formatPromptSenderLine(sender: PromptSender, deliveryId: string): string {
  if (!PROMPT_SENDER_ID_PATTERN.test(deliveryId)) {
    throw new RangeError("Prompt delivery ID must be 12 to 32 lowercase hex characters");
  }
  const parts = [roleToken(sender)];
  if (sender.kind === "operator" && sender.via === "ask") parts.push("via=ask");
  const name = sender.name === undefined ? "" : sanitizeToken(sender.name);
  if (name.length > 0) parts.push(`name=${name}`);
  const machine = sender.machine === undefined ? "" : sanitizeToken(sender.machine);
  if (machine.length > 0) parts.push(`machine=${machine}`);
  parts.push(`id=${deliveryId}`);
  return `[cairn-sender: ${parts.join(" ")}]`;
}

/** Prepends the system sender line unless the prompt is a slash command, which must start at column 0. */
export function prependPromptSenderLine(prompt: string, sender: PromptSender, deliveryId: string): string {
  if (isSlashPrompt(prompt)) return prompt;
  const line = formatPromptSenderLine(sender, deliveryId);
  return prompt.length === 0 ? line : `${line}\n${prompt}`;
}

/** Extracts only the leading sender line's delivery ID and returns text with that line removed. */
export function extractPromptSenderLine(
  text: string,
): Readonly<{ deliveryId: string; strippedText: string; strippedBytes: number }> | undefined {
  const match = SENDER_LINE_PATTERN.exec(text);
  const deliveryId = match?.[4];
  if (match === null || deliveryId === undefined) return undefined;
  const imagePrefix = match[1] ?? "";
  const leadingNewline = match[2] ?? "";
  const senderLine = match[3] ?? "";
  const remainder = text.slice(match[0].length);
  const strippedText = remainder.length === 0 && leadingNewline.length === 0
    ? imagePrefix.trimEnd()
    : `${imagePrefix}${leadingNewline}${remainder}`;
  return { deliveryId, strippedText, strippedBytes: UTF8_ENCODER.encode(senderLine).byteLength };
}

/** One sender line: its image tokens begin at `start`, and the line with its break ends at `end`. */
export type PromptSenderHeader = Readonly<{ deliveryId: string; imagePrefix: string; start: number; end: number }>;

/**
 * The leading sender line and every later one at the start of a line, as when an agent records
 * several sends as one turn. Offsets index the original text; a repeated ID is reported again.
 */
export function parsePromptSenderHeaders(
  text: string,
): Readonly<{ leading: PromptSenderHeader; later: readonly PromptSenderHeader[] }> | undefined {
  const match = SENDER_LINE_PATTERN.exec(text);
  const deliveryId = match?.[4];
  if (match === null || deliveryId === undefined) return undefined;
  const leading = { deliveryId, imagePrefix: `${match[1] ?? ""}${match[2] ?? ""}`, start: 0, end: match[0].length };
  // Scanning only the rest keeps an image line right after the leading header with that prompt.
  const rest = text.slice(leading.end);
  const later = [...rest.matchAll(LATER_SENDER_LINE_PATTERN)].map((found) => {
    const prefix = found[1] ?? "";
    const skipped = found.index === 0 && prefix.endsWith("\n") ? prefix.length : 0;
    const start = leading.end + found.index;
    return { deliveryId: found[3] ?? "", imagePrefix: prefix.slice(skipped), start: start + skipped, end: start + found[0].length };
  });
  return { leading, later };
}

const visitKey = (agent: Pick<FleetResolvableAgent, "nodeId" | "agentId">) => `${agent.nodeId}\u0000${agent.agentId}`;

function collectAncestors(
  target: FleetGroupableAgent | undefined,
  roster: readonly FleetGroupableAgent[],
  roleOf: (agent: FleetResolvableAgent) => AgentRole,
): Readonly<{ keys: Set<string>; hasDirector: boolean }> {
  const keys = new Set<string>();
  let hasDirector = false;
  if (target === undefined) return { keys, hasDirector };
  const visited = new Set<string>([visitKey(target)]);
  let current: FleetGroupableAgent = target;
  while (current.parentRef !== undefined) {
    const parent = resolveFleetParentRef(roster, current.parentRef);
    if (parent === undefined) break;
    const parentKey = visitKey(parent);
    if (visited.has(parentKey)) break;
    visited.add(parentKey);
    keys.add(parentKey);
    if (roleOf(parent) === "director") hasDirector = true;
    current = parent;
  }
  return { keys, hasDirector };
}

/** Derives relative role (`your` vs `other`) from recorded parent links and authoritative roles. */
export function resolveRelativeAgentSender(options: Readonly<{
  sender: FleetGroupableAgent;
  senderRole: AgentRole;
  target: FleetGroupableAgent | undefined;
  roster: readonly FleetGroupableAgent[];
  roleOf: (agent: FleetResolvableAgent) => AgentRole;
  primaryDirectorKey?: string | undefined;
  senderDisplayName?: string | undefined;
}>): PromptSender {
  const { sender, senderRole, target, roster, roleOf, primaryDirectorKey, senderDisplayName } = options;
  const senderKey = visitKey(sender);
  const { keys: ancestors, hasDirector } = collectAncestors(target, roster, roleOf);
  let relation: PromptSenderRelation | undefined;
  if (senderRole === "orchestrator") {
    relation = ancestors.has(senderKey) ? "your" : "other";
  } else if (senderRole === "director") {
    const stable = stableAgentRef(sender);
    const stableKey = stable === undefined ? undefined : fleetParentRefKey(fleetParentRefFromWire(stable));
    const isPrimary = target !== undefined && primaryDirectorKey !== undefined && stableKey === primaryDirectorKey && senderKey !== visitKey(target);
    relation = ancestors.has(senderKey) || (!hasDirector && isPrimary) ? "your" : "other";
  }
  const name = (senderDisplayName ?? sender.name).trim();
  return { kind: senderRole, ...(relation === undefined ? {} : { relation }), ...(name.length > 0 ? { name } : {}), machine: sender.nodeId };
}
