export const PROMPT_DELIVERY_WAYS = ["now", "queue"] as const;
export type PromptDeliveryWay = (typeof PROMPT_DELIVERY_WAYS)[number];

/** Longest wait for a pasted mid-turn prompt (such as a large Codex paste) to appear in the input box. */
export const PROMPT_DELIVERY_PASTE_WAIT_MS = 35_000;
/**
 * Call deadline for mid-turn `delivery` prompts: adds pre-check, key-send, and post-key confirmation
 * headroom around `PROMPT_DELIVERY_PASTE_WAIT_MS`, staying under the 60 s connector uplink ceiling.
 */
export const PROMPT_DELIVERY_DEADLINE_MILLISECONDS = PROMPT_DELIVERY_PASTE_WAIT_MS + 10_000;

export type PromptDeliveryAgentKind = "claude" | "codex" | "gemini";

type PromptDeliverySystem = "win32" | "darwin" | "linux";

export type PromptDeliveryTakenAt = "immediately" | "after-command" | "turn-end";

export type PromptDeliverySpec = Readonly<{
  keys: readonly string[];
  submit: "enter" | "keys";
  takenAt: PromptDeliveryTakenAt;
  provenOn: readonly PromptDeliverySystem[];
  photosProvenOn: readonly PromptDeliverySystem[];
}>;

/**
 * Keys, timing, and proven OS sets for mid-turn prompt delivery; absent delivery keeps plain Enter.
 * Claude Ctrl+X Ctrl+S avoids extended-key dependencies across terminals.
 */
export const PROMPT_DELIVERY_MODES = {
  claude: {
    now: { keys: ["ctrl+x", "ctrl+s"], submit: "keys", takenAt: "immediately", provenOn: ["win32", "darwin"], photosProvenOn: ["win32", "darwin"] },
    queue: { keys: ["ctrl+x", "enter"], submit: "keys", takenAt: "after-command", provenOn: ["win32", "darwin"], photosProvenOn: ["win32", "darwin"] },
  },
  codex: {
    now: { keys: ["enter"], submit: "enter", takenAt: "immediately", provenOn: ["win32", "darwin"], photosProvenOn: ["win32"] },
    queue: { keys: ["tab"], submit: "keys", takenAt: "turn-end", provenOn: ["win32", "darwin"], photosProvenOn: ["win32"] },
  },
  gemini: {
    now: { keys: ["alt+m"], submit: "keys", takenAt: "immediately", provenOn: ["win32", "darwin"], photosProvenOn: [] },
    queue: { keys: ["enter"], submit: "enter", takenAt: "turn-end", provenOn: ["win32", "darwin"], photosProvenOn: [] },
  },
} as const satisfies Readonly<Record<PromptDeliveryAgentKind, Readonly<Record<PromptDeliveryWay, PromptDeliverySpec>>>>;

export type PromptDeliveryResolution =
  | Readonly<{ kind: "ok"; spec: PromptDeliverySpec }>
  | Readonly<{ kind: "refused"; reason: string }>;

export type PromptDeliveryChoices = Readonly<{
  ways: readonly PromptDeliveryWay[];
  defaultWay: PromptDeliveryWay;
  takenAt: Readonly<Record<PromptDeliveryWay, PromptDeliveryTakenAt>>;
}>;

/** Preserves existing Enter behavior when a turn is running: Codex steers immediately, Claude and Gemini queue. */
export function promptDeliveryDefault(kind: string | undefined): PromptDeliveryWay | undefined {
  if (!isPromptDeliveryAgentKind(kind)) return undefined;
  return PROMPT_DELIVERY_MODES[kind].now.submit === "enter" ? "now" : "queue";
}

export function promptDeliveryChoices(
  kind: string | undefined,
  platform: string | undefined,
  hasAttachments = false,
): PromptDeliveryChoices | undefined {
  if (platform === undefined || !isPromptDeliveryAgentKind(kind)) return undefined;
  const defaultWay = promptDeliveryDefault(kind);
  if (defaultWay === undefined) return undefined;
  if (resolvePromptDelivery(kind, "now", platform, hasAttachments).kind !== "ok") return undefined;
  if (resolvePromptDelivery(kind, "queue", platform, hasAttachments).kind !== "ok") return undefined;
  return {
    ways: ["queue", "now"],
    defaultWay,
    takenAt: {
      now: PROMPT_DELIVERY_MODES[kind].now.takenAt,
      queue: PROMPT_DELIVERY_MODES[kind].queue.takenAt,
    },
  };
}

function isPromptDeliveryAgentKind(kind: string | undefined): kind is PromptDeliveryAgentKind {
  return kind === "claude" || kind === "codex" || kind === "gemini";
}

/** Strips CR/LF to LF and drops ESC, DEL, and other C0/C1 control bytes except LF and TAB. */
export function stripControlsForPaste(text: string): string {
  const normalized = text.replace(/\r\n?/gu, "\n");
  let cleaned = "";
  for (const character of normalized) {
    const code = character.codePointAt(0) ?? 0;
    if (code === 0x09 || code === 0x0a || (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f))) {
      cleaned += character;
    }
  }
  return cleaned;
}

export function wrapBracketedPaste(text: string): string {
  return `\u001b[200~${stripControlsForPaste(text)}\u001b[201~`;
}

export function codexPasteMarker(text: string): string {
  const safe = stripControlsForPaste(text);
  return `[Pasted Content ${String([...safe].length)} chars]`;
}

export function resolvePromptDelivery(
  kind: string | undefined,
  way: PromptDeliveryWay,
  platform: string,
  hasAttachments = false,
): PromptDeliveryResolution {
  if (!isPromptDeliveryAgentKind(kind)) {
    return { kind: "refused", reason: `Delivery "${way}" not proven for ${kind ?? "agent"} on ${platform}` };
  }
  const spec: PromptDeliverySpec = PROMPT_DELIVERY_MODES[kind][way];
  if (!(spec.provenOn as readonly string[]).includes(platform)) {
    return { kind: "refused", reason: `Delivery "${way}" not proven for ${kind} on ${platform}` };
  }
  if (hasAttachments && !(spec.photosProvenOn as readonly string[]).includes(platform)) {
    return { kind: "refused", reason: `Photo "${way}" not proven for ${kind} on ${platform}` };
  }
  return { kind: "ok", spec };
}
