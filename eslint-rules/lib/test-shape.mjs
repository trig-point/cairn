import { relative, sep } from "node:path";

export const fileKey = (context) => relative(context.cwd, context.filename).split(sep).join("/");

export const allowanceSchema = {
  type: "object",
  properties: {
    files: { type: "object", additionalProperties: {
      type: "object", properties: { count: { type: "integer", minimum: 1 }, reason: { type: "string", minLength: 1 } },
      required: ["count", "reason"], additionalProperties: false,
    } },
  },
  additionalProperties: false,
};

export function countedVisitors(context, visitors, violations, exempt = false) {
  return {
    ...visitors,
    "Program:exit"(program) {
      if (exempt) return;
      visitors["Program:exit"]?.(program);
      const entry = context.options[0]?.files?.[fileKey(context)];
      if (entry !== undefined && entry.count !== violations.length) {
        context.report({ node: program, messageId: "count", data: { expected: entry.count, actual: violations.length, reason: entry.reason } });
      }
      if (entry === undefined || violations.length > entry.count) {
        for (const violation of violations) context.report(violation);
      }
    },
  };
}

export const countMessage = "Expected {{expected}} existing violations, found {{actual}} ({{reason}}). Lower the allowance when violations are removed.";
