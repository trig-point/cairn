import { Linter } from "eslint";
import typescriptEslint from "typescript-eslint";
import { findVariable, unwrap as unwrapSource } from "./source-analysis.mjs";
import { recordGuardCatch } from "../../scripts/guard-catches.mts";

const unwrap = (node, mode) => mode === "test" && ["ChainExpression", "ParenthesizedExpression"].includes(node.type) ? unwrap(node.expression, mode) : unwrapSource(node);

const LAUNCHERS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "fork", "exec", "execSync"]);
const CHILD_PROCESS = new Set(["child_process", "node:child_process"]);
const UTIL = new Set(["util", "node:util"]);
const LAUNCH_LIKE = /\b(?:spawn|spawnSync|execFile|execFileSync|fork|exec|execSync)\s*\(/u;
// Stands for any part of generated source whose value the rule cannot see.
const HOLE = "__cairn_hole__";
const REACH = "child_process is reached other than by a named import of its launchers, so its launches cannot be followed";
const ESCAPES = "the launcher is used other than as a direct call or a promisify, so its options cannot be proved";

const keyName = (property) => {
  if (property.type !== "Property") return undefined;
  if (!property.computed && property.key.type === "Identifier") return property.key.name;
  return property.key.type === "Literal" && typeof property.key.value === "string" ? property.key.value : undefined;
};
const isFunction = (node) => node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";

// An array literal, or a const declared with one, is the arguments list; any other value in its place is the options.
function isArgumentsList(node, scope) {
  const value = unwrap(node);
  if (value.type !== "Identifier") return value.type === "ArrayExpression";
  const definition = findVariable(scope, value.name)?.defs.find((candidate) => candidate.type === "Variable" && candidate.parent.kind === "const");
  const init = definition?.node.init;
  return init !== undefined && init !== null && unwrap(init).type === "ArrayExpression";
}

// Where the options object sits depends on whether the optional arguments array was given.
function optionsArgument(call, api, scope) {
  const [, second] = call.arguments;
  if (api === "exec" || api === "execSync") return isFunction(second) ? undefined : second;
  const rest = call.arguments.slice(1);
  if (isFunction(rest.at(-1))) rest.pop();
  if (rest.length !== 1) return rest[1];
  return isArgumentsList(rest[0], scope) ? undefined : rest[0];
}

// A shared options object is only provable while nothing can change it between its declaration and the launch.
function sharedOptionsProblem(variable, identifier, isLaunchCall) {
  for (const reference of variable.references) {
    if (reference.identifier === identifier || reference.init === true) continue;
    const parent = reference.identifier.parent;
    const argument = parent.type === "CallExpression" && parent.arguments.includes(reference.identifier) && isLaunchCall(parent);
    if (reference.isWrite() || !(argument || (parent.type === "SpreadElement" && parent.parent.type === "ObjectExpression"))) return "the options object is changed or leaves the launch";
  }
  return undefined;
}

function flagProblem(options, scope, isLaunchCall) {
  let object = options === undefined ? undefined : unwrap(options);
  if (object === undefined) return { reason: "no options object", unexpected: false };
  if (object.type === "Identifier") {
    const variable = findVariable(scope, object.name);
    const definition = variable?.defs.find((candidate) => candidate.type === "Variable" && candidate.parent.kind === "const" && candidate.node.id.type === "Identifier");
    if (definition === undefined || definition.node.init === null) return { reason: "options are not a literal object", unexpected: true };
    const shared = sharedOptionsProblem(variable, object, isLaunchCall);
    if (shared !== undefined) return { reason: shared, unexpected: true };
    object = unwrap(definition.node.init);
  }
  if (object.type !== "ObjectExpression") return { reason: "options are not a literal object", unexpected: true };
  const last = object.properties.findLastIndex((property) => keyName(property) === "windowsHide");
  if (last < 0) return { reason: "no windowsHide option", unexpected: false };
  const flag = object.properties[last];
  if (flag.type !== "Property" || flag.value.type !== "Literal" || flag.value.value !== true) return { reason: "windowsHide is not the literal true", unexpected: flag.type !== "Property" || flag.value.type !== "Literal" };
  return object.properties.slice(last + 1).some((property) => property.type === "SpreadElement" || property.computed) ? { reason: "a later spread or computed key can override windowsHide", unexpected: true } : undefined;
}

// PowerShell and C# have no parser here: PowerShell comments are removed and every start info needs CreateNoWindow = $true
// (C# true), never anything else.
function dotNetProblem(text) {
  const code = text.replace(/<#[\s\S]*?#>/gu, "").replace(/#[^\n]*/gu, "");
  if (!code.includes("ProcessStartInfo")) return undefined;
  if (/CreateNoWindow\s*=(?!=)(?!\s*\$?true\b)/iu.test(code)) return "generated .NET launch sets CreateNoWindow to something other than $true";
  return /CreateNoWindow\s*=\s*\$?true\b/iu.test(code) ? undefined : "generated .NET launch lacks CreateNoWindow = $true";
}

// Text built from literals, templates, `+` and joined arrays. A part that is not a literal becomes a hole;
// every node that contributed is added to `parts`.
function staticText(rawNode, parts, mode) {
  const node = unwrap(rawNode, mode);
  if (node.type === "Literal") {
    if (typeof node.value !== "string") return undefined;
    parts.push(node);
    return node.value;
  }
  if (node.type === "TemplateLiteral") {
    parts.push(node);
    return node.quasis.map((quasi) => quasi.value.cooked ?? "").join(HOLE);
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    parts.push(node);
    return (staticText(node.left, parts, mode) ?? HOLE) + (staticText(node.right, parts, mode) ?? HOLE);
  }
  const joined = node.type === "CallExpression" && node.callee.type === "MemberExpression" && !node.callee.computed && node.callee.property.name === "join" && node.callee.object.type === "ArrayExpression";
  if (!joined) return undefined;
  const separator = node.arguments.length === 0 ? "," : staticText(node.arguments[0], parts, mode);
  if (separator === undefined) return undefined;
  parts.push(node, node.callee.object);
  return node.callee.object.elements.map((element) => (element === null || element.type === "SpreadElement" ? HOLE : staticText(element, parts, mode) ?? HOLE)).join(separator);
}

// Generated source uses the same policy as ordinary source, including launch options in Windows mode.
function generatedProblems(text, rule, mode) {
  const reasons = [];
  const dotNet = mode === "windows" ? dotNetProblem(text) : undefined;
  if (dotNet !== undefined) reasons.push({ reason: dotNet, unexpected: false });
  if (!text.includes("child_process") || CHILD_PROCESS.has(text)) return reasons;
  const found = [];
  const messages = new Linter().verify(text, {
    languageOptions: { parser: typescriptEslint.parser, sourceType: "module" },
    plugins: { generated: { rules: { launches: { meta: rule.meta, create: (context) => childProcessVisitors(context, found, rule, mode, false) } } } },
    rules: { "generated/launches": "error" },
  });
  if (messages.some((message) => message.fatal === true)) {
    if (LAUNCH_LIKE.test(text) || text.includes(HOLE)) reasons.push({ reason: "it launches a process but does not parse, so the options cannot be proved", unexpected: true });
    return reasons;
  }
  for (const violation of found) reasons.push({ reason: `${violation.data.api} in it: ${violation.data.reason}`, unexpected: violation.data.unexpected });
  return reasons;
}

export function childProcessVisitors(context, violations, rule, mode = "windows", recordCatches = true) {
  const started = process.hrtime.bigint();
  const sourceCode = context.sourceCode;
  const covered = new Set();
  const launchers = new Map();
  const promisifiers = new Set();
  const opaqueBindings = new Set();
  const report = (node, api, reason, unexpected = true) => {
    if (mode === "test" && reason !== "unit test launch") unexpected = true;
    if (unexpected && recordCatches) recordGuardCatch({ guard: mode === "test" ? "cairn/no-test-child-process" : "cairn/windows-hide-child-process", file: context.filename, line: node.loc.start.line, shape: reason }, started);
    violations.push({ node, messageId: mode === "test" ? (reason === "unit test launch" ? "banned" : "unanalyzable") : "unprovable", data: { api, reason, unexpected } });
  };
  const declared = (node) => sourceCode.getDeclaredVariables(node)[0];
  const isPromisify = (callee) => callee.type === "Identifier" && promisifiers.has(findVariable(sourceCode.getScope(callee), callee.name));
  const inTypePosition = (node) => {
    for (let current = node; current !== undefined && current !== null; current = current.parent) if (current.type === "TSTypeQuery") return true;
    return false;
  };
  const valueReference = (reference) => reference.init !== true && !inTypePosition(reference.identifier)
    && !(reference.isTypeReference === true && reference.isValueReference !== true);
  const bind = (pattern) => {
    if (pattern.type === "Identifier") {
      const variable = findVariable(sourceCode.getScope(pattern), pattern.name);
      if (variable !== undefined) opaqueBindings.add(variable);
    } else if (pattern.type === "ObjectPattern") {
      for (const property of pattern.properties) bind(property.type === "RestElement" ? property.argument : property.value);
    } else if (pattern.type === "ArrayPattern") {
      for (const element of pattern.elements) if (element !== null) bind(element);
    } else if (pattern.type === "AssignmentPattern") bind(pattern.left);
    else if (pattern.type === "RestElement") bind(pattern.argument);
    else if (pattern.type === "MemberExpression") bind(pattern.object);
  };
  // An unsupported reach stays counted when it is stored under another binding, including destructuring.
  const followReach = (node) => {
    if (mode !== "test") return;
    for (let current = node; current.parent !== undefined && current.parent !== null; current = current.parent) {
      const parent = current.parent;
      // Only bind returns another launcher; arguments and launch results end this reach.
      if (parent.type === "NewExpression") return;
      if (parent.type === "CallExpression") {
        if (parent.callee !== current || current.type !== "MemberExpression" || current.computed || current.property.name !== "bind") return;
        continue;
      }
      if (parent.type === "VariableDeclarator" && parent.init === current) { bind(parent.id); return; }
      if (parent.type === "AssignmentExpression") {
        if (parent.right !== current) return;
        bind(parent.left);
      } else if (!["TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression", "AwaitExpression", "ChainExpression",
        "MemberExpression", "ImportExpression", "Property", "ObjectExpression",
        "ArrayExpression", "SpreadElement", "ConditionalExpression", "LogicalExpression", "SequenceExpression"].includes(parent.type)) return;
    }
  };

  const importFrom = (node) => {
    const specifiers = node.importKind === "type" ? [] : node.specifiers.filter((specifier) => specifier.importKind !== "type");
    for (const specifier of specifiers) {
      const imported = specifier.type === "ImportSpecifier" && specifier.imported.type === "Identifier" ? specifier.imported.name : undefined;
      if (CHILD_PROCESS.has(node.source.value)) {
        if (imported !== undefined && LAUNCHERS.has(imported)) launchers.set(declared(specifier), [imported]);
        else if (mode === "test") opaqueBindings.add(declared(specifier));
        else report(specifier, "child_process", REACH);
      } else if (UTIL.has(node.source.value) && imported === "promisify") promisifiers.add(declared(specifier));
    }
  };
  const reexport = (node) => {
    if (node.exportKind !== "type" && node.source !== null && CHILD_PROCESS.has(node.source.value)) report(node, "child_process", REACH);
  };
  // Any other string that names the module is a way in that the rule cannot follow: require, createRequire, getBuiltinModule, import().
  const names = (node) => {
    const value = node.type === "Literal" ? node.value : node.expressions.length === 0 ? node.quasis[0].value.cooked : undefined;
    const specifier = ["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration", "TSLiteralType"].includes(node.parent.type);
    if (typeof value === "string" && CHILD_PROCESS.has(value) && !specifier && !(mode === "test" && inTypePosition(node))) {
      report(node, "child_process", REACH);
      const parent = node.parent;
      const applied = parent.type === "ArrayExpression" && parent.parent.type === "CallExpression"
        && parent.parent.arguments[1] === parent && parent.parent.callee.type === "MemberExpression"
        && !parent.parent.callee.computed && parent.parent.callee.object.type === "Identifier"
        && parent.parent.callee.object.name === "require" && parent.parent.callee.property.name === "apply";
      followReach(applied ? parent.parent : parent.type === "CallExpression" && parent.arguments.includes(node) ? parent : node);
    }
  };
  const generated = (node) => {
    if (covered.has(node)) return;
    const parts = [];
    const text = staticText(node, parts, mode);
    if (text === undefined || parts.length === 0) return;
    for (const part of parts) covered.add(part);
    for (const problem of generatedProblems(text, rule, mode)) report(node, "generated source", problem.reason, problem.unexpected);
  };

  // A launcher binding is used as a direct call, as the argument of a promisify (called or kept in a const), or not safely.
  const useOf = (id) => {
    const parent = id.parent;
    if (parent.type === "CallExpression" && parent.callee === id) return { call: parent };
    if (mode === "test" && parent.type === "MemberExpression" && parent.object === id && !parent.computed
      && ["call", "apply"].includes(parent.property.name) && parent.parent.type === "CallExpression" && parent.parent.callee === parent) return { call: parent.parent };
    if (parent.type !== "CallExpression" || parent.arguments[0] !== id || !isPromisify(parent.callee)) return { escape: id };
    const outer = parent.parent;
    if (outer.type === "CallExpression" && outer.callee === parent) return { call: outer };
    const kept = outer.type === "VariableDeclarator" && outer.init === parent && outer.id.type === "Identifier" && outer.parent.kind === "const";
    return kept ? { alias: declared(outer) } : { escape: parent };
  };
  const classify = () => {
    const calls = [];
    const queue = [...launchers];
    for (const [variable, apis] of queue) {
      for (const reference of variable.references) {
        const id = reference.identifier;
        if (reference.init === true || inTypePosition(id) || (reference.isTypeReference === true && reference.isValueReference !== true)) continue;
        const use = useOf(id);
        if (use.call !== undefined) calls.push([use.call, apis]);
        else if (use.alias !== undefined) queue.push([use.alias, apis]);
        else {
          report(use.escape, apis[0], ESCAPES);
          followReach(id);
        }
      }
    }
    return calls;
  };
  const countOpaqueReferences = () => {
    const counted = new Set();
    for (const variable of opaqueBindings) {
      for (const reference of variable.references) {
        if (!valueReference(reference) || counted.has(reference.identifier)) continue;
        counted.add(reference.identifier);
        const member = reference.identifier.parent;
        const invocation = member.type === "MemberExpression" && member.object === reference.identifier && !member.computed
          && LAUNCHERS.has(member.property.name) ? member.parent : undefined;
        const indirectLaunch = invocation?.type === "MemberExpression" && invocation.object === member && !invocation.computed
          && ["call", "apply"].includes(invocation.property.name) && invocation.parent.type === "CallExpression" && invocation.parent.callee === invocation;
        report(reference.identifier, indirectLaunch ? member.property.name : "child_process", indirectLaunch ? "unit test launch" : REACH, !indirectLaunch);
        followReach(reference.identifier);
      }
    }
  };
  const check = ([call, apis], isLaunchCall) => {
    if (call.arguments.some((argument) => argument.type === "SpreadElement")) return report(call, apis[0], "arguments are spread, so the options position is unknown");
    const scope = sourceCode.getScope(call);
    for (const api of apis) {
      const options = optionsArgument(call, api, scope);
      const holed = sourceCode.getText(call.callee).includes(HOLE) || (options !== undefined && sourceCode.getText(options).includes(HOLE));
      const problem = holed ? { reason: "an interpolated part reaches the callee or the options", unexpected: true } : flagProblem(options, scope, isLaunchCall);
      if (problem !== undefined) return report(call, api, problem.reason, problem.unexpected);
    }
    return undefined;
  };

  return {
    ImportDeclaration: importFrom,
    ExportNamedDeclaration: reexport,
    ExportAllDeclaration: reexport,
    Literal(node) {
      names(node);
      if (typeof node.value === "string") generated(node);
    },
    TemplateLiteral(node) {
      names(node);
      generated(node);
    },
    BinaryExpression: generated,
    CallExpression(node) {
      if (sourceCode.getText(node.callee).includes(HOLE)) report(node, "generated source", "an interpolated part is called");
      generated(node);
    },
    Identifier(node) {
      if (node.name === HOLE && node.parent.type === "ExpressionStatement") report(node, "generated source", "an interpolated part stands for a whole statement");
    },
    "Program:exit"() {
      const calls = classify();
      if (mode === "test") countOpaqueReferences();
      const launchNodes = new Set(calls.map(([call]) => call));
      for (const call of calls) {
        if (mode === "test") report(call[0], call[1][0], "unit test launch", false);
        else check(call, (node) => launchNodes.has(node));
      }
    },
  };
}
