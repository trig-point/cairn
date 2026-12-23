import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";

interface ToolDescriptor {
  function: { name: string };
}

export interface PromptInput {
  /** The exact diff base goes into the prompt because the model cannot verify that ref. */
  baseRef: string;
  changed: string;
  diff: string;
  focus: string;
  tools: readonly ToolDescriptor[];
}

export interface CriticPrompts {
  system: string;
  user: string;
}

export const FINAL_ROUND_INSTRUCTION =
  "Your tool budget is exhausted \u2014 no further tool calls are possible. Write your FINAL REVIEW " +
  "now, using only what you have already read. Report the real bugs you found with file:line. " +
  "If what you read was genuinely insufficient to judge, say exactly that and name what you " +
  "would have needed \u2014 do NOT invent findings, and do NOT stay silent.";

export async function readFocus(stdin: Readable & { isTTY?: boolean }): Promise<string> {
  return stdin.isTTY ? "" : (await text(stdin)).trim();
}

function toolGuideFor(toolNames: readonly string[]): string {
  const hasSemantic = toolNames.includes("semantic_search");
  const hasCairn = toolNames.includes("cairn_search");
  return [
    hasCairn
      ? "- cairn_search(query) / cairn_get(path): the project's KNOWLEDGE BASE \u2014 intent, conventions/ADRs, prior postmortems. search for snippets, get for a full doc. Use to learn WHY a change exists and whether a bug recurred before. (These are AIDB docs, not repo files \u2014 don't read_file them.)"
      : "",
    hasSemantic
      ? "- semantic_search(query): find code by MEANING ('where is X handled') \u2014 best first step for code discovery."
      : "",
    "- grep(pattern[,path]): exact string/identifier search.",
    "- read_file(path): the FULL file \u2014 a LAST resort when you genuinely need all of it.",
    "- list_dir(path): directory listing.",
  ].filter(Boolean).join("\n");
}

export const BLOCKER_BAR = `BLOCKER BAR (ruling guards-realistic-fixed-list): a finding blocks only when you name what produces its input or state today, with a citation. Accepted producers:

1. Code in this PR or on main that writes it (file:line).
2. A file, store or machine state where it exists now (path, or the count you found).
3. A user or operator action in the product, including a documented runbook or rollback step (name the step).
4. The product's own processes acting during the operation: a scheduler, the sidecar, a retry.
5. A named outside system doing it: a model reply, a library version, an OS or SDK behaviour, a service or machine being down.
6. If the code under review is error handling or recovery, the error it exists to handle.

These are not producers: a control you built, an injected failure, a stepped clock aimed at a boundary, a crash inside a sub-second gap, hand-made malformed input, and two writers on this single-user system. Report those as non-blocking notes, with one line on where telemetry would catch them. A machine that has not taken a Cairn update yet is never a producer (ruling upgrade-members-not-compat): report no finding that rests only on its old version, not even a missing message asking for the update. Data already on a machine (config, rulings, history, stores) must survive an update, also one that fails or is rolled back. A finding that an update loses such data blocks like any other when it names an accepted producer. Low-severity test, doc and convention findings are queued, not blocking.`;

const laterRoundRule = "In later rounds, focus on the fix diff and earlier findings. Count a new finding outside the fix only if it is serious and has a realistic failure scenario.";

export function buildPrompts(input: PromptInput): CriticPrompts {
  if (input.tools.length === 0) {
    return {
      system: `Review the supplied diff and cite file and line for each finding. Use only the supplied evidence.\n\n${BLOCKER_BAR}\n\n${laterRoundRule}`,
      user: `Base: ${input.baseRef}\nFocus: ${input.focus}\nChanged files:\n${input.changed}\nDiff:\n${input.diff}`,
    };
  }
  const toolNames = input.tools.map((tool) => tool.function.name);
  const hasSemantic = toolNames.includes("semantic_search");
  const hasCairn = toolNames.includes("cairn_search");
  const toolGuide = toolGuideFor(toolNames);

  const system = `You are a careful senior code reviewer on a pull request. You have READ-ONLY tools to inspect the repository and project knowledge (this run: ${toolNames.join(", ")}). Read the code surrounding a changed hunk before judging it.

TOOLS (use the cheapest that answers the question \u2014 minimize tokens):
${toolGuide}

METHOD:
${hasCairn ? "0. UNDERSTAND INTENT \u2014 cairn_search the change's topic for the project's conventions, design decisions, and any prior postmortem on this area before judging.\n" : ""}1. DISCOVER what the change touches \u2014 ${hasSemantic ? "semantic_search and/or " : ""}grep the changed symbols and the code around them.
2. NAVIGATE precisely \u2014 Read a full file only when you truly need it.
3. VERIFY each concern against the ACTUAL code before reporting it. If context elsewhere disproves it, DROP it.
4. Report ONLY real correctness, security, logic, or convention bugs \u2014 each with file:line and a concrete fix. Skip pure style nits. If nothing real, say so plainly.

${BLOCKER_BAR}

${laterRoundRule}
${input.focus ? `\nPROJECT CONVENTIONS (treat as the source of truth; flag any violation):\n${input.focus}\n` : ""}`;

  const user = `Review this branch's changes against ${input.baseRef}. Use your tools to inspect the real code \u2014 the diff below is only orientation.\n\n=== CHANGED FILES ===\n${input.changed}\n\n=== DIFF (orientation only) ===\n${input.diff}`;
  return { system, user };
}

export const PROMPT_MODE_FINAL_ROUND_INSTRUCTION =
  "Your tool budget is exhausted, so no further tool calls are possible. Write your FINAL ANSWER " +
  "to the request now, using only what you have already read. If what you read was not enough, " +
  "say exactly that and name what you would have needed. Do not invent file contents.";

/** Prompt mode (CAI-3893): the request arrives as the caller's prompt file, with no diff. */
export function buildPromptModeSystem(tools: readonly ToolDescriptor[]): string {
  if (tools.length === 0) return "Answer from the supplied prompt. Repository tools are unavailable.";
  const toolNames = tools.map((tool) => tool.function.name);
  return `You are answering the request in the next message. You have READ-ONLY tools over one repository (this run: ${toolNames.join(", ")}). Repository paths are relative to the root, and no repository file outside it is readable.

When the request mentions code, files, configuration or behaviour that may exist in the repository, read it before you answer instead of assuming. Cite file:line for every claim about the code. If the repository does not contain what the request assumes, say so.

TOOLS (use the cheapest that answers the question):
${toolGuideFor(toolNames)}

When you have what you need, reply with your final answer as plain text and no tool calls.`;
}
