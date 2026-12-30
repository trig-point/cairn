import type { AgentStartActionResult, AgentSwitch, PromptSubmission } from "@cairn/contract/fleet";

import type { AuthorityCaller } from "../connector-uplink/machine-authority.ts";

/** What the two switch paths share, kept apart so neither imports the other. */

export type RestartableKind = "claude" | "codex" | "gemini" | "muse";

export type RestartCaller = AuthorityCaller & Readonly<{ operatorCurrent?: () => boolean }>;

/** What one machine write did: done, refused with the machine's code, or sent with no answer. */
export type RestartStep =
  | Readonly<{ kind: "done"; replacement?: AgentStartActionResult; switch?: AgentSwitch; submission?: PromptSubmission }>
  | Readonly<{ kind: "refused"; code: string; words?: string }>
  | Readonly<{ kind: "unknown" }>;

export type RestartScreenRead =
  | Readonly<{ kind: "read"; text: string }>
  | Readonly<{ kind: "failed"; reason: string }>;

export type RestartTimer = (callback: () => void, delayMs: number) => () => void;
