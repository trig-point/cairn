import { findVariable } from "./lib/source-analysis.mjs";
import { allowanceSchema, countedVisitors, countMessage } from "./lib/test-shape.mjs";

const REGISTRARS = new Map([["node:test", ["test", "it", "default"]], ["vitest", ["test", "it"]]]);
const ASSERT_MODULES = new Set(["assert", "assert/strict", "node:assert", "node:assert/strict"]);
const RUNNING_MODIFIERS = new Set(["only", "concurrent", "sequential"]);
const TABLE_MODIFIERS = new Set(["each", "for", "skipIf", "runIf"]);
const HELPER_NAME = /^(?:assert|(?:assert|expect)[A-Z]\w*)$/u;
const isFunction = node => ["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(node?.type);
const member = node => node?.type === "MemberExpression" && !node.computed && node.property.type === "Identifier";
const inside = (outer, node) => node.range[0] >= outer.range[0] && node.range[1] <= outer.range[1];
const variableOf = (context, identifier) => findVariable(context.sourceCode.getScope(identifier), identifier.name);
const caseFrameworks = new WeakMap();

function importOf(context, identifier) {
  const definition = variableOf(context, identifier)?.defs.find(entry => entry.type === "ImportBinding");
  if (definition === undefined || definition.parent.importKind === "type") return undefined;
  const specifier = definition.node;
  const imported = specifier.type === "ImportSpecifier" ? specifier.imported.name ?? specifier.imported.value
    : specifier.type === "ImportNamespaceSpecifier" ? "*" : "default";
  return { source: definition.parent.source.value, imported };
}

// Overload signatures come first in `defs`, so look for the declaration with a body.
function functionOf(context, identifier) {
  if (identifier?.type !== "Identifier") return undefined;
  const definitions = variableOf(context, identifier)?.defs ?? [];
  const declared = definitions.find(entry => entry.type === "FunctionName" && entry.node.type === "FunctionDeclaration");
  return declared?.node ?? definitions.map(entry => entry.type === "Variable" ? entry.node.init : undefined).find(isFunction);
}

// The body is the last function argument: Vitest allows a trailing timeout after it.
const callbackOf = (context, call) => call.arguments.toReversed()
  .map(argument => isFunction(argument) ? argument : functionOf(context, argument)).find(callback => callback !== undefined);

function registrar(context, node) {
  const namespace = member(node) && node.object.type === "Identifier";
  const binding = node.type === "Identifier" || namespace ? importOf(context, namespace ? node.object : node) : undefined;
  const name = namespace ? binding?.imported === "*" && node.property.name : binding?.imported;
  return REGISTRARS.get(binding?.source)?.includes(name) ? binding.source : undefined;
}

// The framework a case callee registers with, through chains like `test.concurrent.each(rows)`.
function registrarChain(context, node) {
  if (node.type === "CallExpression" || node.type === "TaggedTemplateExpression") {
    const tag = node.type === "CallExpression" ? node.callee : node.tag;
    return member(tag) && TABLE_MODIFIERS.has(tag.property.name) ? registrarChain(context, tag.object) : undefined;
  }
  if (member(node) && RUNNING_MODIFIERS.has(node.property.name)) return registrarChain(context, node.object);
  return registrar(context, node);
}

// The calls that take `callback` as their body: its parent call, or calls that name it.
function registrations(context, callback) {
  const name = callback.type === "FunctionDeclaration" ? callback.id : callback.parent?.type === "VariableDeclarator" ? callback.parent.id : undefined;
  const sites = name?.type === "Identifier" ? (variableOf(context, name)?.references ?? []).map(reference => reference.identifier.parent) : [callback.parent];
  return sites.filter(call => call?.type === "CallExpression" && callbackOf(context, call) === callback);
}

// A subtest is `.test(...)` on the first parameter of a node:test case's callback.
function subtestContext(context, node) {
  if (node.type !== "Identifier") return false;
  const parameter = variableOf(context, node)?.defs.find(entry => entry.type === "Parameter");
  if (parameter === undefined || parameter.node.params[0] !== parameter.name) return false;
  return registrations(context, parameter.node).some(call => caseFramework(context, call) === "node:test");
}

function caseFramework(context, call) {
  if (caseFrameworks.has(call)) return caseFrameworks.get(call);
  caseFrameworks.set(call, undefined);
  const callee = call.callee;
  const base = member(callee) && RUNNING_MODIFIERS.has(callee.property.name) ? callee.object : callee;
  const framework = registrarChain(context, callee)
    ?? (member(base) && base.property.name === "test" && subtestContext(context, base.object) ? "node:test" : undefined);
  caseFrameworks.set(call, framework);
  return framework;
}

function calleeLinks(node) {
  if (node.type === "Identifier") return [node];
  if (node.type === "CallExpression") return calleeLinks(node.callee);
  const head = member(node) ? calleeLinks(node.object) : undefined;
  return head && [...head, node.property];
}

// A matcher on `expect(value)`, `expect.soft(value)`, `context.expect(value)` or a renamed `expect` import.
function expectMatcher(context, call) {
  let receiver = call.callee;
  while (member(receiver)) receiver = receiver.object;
  if (receiver === call.callee || receiver.type !== "CallExpression") return false;
  const links = calleeLinks(receiver.callee) ?? [];
  return links.some(link => link.name === "expect") || (links[0] !== undefined && importOf(context, links[0])?.imported === "expect");
}

function isAssertion(context, call) {
  const links = calleeLinks(call.callee) ?? [];
  if (links.length === 0 || links.some(link => link.name === "console")) return false;
  if (links.slice(1).some(link => link.name === "assert") || ASSERT_MODULES.has(importOf(context, links[0])?.source)) return true;
  return HELPER_NAME.test(links[0].name) || HELPER_NAME.test(links.at(-1).name) || expectMatcher(context, call);
}

const rule = {
  meta: {
    type: "problem", schema: [allowanceSchema],
    messages: { banned: "Add an assertion to this test.", count: countMessage },
  },
  create(context) {
    const cases = [], assertions = [], references = [], violations = [];
    const visitors = {
      CallExpression(node) {
        if (isAssertion(context, node)) assertions.push(node);
        for (const reference of [node.callee, ...node.arguments]) {
          const helper = functionOf(context, reference);
          if (helper !== undefined) references.push({ node: reference, helper });
        }
        const callback = caseFramework(context, node) === undefined ? undefined : callbackOf(context, node);
        if (callback !== undefined) cases.push({ node, callback });
      },
      "Program:exit"() {
        // A same-file function asserts when its body asserts, or calls or passes one that does.
        const asserting = new Set();
        const reaches = scope => assertions.some(call => inside(scope, call))
          || references.some(reference => asserting.has(reference.helper) && inside(scope, reference.node));
        const helpers = new Set(references.map(reference => reference.helper));
        for (let grew = true; grew;) {
          grew = false;
          for (const helper of helpers) {
            if (asserting.has(helper) || !reaches(helper)) continue;
            asserting.add(helper);
            grew = true;
          }
        }
        for (const { node, callback } of cases) if (!reaches(callback)) violations.push({ node: node.callee, messageId: "banned" });
      },
    };
    return countedVisitors(context, visitors, violations);
  },
};
export default rule;
