/**
 * Loops: for/of/in/await, while/do; forEach/map/flatMap/reduce; test/it/describe.each/for.
 * Signals: viewport/theme/color/colourScheme bindings or iterables, width/height bindings, width+height objects;
 * const/TS/spread/call arguments (Object keys/values/entries, Array.from), filter/slice/concat/
 * entries/values/keys/sort/toSorted/reverse receivers, new Set arguments.
 * Writes: setViewportSize/emulateMedia; data-theme, dataset.theme, color/colourScheme;
 * newPage/newContext viewport/colorScheme options; direct same-file function/const-arrow
 * helpers one level deep, or named forEach/map callbacks. Limits: setter aliases/bind/destructuring/
 * call/apply, other callbacks/runners, tagged each, dynamic browser imports, unmarked support files,
 * imported data and cross-file helpers.
 */
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { allowanceSchema, countedVisitors, countMessage, fileKey } from "./lib/test-shape.mjs";

const iterationMethods = new Set(["forEach", "map", "flatMap", "reduce"]);
const receiverMethods = new Set([...iterationMethods, "filter", "slice", "concat", "entries", "values", "keys", "sort", "toSorted", "reverse"]);
const statements = new Set(["ForStatement", "ForOfStatement", "ForInStatement", "WhileStatement", "DoWhileStatement"]);
const wrappers = new Set(["TSAsExpression", "TSTypeAssertion", "TSNonNullExpression", "TSSatisfiesExpression", "ChainExpression"]);
const browserModule = /^(?:playwright(?:-core)?|@playwright\/test|puppeteer|(?:@vitest|vitest)\/browser)(?:\/|$)/u;
const layoutName = /viewport|theme|colou?rScheme/iu;

function unwrap(node) {
  while (node && wrappers.has(node.type)) node = node.expression;
  return node;
}

function memberName(node) {
  node = unwrap(node);
  if (node?.type !== "MemberExpression" && node?.type !== "Property") return undefined;
  const property = node.type === "Property" ? node.key : node.property;
  return !node.computed && property.type === "Identifier" ? property.name
    : property.type === "Literal" ? property.value : undefined;
}

function definitionFor(node, context) {
  if (node?.type !== "Identifier") return undefined;
  let scope = context.sourceCode.getScope(node);
  while (scope) {
    const variable = scope.set.get(node.name);
    if (variable) {
      return variable.defs[0];
    }
    scope = scope.upper;
  }
  return undefined;
}

function constantValue(node, context) {
  const definition = definitionFor(unwrap(node), context);
  return definition?.parent?.kind === "const" && definition.node.id.type === "Identifier"
    ? definition.node.init : undefined;
}

function functionValue(node, context) {
  const definition = definitionFor(unwrap(node), context);
  if (definition?.node.type === "FunctionDeclaration") return definition.node;
  const value = unwrap(constantValue(node, context));
  return value?.type === "ArrowFunctionExpression" ? value : undefined;
}

function children(node, context) {
  return (context.sourceCode.visitorKeys[node.type] ?? []).flatMap(key => {
    const value = node[key];
    return Array.isArray(value) ? value.filter(Boolean) : value ? [value] : [];
  });
}

function queryResults(node, context, seen = new Set()) {
  node = unwrap(node);
  if (!node || seen.has(node)) return false;
  seen.add(node);
  const value = constantValue(node, context);
  if (value) return queryResults(value, context, seen);
  if (node.type === "CallExpression") {
    const callee = unwrap(node.callee);
    if (memberName(callee) === "querySelectorAll") return true;
    if (callee?.object?.name === "Array" && memberName(callee) === "from") return queryResults(node.arguments[0], context, seen);
  }
  if (node.type === "SpreadElement") return queryResults(node.argument, context, seen);
  return node.type === "ArrayExpression" && node.elements.length > 0
    && node.elements.every(element => queryResults(element, context, new Set(seen)));
}

function layoutIterable(node, context, seen = new Set()) {
  node = unwrap(node);
  if (!node || seen.has(node) || queryResults(node, context)) return false;
  seen.add(node);
  if (node.type === "Identifier") {
    const value = constantValue(node, context);
    return layoutName.test(node.name) || (value !== undefined && layoutIterable(value, context, seen));
  }
  if (node.type === "ObjectExpression") {
    const keys = node.properties.map(memberName);
    if (keys.includes("width") && keys.includes("height")) return true;
    return node.properties.some(property => layoutIterable(property.value ?? property.argument, context, seen));
  }
  if (node.type === "MemberExpression") return layoutName.test(String(memberName(node)))
    || (memberName(node) === "length" && layoutIterable(node.object, context, seen));
  if (node.type === "CallExpression") {
    const callee = unwrap(node.callee);
    const method = memberName(callee);
    return (receiverMethods.has(method) && layoutIterable(callee.object, context, seen))
      || node.arguments.some(argument => layoutIterable(argument, context, seen));
  }
  if (node.type === "NewExpression" && node.callee.type === "Identifier" && node.callee.name === "Set") {
    return node.arguments.some(argument => layoutIterable(argument, context, seen));
  }
  if (node.type === "ArrayExpression") return node.elements.some(element => layoutIterable(element, context, seen));
  if (node.type === "SpreadElement") return layoutIterable(node.argument, context, seen);
  if (node.type === "VariableDeclaration") return node.declarations.some(declaration => layoutIterable(declaration.init, context, seen));
  if (node.type === "BinaryExpression" || node.type === "LogicalExpression") {
    return layoutIterable(node.left, context, seen) || layoutIterable(node.right, context, seen);
  }
  return false;
}

