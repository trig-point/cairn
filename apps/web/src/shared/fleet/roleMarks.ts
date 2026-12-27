import { PROMPT_SENDER_ROLE_LABELS } from "@cairn/chat-view/sender";
import { Crown, Shield } from "lucide-react";

/** The symbol and word of each role that has one. A lane has none. */
export const ROLE_MARKS = {
  director: { word: PROMPT_SENDER_ROLE_LABELS.director, Icon: Crown },
  orchestrator: { word: PROMPT_SENDER_ROLE_LABELS.orchestrator, Icon: Shield },
} as const;

export type MarkedRole = keyof typeof ROLE_MARKS;

export function markedRole(role: string | null | undefined): MarkedRole | undefined {
  return role === "director" || role === "orchestrator" ? role : undefined;
}
