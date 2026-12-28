import { modelMenuName } from "@cairn/contract";
import type { PromptActionResult } from "@cairn/contract/fleet";

import { switchThroughMenu, type MenuKey, type MenuKind, type readDefaultModel } from "../model-switch.ts";
import { classifyPaneAgent } from "./claude-prompt-input.ts";

type InputLine = Readonly<{ state: "empty" | "unclear" } | { state: "text"; rows: readonly string[] }>;

/** What the switch needs of the executor, bound to one pane and one action. */
export interface ModelSwitchPane {
  readonly agent: () => Promise<unknown>;
  readonly read: () => Promise<string>;
  readonly inputLine: () => Promise<InputLine>;
  readonly resizesSettled: () => Promise<void>;
  /** Refuses unless this Claude session is idle over an empty input line. */
  readonly claudeGuard: () => Promise<void>;
  readonly prompt: (text: string, beforeWrite: () => Promise<void>) => Promise<void>;
  readonly write: (method: "pane.send_keys" | "pane.send_text", params: Readonly<{ keys: readonly string[] } | { text: string }>) => Promise<void>;
  readonly pause: () => Promise<boolean>;
  readonly refuseDraft: (rows: readonly string[]) => never;
  readonly refuse: (code: "unsupported-action" | "not-found" | "busy" | "prompt-composer-unconfirmed", why: string) => never;
  readonly defaultModel: typeof readDefaultModel;
  readonly onDiagnostic: (message: string, error: unknown) => void;
}

type Target = Readonly<{ sessionId: string; terminalId: string | undefined; model: string }>;

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null ? value as Readonly<Record<string, unknown>> : undefined;
}

function menuKind(agent: unknown): MenuKind | undefined {
  if (classifyPaneAgent(agent) === "claude") return "claude";
  return record(agent)?.agent === "codex" ? "codex" : undefined;
}

async function refuseUnlessCodexIdleAndEmpty({ sessionId, terminalId }: Target, pane: ModelSwitchPane): Promise<void> {
  await pane.resizesSettled();
  const agent = record(await pane.agent());
  if (menuKind(agent) !== "codex" || record(agent?.agent_session)?.value !== sessionId
    || (terminalId !== undefined && agent?.terminal_id !== terminalId)) {
    pane.refuse("not-found", "Agent session changed");
  }
  if (agent?.agent_status !== "idle" && agent?.agent_status !== "done") pane.refuse("busy", "the agent is not idle");
  const line = await pane.inputLine();
  if (line.state === "text") pane.refuseDraft(line.rows);
  if (line.state !== "empty") pane.refuse("prompt-composer-unconfirmed", "Input line unreadable");
}

export async function switchModel(request: Target, pane: ModelSwitchPane): Promise<PromptActionResult> {
  const refuse = (why: string): never => pane.refuse("unsupported-action", why);
  const kind = menuKind(await pane.agent()) ?? refuse("Not supported");
  const target = modelMenuName(kind, request.model) ?? refuse("Not in the model menu");
  const before = await pane.defaultModel(kind);
  let opened = false;
  const outcome = await switchThroughMenu(kind, target, {
    read: pane.read,
    open: async () => {
      await pane.prompt("/model", async () => {
        if (kind === "claude") await pane.claudeGuard();
        else await refuseUnlessCodexIdleAndEmpty(request, pane);
      });
      opened = true;
    },
    press: async (key: MenuKey) => key === "s" || key === "1"
      ? await pane.write("pane.send_text", { text: key })
      : await pane.write("pane.send_keys", { keys: [key] }),
    pause: pane.pause,
  }).catch((error: unknown) => {
    // Nothing was typed before the menu opened, so only that failure may say so.
    if (!opened) throw error;
    pane.onDiagnostic("Model switch stopped after a key", error);
    return "unknown" as const;
  });
  const changed = await pane.defaultModel(kind).then((after) => after !== before, (error: unknown) => {
    pane.onDiagnostic("Could not read the default model after a switch", error);
    return false;
  });
  if (changed) return { accepted: true, sessionCommand: "default-changed" };
  if (outcome === "refused") refuse("Not in the model menu");
  return { accepted: true, sessionCommand: outcome === "switched" ? "delivered" : "unknown" };
}
