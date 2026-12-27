import { existsSync } from "node:fs";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { ReviewAdmission } from "@cairn/critic-harness";
import { createReviewHistory } from "@cairn/review-store";
import { installHome } from "./install-receipt-writes.ts";
import { readOptionalText } from "./optional-text.ts";
import { activateReviewAdmission, activationInputs } from "./review-panel/activate.ts";
import { hostReviewHistoryPath, reviewHistoryProblem } from "./review-history-setting.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupContext, SetupStep } from "./setup-runner.ts";

type Context = SetupContext<SetupAnswers>;
type ReviewStep = Readonly<{ id: string; refused: string; print: (line: string) => void; applies?: (context: Context) => boolean;
  ready: (context: Context) => Promise<boolean>; make: (context: Context) => Promise<unknown> }>;

/** A step that may refuse: setup still finishes, with one line that says why. */
function reviewStep({ id, refused, print, applies = () => true, ready, make }: ReviewStep): SetupStep<SetupAnswers> {
  let refusal: string | undefined;
  const attempt = async (work: () => Promise<unknown>): Promise<void> => {
    try { await work(); }
    catch (error) {
      refusal = (error instanceof Error ? error.message : String(error)).split("\n")[0]!.replace(/[:.]$/u, "");
      print(`${refused}: ${refusal}`);
    }
  };
  return {
    id, applies,
    check: async context => {
      let done = false;
      if (refusal === undefined) await attempt(async () => { done = await ready(context); });
      return { state: done || refusal !== undefined ? "done-and-ours" : "absent" };
    },
    action: context => attempt(() => make(context)),
  };
}

/** Activates reviews as `cairn review-panel activate` does. */
export function setupReviewStep(print: (line: string) => void): SetupStep<SetupAnswers> {
  const inputs = ({ answers, environment, platform }: Context) => activationInputs(installHome(environment, platform), environment, () => answers.nodeId);
  return reviewStep({ id: "review-activation", refused: "Reviews are not active", print,
    ready: context => ReviewAdmission.isActive(context.answers.nodeId, inputs(context).directory),
    make: context => activateReviewAdmission([], () => undefined, inputs(context)) });
}

/** Creates the host's review database. The host config names it afterwards, so this step comes first. */
export function setupReviewHistoryStep(print: (line: string) => void): SetupStep<SetupAnswers> {
  const path = ({ environment, platform }: Context) => hostReviewHistoryPath(installHome(environment, platform));
  return reviewStep({ id: "review-history", refused: "Review answers are not stored", print, applies: ({ answers }) => answers.role === "host",
    ready: async context => {
      const text = await readOptionalText(resolveConfigFilePath(context.environment));
      if (text !== undefined && Object.hasOwn(JSON.parse(text) as object, "reviewHistory")) return true;
      if (!existsSync(path(context))) return false;
      const problem = reviewHistoryProblem(path(context));
      if (problem !== undefined) throw new Error(problem);
      return true;
    },
    make: context => Promise.resolve(createReviewHistory(path(context))) });
}
