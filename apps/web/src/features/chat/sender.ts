import type { PromptSender, PromptSenderKind } from "@cairn/contract";

type PromptSenderDisplayKind = PromptSenderKind | "unverified";

export interface PromptSenderPresentation {
  readonly side: "right" | "left";
  readonly label: string;
  readonly verified: boolean;
  readonly kind: PromptSenderDisplayKind;
}

export const PROMPT_SENDER_ROLE_LABELS = {
  operator: "You",
  director: "Director",
  orchestrator: "Orchestrator",
  lane: "Lane",
  automation: "Automation",
} as const satisfies Record<PromptSenderKind, string>;

function cleanToken(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function remoteMachine(senderMachine: string | undefined, targetMachine: string): string | undefined {
  const source = cleanToken(senderMachine);
  const target = cleanToken(targetMachine);
  return source !== undefined && source !== target ? source : undefined;
}

function roleHeading(sender: PromptSender): string {
  if (sender.kind === "director" && sender.relation === "your") {
    return "Your director";
  }
  if (sender.kind === "orchestrator" && sender.relation === "your") {
    return "Your orchestrator";
  }
  return PROMPT_SENDER_ROLE_LABELS[sender.kind];
}

/** Maps a recorded prompt sender to its Chat View side, label, and verification state. */
export function describePromptSender(
  sender: PromptSender | undefined,
  targetMachine: string,
): PromptSenderPresentation {
  if (sender === undefined) {
    return { side: "left", label: "Unverified", verified: false, kind: "unverified" };
  }
  if (sender.kind === "operator") {
    const label = sender.via === "ask"
      ? `${PROMPT_SENDER_ROLE_LABELS.operator} · ask answer`
      : PROMPT_SENDER_ROLE_LABELS.operator;
    return { side: "right", label, verified: true, kind: "operator" };
  }
  if (sender.kind === "automation") {
    const source = cleanToken(sender.machine);
    const label = source === undefined
      ? PROMPT_SENDER_ROLE_LABELS.automation
      : `${PROMPT_SENDER_ROLE_LABELS.automation} · ${source}`;
    return { side: "left", label, verified: true, kind: "automation" };
  }
  const parts = [roleHeading(sender)];
  const name = cleanToken(sender.name);
  if (name !== undefined) {
    parts.push(name);
  }
  const remote = remoteMachine(sender.machine, targetMachine);
  if (remote !== undefined) {
    parts.push(remote);
  }
  return { side: "left", label: parts.join(" · "), verified: true, kind: sender.kind };
}