function parameterized(callee) {
  callee = unwrap(callee);
  if (!["each", "for"].includes(memberName(callee))) return false;
  let target = unwrap(callee.object);
  while (target?.type === "MemberExpression") target = unwrap(target.object);
  return target?.type === "Identifier" && ["test", "it", "describe"].includes(target.name);
}

function loopParts(node) {
  if (statements.has(node.type)) {
    return { bodies: [node.body], bindings: [node.left ?? node.init], sources: node.type === "ForStatement" ? [node.init, node.test, node.update]
      : node.type === "WhileStatement" || node.type === "DoWhileStatement" ? [node.test] : [node.right] };
  }
  if (node.type !== "CallExpression") return undefined;
  const callee = unwrap(node.callee);
  if (callee?.type === "CallExpression" && parameterized(callee.callee)) {
    return { bodies: node.arguments, sources: callee.arguments };
  }
  if (parameterized(callee)) {
    return node.parent?.type === "CallExpression" && node.parent.callee === node ? undefined
      : { bodies: [], sources: node.arguments };
  }
  if (iterationMethods.has(memberName(callee))) return { bodies: node.arguments, sources: [callee.object], resolveCallbacks: ["forEach", "map"].includes(memberName(callee)) };
  return undefined;
}

function layoutBinding(node) {
  if (!node) return false;
  if (node.type === "Identifier") return layoutName.test(node.name) || /^(?:width|height)$/iu.test(node.name);
  if (node.type === "VariableDeclaration") return node.declarations.some(declaration => layoutBinding(declaration.id));
  if (node.type === "ArrayPattern") return node.elements.some(layoutBinding);
  if (node.type === "ObjectPattern") return node.properties.some(property => layoutBinding(property.value ?? property.argument));
  if (node.type === "AssignmentPattern") return layoutBinding(node.left);
  if (node.type === "RestElement") return layoutBinding(node.argument);
  return false;
}

function setter(node) {
  if (node.type === "CallExpression") {
    const method = memberName(node.callee);
    if (["newPage", "newContext"].includes(method)) {
      const options = unwrap(node.arguments[0]);
      return options?.type === "ObjectExpression" && options.properties.some(property => ["viewport", "colorScheme"].includes(memberName(property)));
    }
    return ["setViewportSize", "emulateMedia"].includes(method)
      || (["setAttribute", "setAttributeNS"].includes(method)
        && node.arguments[method === "setAttributeNS" ? 1 : 0]?.value === "data-theme");
  }
  if (node.type !== "AssignmentExpression") return false;
  const target = unwrap(node.left);
  return ["colorScheme", "colourScheme", "data-theme"].includes(memberName(target))
    || (memberName(target) === "theme" && memberName(target.object) === "dataset");
}

function containsSetter(node, context, depth = 0, seen = new Set()) {
  node = unwrap(node);
  if (!node || seen.has(node)) return false;
  seen.add(node);
  if (setter(node)) return true;
  if (node.type === "CallExpression" && depth === 0) {
    const helper = functionValue(node.callee, context);
    if (helper && containsSetter(helper.body, context, 1, seen)) return true;
  }
  return children(node, context).some(child => containsSetter(child, context, depth, seen));
}

const rule = {
  meta: {
    type: "problem",
    schema: [{ ...allowanceSchema, properties: { ...allowanceSchema.properties, layout: { type: "string", minLength: 1 } } }],
    messages: {
      matrix: "Move this {{signal}} loop to the configured layout test.",
      layout: "Configure layout to name one existing apps/web test file.",
      count: countMessage,
    },
  },
  create(context) {
    const violations = [];
    const layout = context.options[0]?.layout;
    const validLayout = typeof layout === "string" && /^apps\/web\/(?:test|tests|src)\//u.test(layout)
      && !layout.split("/").includes("..") && /\.(?:[cm]?[jt]sx?)$/u.test(layout)
      && statSync(resolve(context.cwd, layout), { throwIfNoEntry: false })?.isFile();
    const exempt = validLayout && fileKey(context) === layout;
    let browser = /(?:browser|smoke)[.-]/u.test(fileKey(context));
    function inspect(node) {
      if (!browser || exempt) return;
      const parts = loopParts(node);
      if (!parts) return;
      const callbacks = parts.bodies.map(body => {
        const helper = parts.resolveCallbacks ? functionValue(body, context) : undefined;
        return { callback: helper ?? body, depth: helper ? 1 : 0 };
      });
      const bindings = parts.bindings ?? callbacks.flatMap(({ callback }) => callback.params ?? []);
      const hasSetter = callbacks.some(({ callback, depth }) => containsSetter(callback, context, depth));
      const hasLayoutData = !parts.sources.some(source => queryResults(source, context))
        && (bindings.some(layoutBinding) || parts.sources.some(source => layoutIterable(source, context)));
      if (hasSetter || hasLayoutData) {
        violations.push({ node, messageId: "matrix", data: { signal: hasSetter ? "viewport/theme setter" : "viewport/theme iterable" } });
      }
    }
    return countedVisitors(context, {
      Program(program) {
        if (!validLayout) context.report({ node: program, messageId: "layout" });
        browser ||= program.body.some(statement => statement.type === "ImportDeclaration" && browserModule.test(statement.source.value));
      },
      ForStatement: inspect,
      ForOfStatement: inspect,
      ForInStatement: inspect,
      WhileStatement: inspect,
      DoWhileStatement: inspect,
      CallExpression: inspect,
    }, violations, exempt);
  },
};
export default rule;
