import { relative, sep } from "node:path";
import { findVariable } from "./lib/source-analysis.mjs";

/**
 * Calls that record a caught error when the error, or a value built from it, reaches one of their arguments.
 * An entry with a dot matches the whole callee path, and a leading `*.` matches any object before the rest.
 * An entry without a dot matches the callee's last name. A trailing `*` makes it a prefix that matches the name
 * itself or the name followed by a capital (`log*` matches `logStoreFailure`, not `logout`); a trailing `+` requires
 * the capital (`on+` matches `onError`, not `on`).
 */
export const APPROVED_SINKS = [
  "console.error",
  "*.stderr.write",
  "process.emitWarning",
  "toast.error",
  "Promise.reject",
  "*.push",
  "*.set",
  "on+",
  "diagnostics",
  "warn",
  "setError",
  "settle",
  "complete",
  "finish",
  "abort",
  "note",
  "print",
  "journal",
  "writeLine",
  "reject*",
  "report*",
  "record*",
  "log*",
  "fail*",
  "refuse*",
  "throw*",
];

const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"]);
const TRANSPARENT = new Set(["TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression", "ChainExpression"]);
const TESTS = new Set(["IfStatement", "ConditionalExpression", "WhileStatement", "DoWhileStatement", "ForStatement", "SwitchCase"]);
const COMPARISONS = new Set(["==", "!=", "===", "!==", "<", ">", "<=", ">=", "instanceof", "in"]);

function calleePath(node) {
  if (TRANSPARENT.has(node.type)) return calleePath(node.expression);
  if (node.type === "Identifier") return [node.name];
  if (node.type === "ThisExpression") return ["this"];
  if (node.type !== "MemberExpression" || node.computed) return undefined;
  const objectPath = calleePath(node.object) ?? ["?"];
  return [...objectPath, node.property.name];
}

/** The APPROVED_SINKS entry this callee matches, or undefined. */
export function sinkEntry(callee) {
  const path = calleePath(callee);
  if (path === undefined) return undefined;
  const joined = path.join(".");
  const last = path.at(-1);
  return APPROVED_SINKS.find((entry) => {
    if (entry.startsWith("*.")) return path.length > 1 && joined.endsWith(entry.slice(1));
    if (entry.includes(".")) return joined === entry;
    if (!entry.endsWith("*") && !entry.endsWith("+")) return last === entry;
    const prefix = entry.slice(0, -1);
    return (entry.endsWith("*") && last === prefix) || (last.startsWith(prefix) && /^[A-Z]/u.test(last.slice(prefix.length)));
  });
}

const within = (node, ancestor) => {
  for (let current = node; current !== null && current !== undefined; current = current.parent) if (current === ancestor) return true;
  return false;
};

/** True when a function boundary sits between `node` and the catch, so a return or throw there is not from the catch's function. */
function insideNestedFunction(node, clause) {
  for (let current = node.parent; current !== null && current !== clause; current = current.parent) if (FUNCTIONS.has(current.type)) return true;
  return false;
}

/** True when `child` sits where its value is only tested, so nothing built from it survives. */
function isTested(parent, child) {
  if (TESTS.has(parent.type)) return parent.test === child;
  if (parent.type === "SwitchStatement") return parent.discriminant === child;
  if (parent.type === "BinaryExpression") return COMPARISONS.has(parent.operator);
  if (parent.type === "UnaryExpression") return parent.operator !== "-" && parent.operator !== "+";
  return parent.type === "LogicalExpression" && parent.operator === "&&" && parent.left === child;
}

/**
 * True when the value at this reference is thrown or returned by the catch's own function, reaches an approved sink,
 * or is kept in a variable or property that outlives the catch. A local built from it is followed the same way.
 */
function referenceKeepsError(sourceCode, reference, clause, seen) {
  let child = reference.identifier;
  for (let current = child.parent; current !== null && current !== clause; child = current, current = current.parent) {
    if (isTested(current, child)) return false;
    if (current.type === "CallExpression" && current.arguments.includes(child) && sinkEntry(current.callee) !== undefined) return true;
    if (current.type === "ReturnStatement" || current.type === "ThrowStatement") return !insideNestedFunction(current, clause);
    if (current.type === "AssignmentExpression" && current.right === child) return assignmentKeepsError(sourceCode, current, clause, seen);
    if (current.type === "VariableDeclarator" && current.init === child && current.id.type === "Identifier") {
      return keepsError(sourceCode, sourceCode.getDeclaredVariables(current)[0], clause, seen);
    }
  }
  return false;
}

/** An assignment keeps the error when its target outlives the catch, or is a local that keeps it. */
function assignmentKeepsError(sourceCode, assignment, clause, seen) {
  if (assignment.left.type !== "Identifier") return true;
  const variable = findVariable(sourceCode.getScope(assignment), assignment.left.name);
  if (variable === undefined || !within(variable.defs[0]?.node, clause)) return true;
  return keepsError(sourceCode, variable, clause, seen);
}

function keepsError(sourceCode, variable, clause, seen) {
  if (variable === undefined || seen.has(variable)) return false;
  seen.add(variable);
  return variable.references.some(reference => reference.isRead() && referenceKeepsError(sourceCode, reference, clause, seen));
}

