import { createInterface } from "node:readline/promises";
import { MODEL_BALANCER_IDS, type ModelBalancerId } from "@cairn/contract/config";

const GEMINI_KIND_NOTE = "Gateway gemini serves Gemini (agy) agents, small apps and the judge.\n"
  + "Add gemini to the list to install it. To take it out, use --overwrite; its keys and Google account stay.\n"
  + "--overwrite with --model-gateway-kinds without gemini deletes its Google keys, Google account, paid OpenAI keys and endpoints.";

export function parseGatewayKinds(value: string): readonly ModelBalancerId[] {
  const kinds = value.split(",");
  if (new Set(kinds).size !== kinds.length || !kinds.every((kind): kind is ModelBalancerId => MODEL_BALANCER_IDS.some((allowed) => kind === allowed))) {
    throw new Error("--model-gateway-kinds must be a comma-separated list of claude, codex, or gemini");
  }
  return kinds;
}

export async function chooseGatewayKinds(recorded: readonly ModelBalancerId[] | undefined,
  requested: readonly ModelBalancerId[] | undefined, prompt?: (question: string) => Promise<string>): Promise<readonly ModelBalancerId[]> {
  if (requested !== undefined) return parseGatewayKinds(requested.join(","));
  if (recorded === undefined || recorded.length === 0) throw new Error("Recorded agent kinds are missing; rerun install.");
  if (prompt === undefined && !(process.stdin.isTTY === true && process.stdout.isTTY === true)) return parseGatewayKinds(recorded.join(","));
  const terminal = prompt === undefined ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  try {
    const question = `${GEMINI_KIND_NOTE}\nFleet agent kinds (claude,codex,gemini) [${recorded.join(",")}]: `;
    const answer = await (prompt === undefined ? terminal!.question(question) : prompt(question));
    return parseGatewayKinds(answer === "" ? recorded.join(",") : answer.trim());
  } finally { terminal?.close(); }
}
