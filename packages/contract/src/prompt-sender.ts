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

/** One image of a delivery, numbered from 1 in the order it was sent. */
export const sentImageId = (deliveryId: string, number: number): string => `${deliveryId}-${String(number)}`;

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
// Claude Code puts blank lines of its own before a pasted prompt, so any number of them may precede a sender line.
const SENDER_LINE_PATTERN = /^(?:[ \t]*\r?\n)*(?:((?:\[Image #\d+\] ?)+(?:\r?\n)?)(?:[ \t]*\r?\n)*)?\[cairn-sender:[^\r\n\]]*\bid=([0-9a-f]{12,32})\](?:\r?\n|$)/u;
const LATER_SENDER_LINE_PATTERN = /(?<=^|\n)((?:\[Image #\d+\] ?)+(?:\r?\n)?)?\[cairn-sender:[^\r\n\]]*\bid=([0-9a-f]{12,32})\](?:\r?\n|$)/gu;

function sanitizeToken(raw: string): string {
  let safe = "";
  for (const ch of raw.replace(/\s+/gu, " ")) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0x1f && code !== 0x7f && ch !== "[" && ch !== "]") safe += ch;
  }
  return [...safe.trim().replace(/\s+/gu, "-")].slice(0, MAX_HEADER_TOKEN_CHARS).join("");
}

function roleToken(sender: PromptSender): string {
  return sender.relation === undefined ? sender.kind : `${sender.relation}-${sender.kind}`;
}

/** Ends the host's refusal of a long message that was partly typed; the page never brings such a message back. */
export const WRITES_LANDED_PHRASE = "already reached the pane";

/** True when the first word starts with "/"; a first word with another "/" is a pasted path, not a command (CAI-6001). */
export function isSlashPrompt(prompt: string): boolean {
  const firstWord = prompt.trimStart().split(/\s/u, 1)[0] ?? "";
  return firstWord.startsWith("/") && !firstWord.includes("/", 1);
}

/** That another agent reconnected the receiver's tools; `confirmed` is false after "not confirmed". */
export type ToolsReconnectNotice = Readonly<{ by: string; confirmed: boolean }>;

/** Formats the single system-set sender line placed ahead of a prompt delivered by Cairn. */
export function formatPromptSenderLine(sender: PromptSender, deliveryId: string, notice?: ToolsReconnectNotice, answerNeeded = false): string {
  if (!PROMPT_SENDER_ID_PATTERN.test(deliveryId)) {
    throw new RangeError("Prompt delivery ID must be 12 to 32 lowercase hex characters");
  }
  const parts = [roleToken(sender)];
  if (sender.kind === "operator" && sender.via === "ask") parts.push("via=ask");
  const name = sender.name === undefined ? "" : sanitizeToken(sender.name);
  if (name.length > 0) parts.push(`name=${name}`);
  const machine = sender.machine === undefined ? "" : sanitizeToken(sender.machine);
  if (machine.length > 0) parts.push(`machine=${machine}`);
  const by = notice === undefined ? "" : sanitizeToken(notice.by);
  if (by.length > 0) parts.push(`${notice!.confirmed ? "tools-reconnected-by" : "tools-reconnect-unconfirmed-by"}=${by}`);
  if (answerNeeded) parts.push("answer=needed");
  parts.push(`id=${deliveryId}`);
  return `[cairn-sender: ${parts.join(" ")}]`;
}

/** Prepends the system sender line unless the prompt is a slash command, which must start at column 0. */
export function prependPromptSenderLine(prompt: string, sender: PromptSender, deliveryId: string, notice?: ToolsReconnectNotice): string {
  if (isSlashPrompt(prompt)) return prompt;
  const line = formatPromptSenderLine(sender, deliveryId, notice);
  return prompt.length === 0 ? line : `${line}\n${prompt}`;
}

/** One sender line with the blank lines before it: `imagePrefix` is what stays of the text from `start` to `end`. */
export type PromptSenderHeader = Readonly<{ deliveryId: string; imagePrefix: string; start: number; end: number }>;

/**
 * The leading sender line and every later one at the start of a line, as when an agent records
 * several sends as one turn. Offsets index the original text; a repeated ID is reported again.
 */
export function parsePromptSenderHeaders(
  text: string,
): Readonly<{ leading: PromptSenderHeader; later: readonly PromptSenderHeader[] }> | undefined {
  const match = SENDER_LINE_PATTERN.exec(text);
  const deliveryId = match?.[2];
  if (match === null || deliveryId === undefined) return undefined;
  const leading = { deliveryId, imagePrefix: match[1] ?? "", start: 0, end: match[0].length };
  const rest = text.slice(leading.end);
  const matches = [...rest.matchAll(LATER_SENDER_LINE_PATTERN)];
  const later = matches.map((found, index) => {
    const before = matches[index - 1];
    // An image line right after a header is that prompt's: an empty prompt is sent only with an image.
    const headerEnd = before === undefined ? 0 : before.index + before[0].length;
    const prefix = found[1] ?? "";
    const ownLine = found.index === headerEnd && prefix.endsWith("\n");
    const kept = ownLine ? headerEnd + prefix.length : headerEnd + rest.slice(headerEnd, found.index).trimEnd().length;
    // The break that ends the previous prompt stays with it; an empty prompt has none.
    const start = ownLine || kept === headerEnd ? kept : rest.indexOf("\n", kept) + 1;
    return { deliveryId: found[2] ?? "", imagePrefix: ownLine ? "" : prefix, start: leading.end + start, end: leading.end + found.index + found[0].length };
  });
  return { leading, later };
}

/** One send's delivery ID and where its marker starts in the prompt's whole text, before any cut. */
export type SentId = Readonly<{ id: string; offset: number }>;
/** The most distinct IDs one prompt record reports, so the list always leaves its page room for the text. */
export const MAX_SENT_IDS = 64;
const SENDER_MARKER_PATTERN = /cairn-sender:(?:(?!cairn-sender:)[^\r\n\]])*/gu;
const MARKER_ID_PATTERN = /[ \t]id=([0-9A-Za-z]*)/u;

/**
 * The ID in every sender marker, wherever it appears and whether or not its bracket closes. An agent can
 * record typed text before the line, so these are claims to check against the saved deliveries.
 */
export function findSentIds(text: string): Readonly<{ ids: readonly SentId[]; unreadable: number }> {
  const offsets = new Map<string, number>();
  let unreadable = 0;
  for (const marker of text.matchAll(SENDER_MARKER_PATTERN)) {
    const id = MARKER_ID_PATTERN.exec(marker[0])?.[1];
    if (id === undefined || !PROMPT_SENDER_ID_PATTERN.test(id)) unreadable += 1;
    else if (!offsets.has(id) && offsets.size < MAX_SENT_IDS) offsets.set(id, marker.index);
  }
  return { ids: [...offsets].map(([id, offset]) => ({ id, offset })), unreadable };
}

/** A first prompt as its author wrote it, for a conversation's title. */
export function withoutSenderLine(prompt: string): string {
  const leading = parsePromptSenderHeaders(prompt)?.leading;
  return leading === undefined ? prompt : leading.imagePrefix + prompt.slice(leading.end);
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
