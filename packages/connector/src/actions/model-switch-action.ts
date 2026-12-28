import { modelMenuName, PAID_MODEL_PREFIX } from "@cairn/contract";
import type { PromptActionResult } from "@cairn/contract/fleet";

import { switchThroughMenu, type MenuKey, type MenuKind } from "../model-switch.ts";
import { classifyPaneAgent, type DeliveryScreenReading } from "./claude-prompt-input.ts";

/** What the switch needs of the executor, bound to one pane and one action. */
interface ModelSwitchPane {
  readonly agent: () => Promise<unknown>;
  readonly read: () => Promise<string>;
  readonly codexInputLine: () => Promise<DeliveryScreenReading>;
  readonly resizesSettled: () => Promise<void>;
  /** Refuses unless this Claude session is idle over an empty input line. */
  readonly claudeGuard: () => Promise<void>;
  readonly prompt: (text: string, beforeWrite: () => Promise<void>) => Promise<void>;
  readonly write: (method: "pane.send_keys" | "pane.send_text", params: Readonly<{ keys: readonly string[] } | { text: string }>) => Promise<void>;
  readonly claudeInputEmpty: () => Promise<boolean>;
  readonly pause: (closing: boolean) => Promise<boolean>;
  /** False once only the time kept for closing the menu is left. */
  readonly mayChoose: () => boolean;
  /** The arguments of the agent's process. */
  readonly argv: () => Promise<readonly string[]>;
  readonly refuseDraft: (rows: readonly string[]) => never;
  readonly refuse: (code: "unsupported-action" | "not-found" | "busy" | "prompt-composer-unconfirmed", why: string) => never;
  /** Undefined where the agent runs with a home of its own that is not read. */
  readonly defaultModel: (kind: MenuKind) => Promise<string | null | undefined>;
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
  const line = await pane.codexInputLine();
  if (line.state === "draft") pane.refuseDraft(line.rows);
  if (line.state !== "empty") pane.refuse("prompt-composer-unconfirmed", "Input line unreadable");
}

export async function switchModel(request: Target, pane: ModelSwitchPane): Promise<PromptActionResult> {
  const refuse = (why: string): never => pane.refuse("unsupported-action", why);
  const kind = menuKind(await pane.agent()) ?? refuse("Not supported");
  const notInMenu = { accepted: true, sessionCommand: "not-in-menu" } as const;
  const target = modelMenuName(kind, request.model);
  if (target === undefined) return notInMenu;
  // A paid key is reached only under its own model names, which the menu does not have.
  if (kind === "codex" && (await pane.argv()).some((argument) => PAID_MODEL_PREFIX.test(argument.replace(/^(?:--model=|model=)?["']?/u, "")))) {
    refuse("Not supported");
  }
  const readDefault = async (): Promise<string | null | undefined> => await pane.defaultModel(kind).catch((error: unknown) => {
    pane.onDiagnostic("Could not read the default model", error);
    return undefined;
  });
  const before = await readDefault();
  let typed = false;
  const outcome = await switchThroughMenu(kind, target, {
    read: pane.read,
    open: async () => {
      await pane.prompt("/model", async () => {
        if (kind === "claude") await pane.claudeGuard();
        else await refuseUnlessCodexIdleAndEmpty(request, pane);
        // From here the command may reach the pane even where no reply comes back.
        typed = true;
      });
    },
    inputEmpty: async () => kind === "claude" ? await pane.claudeInputEmpty() : (await pane.codexInputLine()).state === "empty",
    press: async (key: MenuKey) => {
      if (key !== "escape" && !pane.mayChoose()) throw new Error("No time left to pick a model");
      if (key === "s" || key === "1") await pane.write("pane.send_text", { text: key });
      else await pane.write("pane.send_keys", { keys: [key] });
    },
    pause: pane.pause,
  }, () => typed, (error) => pane.onDiagnostic("Model switch stopped after a key", error));
  const after = before === undefined ? undefined : await readDefault();
  // A changed default is what a person has to put right, so it is said before anything else.
  if (after !== undefined && after !== before) return { accepted: true, sessionCommand: "default-changed" };
  if (outcome === "open") return { accepted: true, sessionCommand: "menu-open" };
  if (outcome === "refused") return notInMenu;
  if (outcome === "unknown") return { accepted: true, sessionCommand: "unknown" };
  return { accepted: true, sessionCommand: after === undefined ? "default-unchecked" : "delivered" };
}
