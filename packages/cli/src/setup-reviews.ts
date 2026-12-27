import { ReviewAdmission } from "@cairn/critic-harness";
import { installHome } from "./install-receipt-writes.ts";
import { activateReviewAdmission, activationInputs } from "./review-panel/activate.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupContext, SetupStep } from "./setup-runner.ts";

/** Activates reviews as `cairn review-panel activate` does. A machine where they can't run still finishes setup, with one line that says why. */
export function setupReviewStep(print: (line: string) => void): SetupStep<SetupAnswers> {
  const inputs = ({ answers, environment, platform }: SetupContext<SetupAnswers>) =>
    activationInputs(installHome(environment, platform), environment, () => answers.nodeId);
  let refusal: string | undefined;
  const attempt = async (work: () => Promise<unknown>): Promise<void> => {
    try { await work(); }
    catch (error) {
      refusal = (error instanceof Error ? error.message : String(error)).split("\n")[0]!.replace(/[:.]$/u, "");
      print(`Reviews are not active: ${refusal}`);
    }
  };
  return {
    id: "review-activation",
    applies: () => true,
    check: async context => {
      let active = false;
      if (refusal === undefined) await attempt(async () => { active = await ReviewAdmission.isActive(context.answers.nodeId, inputs(context).directory); });
      return { state: active || refusal !== undefined ? "done-and-ours" : "absent" };
    },
    action: context => attempt(() => activateReviewAdmission([], () => undefined, inputs(context))),
  };
}
