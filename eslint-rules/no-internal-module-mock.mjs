import { dirname, relative, resolve, sep } from "node:path";
import { findVariable } from "./lib/source-analysis.mjs";
import { allowanceSchema, countedVisitors, countMessage } from "./lib/test-shape.mjs";

function importBinding(context, node) {
  if (node?.type !== "Identifier") return undefined;
  const variable = findVariable(context.sourceCode.getScope(node), node.name);
  return variable?.defs.find(definition => definition.type === "ImportBinding"
    && definition.parent.importKind !== "type" && definition.node.importKind !== "type");
}

function workspaceModule(context, specifier) {
  if (typeof specifier !== "string") return false;
  if (specifier.startsWith("@cairn/")) return true;
  if (!specifier.startsWith(".")) return false;
  const path = relative(context.cwd, resolve(dirname(context.filename), specifier)).split(sep);
  return ["packages", "apps"].includes(path[0]) && path.length >= 3 && path[2] === "src";
}

const member = (node, name) => node?.type === "MemberExpression" && !node.computed && node.property.name === name;
const importedAs = definition => definition?.node.imported?.name ?? definition?.node.imported?.value ?? definition?.node.type;
const staticString = node => node?.type === "Literal" && typeof node.value === "string" ? node.value
  : node?.type === "TemplateLiteral" && node.expressions.length === 0 ? node.quasis[0].value.cooked : undefined;

function framework(context, node) {
  const definition = importBinding(context, node);
  if (definition?.parent.source.value === "vitest" && importedAs(definition) === "vi") return "vi";
  if (definition?.parent.source.value === "node:test" && importedAs(definition) === "mock") return "mock";
  if (node?.type === "Identifier" && node.name === "vi") {
    const variable = findVariable(context.sourceCode.getScope(node), node.name);
    if (variable === undefined || variable.defs.length === 0) return "vi";
  }
  if (!member(node, "mock") || node.object.type !== "Identifier") return undefined;
  const variable = findVariable(context.sourceCode.getScope(node.object), node.object.name);
  const parameter = variable?.defs.find(definition => definition.type === "Parameter");
  const callback = parameter?.node;
  const call = callback?.parent;
  const callee = call?.type === "CallExpression" ? call.callee : undefined;
  const testCallee = member(callee, "only") || member(callee, "skip") ? callee.object : callee;
  const testImport = importBinding(context, testCallee);
  if (testImport?.parent.source.value === "node:test" && ["test", "it", "ImportDefaultSpecifier"].includes(importedAs(testImport))
    && callback.params[0] === parameter.name && call.arguments.at(-1) === callback) return "mock";
  return undefined;
}

const rule = {
  meta: {
    type: "problem", schema: [allowanceSchema],
    messages: { banned: "Use the real workspace module in this test.", count: countMessage },
  },
  create(context) {
    const violations = [];
    const visitors = {
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== "MemberExpression" || callee.computed) return;
        const owner = framework(context, callee.object);
        const api = callee.property.name;
        const first = node.arguments[0];
        const moduleMock = owner === "vi" && ["mock", "doMock"].includes(api) || owner === "mock" && api === "module";
        const spy = owner === "vi" && api === "spyOn" || owner === "mock" && api === "method";
        const specifier = moduleMock ? staticString(first) : spy ? importBinding(context, first)?.parent.source.value : undefined;
        if (workspaceModule(context, specifier)) violations.push({node, messageId: "banned"});
      },
    };
    return countedVisitors(context, visitors, violations);
  },
};
export default rule;
