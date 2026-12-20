import { TRANSPARENT, findVariable } from "./lib/source-analysis.mjs";

const WRITES = new Set(["write", "end"]);
const LISTENERS = new Set(["on", "once", "addListener", "prependListener", "prependOnceListener"]);
const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"]);
const CONTAINERS = new Set(["BlockStatement", "StaticBlock", "Program", ...FUNCTIONS]);
const LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement"]);

function unwrap(node) {
  let current = node;
  while (current.type === "ChainExpression" || current.type === "TSTypeAssertion" || TRANSPARENT.has(current.type)) current = current.expression;
  return current;
}

function memberName(member) {
  const { property } = member;
  if (property.type === "Literal") return String(property.value);
  if (member.computed) return undefined;
  return property.type === "PrivateIdentifier" ? `#${property.name}` : property.name;
}

function isProcess(node) {
  const target = unwrap(node);
  return target.type === "Identifier" && target.name === "process";
}

/** The declarator of a variable written exactly once, or undefined when it is reassigned or not a variable. */
function soleDeclarator(variable) {
  const definition = variable?.defs[0];
  if (definition?.type !== "Variable" || variable.references.filter(reference => reference.isWrite()).length > 1) return undefined;
  return definition.node;
}

const isStdio = (node) => node.type === "MemberExpression" && memberName(node) === "stdio" && !isProcess(node.object);

/** The expression whose stdin `node` is (`child` for `child.stdin`, `child.stdio[0]` or a stdin alias), or undefined. */
function stdinOwner(sourceCode, node, seen = new Set()) {
  const target = unwrap(node);
  if (target.type === "MemberExpression") {
    const owner = unwrap(target.object);
    if (memberName(target) === "stdin") return isProcess(owner) ? undefined : owner;
    if (memberName(target) === "0" && isStdio(owner)) return unwrap(owner.object);
    return undefined;
  }
  if (target.type !== "Identifier" || seen.has(target.name)) return undefined;
  seen.add(target.name);
  const declarator = soleDeclarator(findVariable(sourceCode.getScope(target), target.name));
  if (declarator === undefined || declarator.init === null) return undefined;
  const { id, init } = declarator;
  if (id.type === "Identifier") return stdinOwner(sourceCode, init, seen);
  const first = id.type === "ArrayPattern" ? id.elements[0] : undefined;
  if (first?.type === "Identifier" && first.name === target.name && isStdio(unwrap(init))) return unwrap(unwrap(init).object);
  const destructured = id.type === "ObjectPattern" && id.properties.some(property => property.type === "Property"
    && memberName({ computed: property.computed, property: property.key }) === "stdin" && property.value.type === "Identifier" && property.value.name === target.name);
  return destructured && !isProcess(init) ? unwrap(init) : undefined;
}

function enclosing(node, types) {
  let current = node.parent;
  while (current !== null && current !== undefined && !types.has(current.type)) current = current.parent;
  return current ?? undefined;
}

/** `this.<field>` inside a class, keyed by the class and field name. */
function fieldKey(node) {
  const target = unwrap(node);
  if (target.type !== "MemberExpression" || target.object.type !== "ThisExpression") return undefined;
  const owner = enclosing(target, new Set(["ClassBody"]));
  const name = memberName(target);
  return owner === undefined || name === undefined ? undefined : `${String(owner.range[0])}:${name}`;
}

/** The block a listener guards: its function or block, or the branch it sits in when that branch has no braces. */
function guardedRegion(node) {
  let current = node;
  while (current.parent !== null && current.parent !== undefined && !CONTAINERS.has(current.type)) {
    const { parent } = current;
    if (parent.type === "SwitchCase") return parent;
    const branch = ((parent.type === "IfStatement" || parent.type === "ConditionalExpression") && current !== parent.test)
      || (parent.type === "LogicalExpression" && current === parent.right) || (LOOPS.has(parent.type) && current === parent.body);
    if (branch) return current;
    current = parent;
  }
  return current;
}

const contains = (outer, inner) => outer.range[0] <= inner.range[0] && inner.range[1] <= outer.range[1];

const rule = {
  meta: {
    type: "problem",
    docs: { description: "Require an `error` listener on a child process's stdin wherever the code writes to, ends or pipes into it." },
    schema: [],
    messages: {
      missing: "This child stdin {{method}} has no `error` listener on the same child in an enclosing block; a child that exits before reading it crashes the process with an unhandled write EOF or EPIPE.",
      unanalyzable: "Cannot tie this child stdin {{method}} to a variable or `this` field, so its `error` listener cannot be checked; hold the child in a variable or add a reasoned disable.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const writes = [];
    const listeners = [];
    const fieldAliases = new Map();
    const keyOf = (owner) => {
      const field = fieldKey(owner);
      if (field !== undefined) return field;
      if (owner.type !== "Identifier") return undefined;
      const variable = findVariable(sourceCode.getScope(owner), owner.name);
      if (variable === undefined) return undefined;
      const parameter = variable.defs[0]?.type === "Parameter" ? 1 : 0;
      if (variable.references.filter(reference => reference.isWrite()).length + parameter > 1) return undefined;
      const declarator = soleDeclarator(variable);
      const alias = declarator?.id.type === "Identifier" && declarator.init !== null ? fieldKey(declarator.init) : undefined;
      return alias ?? variable;
    };
    return {
      AssignmentExpression(node) {
        const field = fieldKey(node.left);
        const value = unwrap(node.right);
        if (field === undefined || value.type !== "Identifier") return;
        const variable = findVariable(sourceCode.getScope(value), value.name);
        if (variable !== undefined) fieldAliases.set(variable, field);
      },
      CallExpression(node) {
        const callee = unwrap(node.callee);
        if (callee.type !== "MemberExpression") return;
        const method = memberName(callee);
        const target = method === "pipe" ? node.arguments[0] : callee.object;
        const owner = target === undefined ? undefined : stdinOwner(sourceCode, target);
        if (owner === undefined) return;
        if (WRITES.has(method) || method === "pipe") writes.push({ node, method, key: keyOf(owner) });
        else if (LISTENERS.has(method) && node.arguments[0]?.type === "Literal" && node.arguments[0].value === "error") {
          listeners.push({ node, key: keyOf(owner), container: guardedRegion(node), scope: enclosing(node, FUNCTIONS) });
        }
      },
      "Program:exit"() {
        const resolve = (key) => fieldAliases.get(key) ?? key;
        for (const { node, method, key } of writes) {
          if (key === undefined) { context.report({ node, messageId: "unanalyzable", data: { method } }); continue; }
          const scope = enclosing(node, FUNCTIONS);
          // A listener registered later in the same function, for example after an await, does not cover this write.
          const covered = listeners.some(listener => listener.key !== undefined && resolve(listener.key) === resolve(key)
            && (typeof resolve(key) === "string" || (contains(listener.container, node) && (listener.scope !== scope || listener.node.range[1] <= node.range[0]))));
          if (!covered) context.report({ node, messageId: "missing", data: { method } });
        }
      },
    };
  },
};

export default rule;
