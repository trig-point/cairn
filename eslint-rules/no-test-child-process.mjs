import { childProcessVisitors } from "./lib/child-process-analysis.mjs";
import { allowanceSchema, countedVisitors, countMessage, fileKey } from "./lib/test-shape.mjs";

const rule = {
  meta: {
    type: "problem",
    schema: [allowanceSchema],
    messages: {
      banned: "{{api}} launches a child process in a unit test.",
      unanalyzable: "Cannot analyze {{api}}: {{reason}}.",
      count: countMessage,
    },
  },
  create(context) {
    const violations = [];
    const exempt = fileKey(context).startsWith("packages/journeys/");
    return countedVisitors(context, childProcessVisitors(context, violations, rule, "test", !exempt), violations, exempt);
  },
};
export default rule;
