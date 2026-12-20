import { refuseReviewMutation } from "./mutation-refusal.ts";

process.stderr.write(`${JSON.stringify(refuseReviewMutation("direct-judge"))}\n`);
process.exitCode = 1;
