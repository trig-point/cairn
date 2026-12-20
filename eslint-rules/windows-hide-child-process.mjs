import { relative, sep } from "node:path";
import { childProcessVisitors } from "./lib/child-process-analysis.mjs";

const CATEGORIES = new Set(["posix-only", "darwin-only", "visible-interactive", "forwards-options"]);

const rule = {
  meta: {
    type: "problem",
    docs: { description: "Require a provable final `windowsHide: true` on every Node child-process launch that can run on Windows." },
    schema: [{
      type: "object",
      properties: { allowances: { type: "object", additionalProperties: {
        type: "object",
        properties: {
          count: { type: "integer", minimum: 1 },
          category: { oneOf: [{ enum: [...CATEGORIES] }, { type: "array", minItems: 1, uniqueItems: true, items: { enum: [...CATEGORIES] } }] },
          reason: { type: "string", minLength: 1 },
        },
        required: ["count", "category", "reason"],
        additionalProperties: false,
      } } },
      additionalProperties: false,
    }],
    messages: {
      unprovable: "{{api}} has no provable final `windowsHide: true` ({{reason}}); on Windows it opens a visible console window.",
      allowanceMismatch: "This file is allowed {{expected}} unprovable launches ({{category}}: {{reason}}) but has {{actual}}; update the reviewed allowance or fix the launch.",
      allowanceUnused: "This file has an allowance but no unprovable launch; remove the entry.",
    },
  },
  create(context) {
    const violations = [];
    const handlers = childProcessVisitors(context, violations, rule);
    const finish = handlers["Program:exit"];
    return {
      ...handlers,
      "Program:exit"(program) {
        finish();
        const key = relative(context.cwd, context.filename).split(sep).join("/");
        const entry = context.options[0]?.allowances?.[key];
        if (entry === undefined) {
          for (const violation of violations) context.report(violation);
        } else if (entry.count !== violations.length) {
          const category = [entry.category].flat().join(" + ");
          context.report({ node: program, messageId: violations.length === 0 ? "allowanceUnused" : "allowanceMismatch", data: { expected: entry.count, actual: violations.length, category, reason: entry.reason } });
          for (const violation of violations) context.report(violation);
        }
      },
    };
  },
};

export default rule;