const isConstant = (node) => node !== null && TRANSPARENT.has(node.type) ? isConstant(node.expression)
  : node === null || node.type === "Literal" || (node.type === "Identifier" && node.name === "undefined")
  || (node.type === "UnaryExpression" && node.operator === "void" && node.argument.type === "Literal");

/** A handler that ignores its parameters and returns nothing or only a literal drops the rejection. */
function isSilentHandler(sourceCode, node) {
  if (node === undefined || (node.type !== "ArrowFunctionExpression" && node.type !== "FunctionExpression")) return false;
  if (sourceCode.getDeclaredVariables(node).some(variable => variable.defs[0]?.type === "Parameter" && variable.references.length > 0)) return false;
  const { body } = node;
  if (body.type !== "BlockStatement") return isConstant(body);
  return body.body.every(statement => statement.type === "ReturnStatement" && isConstant(statement.argument));
}

/** The name of the function or class member that holds `node`, for allowance reasons. */
export function enclosingName(node) {
  for (let current = node.parent; current !== null && current !== undefined; current = current.parent) {
    if (current.type === "FunctionDeclaration" && current.id !== null) return current.id.name;
    if (FUNCTIONS.has(current.type) && current.parent?.type === "VariableDeclarator" && current.parent.id.type === "Identifier") return current.parent.id.name;
    if ((current.type === "MethodDefinition" || current.type === "Property" || current.type === "PropertyDefinition") && !current.computed) {
      const path = calleePath(current.key);
      if (path !== undefined) return path.join(".");
    }
  }
  return "module scope";
}

/** Lines where an `eslint-disable-line` or `eslint-disable-next-line` comment turns this rule off. */
function disabledLines(sourceCode, ruleId) {
  const lines = new Set();
  for (const comment of sourceCode.getAllComments()) {
    const directive = /^\s*eslint-disable-(next-)?line(?:\s+([^]*?))?\s*(?:--[^]*)?$/u.exec(comment.value);
    if (directive === null) continue;
    const rules = (directive[2] ?? "").split(",").map(name => name.trim()).filter(name => name !== "");
    if (rules.length > 0 && !rules.includes(ruleId)) continue;
    lines.add(directive[1] === undefined ? comment.loc.start.line : comment.loc.end.line + 1);
  }
  return lines;
}

export const SHAPES = {
  unbound: "catch without a binding",
  silentHandler: "silent rejection handler",
  unrecorded: "caught error not rethrown, returned or recorded",
};

const rule = {
  meta: {
    type: "problem",
    docs: { description: "Reject a catch that drops the error: no binding, a silent `.catch` handler, or a caught error that is never rethrown, returned or recorded." },
    schema: [{
      type: "object",
      properties: { allowances: { type: "object", additionalProperties: {
        type: "object",
        properties: { count: { type: "integer", minimum: 1 }, reason: { type: "string", minLength: 1 } },
        required: ["count", "reason"],
        additionalProperties: false,
      } } },
      additionalProperties: false,
    }],
    messages: {
      unbound: "This catch has no binding, so the error is dropped; bind it and rethrow it, return it or pass it to an approved sink.",
      silentHandler: "This rejection handler ignores the error; rethrow it, return it or pass it to an approved sink.",
      unrecorded: "`{{name}}` is never rethrown, returned or passed to an approved sink, so the error is dropped.",
      allowanceMismatch: "This file is allowed {{expected}} swallowed errors ({{reason}}) but has {{actual}}; run `node scripts/no-swallowed-error-allowances.mts --write` after removing one, or fix the new one.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const violations = [];
    const add = (node, messageId, data) => violations.push({ node, messageId, data });
    return {
      CatchClause(clause) {
        if (clause.param === null) return add(clause, "unbound");
        const [variable] = sourceCode.getDeclaredVariables(clause);
        if (clause.param.type === "Identifier" && keepsError(sourceCode, variable, clause, new Set())) return undefined;
        return add(clause.param, "unrecorded", { name: clause.param.type === "Identifier" ? clause.param.name : "the caught error" });
      },
      CallExpression(call) {
        const method = calleePath(call.callee)?.at(-1);
        const handler = method === "catch" && call.arguments.length === 1 ? call.arguments[0] : method === "then" && call.arguments.length === 2 ? call.arguments[1] : undefined;
        if (isSilentHandler(sourceCode, handler)) add(handler, "silentHandler");
      },
      "Program:exit"(program) {
        const key = relative(context.cwd, context.filename).split(sep).join("/");
        const entry = context.options[0]?.allowances?.[key];
        const disabled = disabledLines(sourceCode, context.id);
        const counted = violations.filter(violation => !disabled.has(violation.node.loc.start.line));
        if (entry !== undefined && entry.count !== counted.length) {
          context.report({ node: program, messageId: "allowanceMismatch", data: { expected: entry.count, actual: counted.length, reason: entry.reason } });
        }
        // A site under a disable directive is always reported so the directive suppresses it rather than going unused.
        const reported = entry === undefined || counted.length > entry.count ? violations : violations.filter(violation => disabled.has(violation.node.loc.start.line));
        for (const { node, messageId, data } of reported) context.report({ node, messageId, data });
      },
    };
  },
};

export default rule;
