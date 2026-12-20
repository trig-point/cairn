import { allowanceSchema, countedVisitors, countMessage } from "./lib/test-shape.mjs";
import { findVariable, unwrap } from "./lib/source-analysis.mjs";
import { recordGuardCatch } from "../scripts/guard-catches.mts";

const scheduling = new Set(["setTimeout", "setInterval"]);
const exempt = new Set(["setImmediate", "clearTimeout", "clearInterval", "clearImmediate"]);
const globalObjects = new Set(["globalThis", "window", "global", "self"]);
const timerModule = (name) => /^(?:node:)?timers(?:\/promises)?$/u.test(name);
const transparent = new Set(["TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression", "ChainExpression", "AwaitExpression"]);

export default {
  meta: {
    type: "problem",
    docs: { description: "Reject timer scheduling in tests. Only static members, const aliases and static destructuring are analyzed; other timer references are unanalyzable. Arbitrarily named sleep helpers from package src or npm and smoke directories are outside detection." },
    schema: [allowanceSchema],
    messages: {
      banned: "{{api}} schedules a timer in test code.",
      unanalyzable: "Cannot analyze timer reach {{api}}: {{reason}}.",
      count: countMessage,
    },
  },
  create(context) {
    const started = process.hrtime.bigint();
    const sourceCode = context.sourceCode;
    const violations = [];
    const recorded = new Map();
    const visited = new Map();
    const variableAt = (node) => findVariable(sourceCode.getScope(node), node.name);
    const isGlobal = (node) => (variableAt(node)?.defs.length ?? 0) === 0;

    function inTypePosition(node) {
      for (let current = node; current !== undefined && current !== null; current = current.parent) {
        if (["TSTypeQuery", "TSLiteralType", "TSImportType"].includes(current.type)) return true;
      }
      return false;
    }

    function constantText(expression, seen = new Set()) {
      const node = unwrap(expression);
      if (node.type === "Literal") return typeof node.value === "string" ? node.value : undefined;
      if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
      if (node.type === "BinaryExpression" && node.operator === "+") {
        const left = constantText(node.left, new Set(seen));
        const right = constantText(node.right, new Set(seen));
        return left === undefined || right === undefined ? undefined : left + right;
      }
      if (node.type !== "Identifier") return undefined;
      const variable = variableAt(node);
      if (variable === undefined || seen.has(variable)) return undefined;
      seen.add(variable);
      const definition = variable.defs.find((candidate) => candidate.type === "Variable" && candidate.parent.kind === "const");
      const initializer = definition?.node.init;
      return initializer === undefined || initializer === null ? undefined : constantText(initializer, seen);
    }

    const memberName = (node) => node.computed ? constantText(node.property) : node.property.name;
    const record = (node, messageId = "unanalyzable", reason = "unsupported use of a scheduling source") => {
      const parent = node.parent;
      const target = parent?.type === "AssignmentExpression" || (parent?.type === "CallExpression" && parent.callee === node) ? parent : node;
      if (recorded.get(target)?.messageId === "banned") return;
      recorded.set(target, { node: target, messageId, data: { api: sourceCode.getText(target), reason } });
    };

    function followVariable(identifier, kind) {
      const variable = variableAt(identifier);
      if (variable === undefined) return;
      for (const reference of variable.references) {
        if (reference.init === true || inTypePosition(reference.identifier)) continue;
        if (reference.isTypeReference === true && reference.isValueReference !== true) continue;
        if (reference.isRead()) follow(reference.identifier, kind);
        if (reference.isWrite()) record(reference.identifier, "unanalyzable", "the timer binding is reassigned");
      }
    }

    function bindOpaque(pattern, kind = "opaque") {
      if (pattern.type === "Identifier") followVariable(pattern, kind);
      else if (pattern.type === "ObjectPattern") {
        for (const property of pattern.properties) bindOpaque(property.type === "RestElement" ? property.argument : property.value, kind);
      } else if (pattern.type === "ArrayPattern") {
        for (const element of pattern.elements) if (element !== null) bindOpaque(element, kind);
      } else if (pattern.type === "AssignmentPattern") bindOpaque(pattern.left, kind);
      else if (pattern.type === "RestElement") bindOpaque(pattern.argument, kind);
      else if (pattern.type === "MemberExpression") bindOpaque(pattern.object, kind);
    }

    function propagate(node, kind = "opaque") {
      for (let current = node; current.parent !== undefined; current = current.parent) {
        const parent = current.parent;
        if (parent.type === "VariableDeclarator" && parent.init === current) { bindOpaque(parent.id, kind); return; }
        if (["AssignmentExpression", "AssignmentPattern"].includes(parent.type) && parent.right === current) { bindOpaque(parent.left, kind); return; }
        if (parent.type === "CallExpression" && parent.callee === current) { follow(current, kind); return; }
        if (![...transparent, "MemberExpression", "ImportExpression", "TSExternalModuleReference", "TSImportEqualsDeclaration", "Property", "ObjectExpression", "ArrayExpression", "SpreadElement", "ConditionalExpression", "LogicalExpression", "SequenceExpression", "CallExpression", "NewExpression"].includes(parent.type)) return;
        if (parent.type === "TSImportEqualsDeclaration") { followVariable(parent.id, kind); return; }
      }
    }

    function escape(node) {
      record(node);
      propagate(node);
    }

    function select(node, name, kind) {
      if (kind === "opaque") { follow(node, kind); return; }
      if (name === undefined) { escape(node); return; }
      if (kind === "global") {
        if (scheduling.has(name)) follow(node, "api");
        else if (globalObjects.has(name)) follow(node, "global");
        else if (name === "scheduler") follow(node, "scheduler");
        else if (name === "Atomics") follow(node, "atomics");
      } else if (kind === "scheduler" || kind === "atomics") {
        if (name === "wait") follow(node, "api");
      } else if (kind === "namespace") {
        if (scheduling.has(name)) follow(node, "opaqueApi");
        else if (name === "scheduler") follow(node, "scheduler");
        else if (!exempt.has(name)) escape(node);
      } else escape(node);
    }

    function bindProperty(property, kind) {
      if (property.type === "Property" && property.value.type === "Identifier") {
        const name = property.computed ? constantText(property.key) : (property.key.name ?? property.key.value);
        if (name === undefined) { record(property); bindOpaque(property.value); }
        else select(property.value, name, kind);
      } else { record(property); bindOpaque(property.type === "RestElement" ? property.argument : property.value); }
    }

    function bind(pattern, kind) {
      if (pattern.type === "Identifier") followVariable(pattern, kind);
      else if (pattern.type === "ObjectPattern" && !["api", "opaqueApi", "helper"].includes(kind)) {
        for (const property of pattern.properties) bindProperty(property, kind);
      } else { record(pattern); bindOpaque(pattern); }
    }

    function followMember(member, kind) {
      if (kind === "helper") return;
      if (!["api", "opaqueApi"].includes(kind)) { select(member, memberName(member), kind); return; }
      const invocation = member.parent;
      if (memberName(member) === "bind" && invocation.type === "CallExpression" && invocation.callee === member) {
        record(invocation);
        propagate(invocation, "opaqueApi");
      } else escape(member);
    }

    function follow(node, kind) {
      if (inTypePosition(node)) return;
      const kinds = visited.get(node) ?? new Set();
      if (kinds.has(kind)) return;
      kinds.add(kind);
      visited.set(node, kinds);
      const parent = node.parent;
      if (transparent.has(parent.type)) follow(parent, kind);
      else if (parent.type === "VariableDeclarator" && parent.init === node && parent.parent.kind === "const" && parent.parent.parent.type !== "ExportNamedDeclaration") bind(parent.id, kind);
      else if (parent.type === "Property" && parent.value === node && parent.parent.type === "ObjectPattern") bind(node, kind);
      else if (parent.type === "MemberExpression" && parent.object === node) followMember(parent, kind);
      else if (parent.type === "CallExpression" && parent.callee === node && ["api", "opaqueApi", "helper", "opaque"].includes(kind)) {
        record(parent, ["api", "helper"].includes(kind) ? "banned" : "unanalyzable");
        if (kind === "opaque") propagate(parent);
      }
      else if (kind !== "helper") escape(node);
    }

    function inspectReference(reference) {
      const identifier = reference.identifier;
      if (!reference.isRead() || inTypePosition(identifier)) return;
      if (reference.isTypeReference === true && reference.isValueReference !== true) return;
      if (isGlobal(identifier)) {
        if (scheduling.has(identifier.name)) follow(identifier, "api");
        else if (globalObjects.has(identifier.name)) {
          const parent = identifier.parent;
          const bindReceiver = parent.type === "CallExpression" && parent.arguments[0] === identifier && parent.callee.type === "MemberExpression" && memberName(parent.callee) === "bind";
          if (!bindReceiver) follow(identifier, "global");
        } else if (identifier.name === "scheduler") follow(identifier, "scheduler");
        else if (identifier.name === "Atomics") follow(identifier, "atomics");
      }
      if (["sleep", "delay"].includes(identifier.name)) follow(identifier, "helper");
    }

    function inspectTimerImport(node) {
      for (const specifier of node.specifiers) {
        if (specifier.importKind === "type") continue;
        if (specifier.type !== "ImportSpecifier") followVariable(specifier.local, "namespace");
        else {
          const name = specifier.imported.name ?? specifier.imported.value;
          if (scheduling.has(name)) followVariable(specifier.local, "api");
          else if (name === "scheduler") followVariable(specifier.local, "scheduler");
          else if (name === "promises" && ["node:timers", "timers"].includes(node.source.value)) followVariable(specifier.local, "namespace");
          else if (!exempt.has(name)) escape(specifier);
        }
      }
    }

    function isCreatedRequire(identifier) {
      const definition = variableAt(identifier)?.defs.find((candidate) => candidate.type === "Variable" && candidate.parent.kind === "const");
      const initializer = definition?.node.init;
      if (initializer?.type !== "CallExpression" || initializer.callee.type !== "Identifier") return false;
      return variableAt(initializer.callee)?.defs.some((factory) => factory.type === "ImportBinding" && factory.node.type === "ImportSpecifier"
        && (factory.node.imported.name ?? factory.node.imported.value) === "createRequire"
        && ["node:module", "module"].includes(factory.node.parent.source.value)) === true;
    }

    function moduleReach(node) {
      if (inTypePosition(node)) return;
      const argumentsToLoader = node.type === "CallExpression" ? node.arguments : [node.type === "ImportExpression" ? node.source : node.expression];
      if (!argumentsToLoader.some((argument) => timerModule(constantText(argument)))) return;
      const shadowedRequire = node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "require" && !isGlobal(node.callee);
      if (shadowedRequire && !isCreatedRequire(node.callee)) return;
      record(node);
      follow(node, "namespace");
    }

    return countedVisitors(context, {
      ImportDeclaration(node) { if (node.importKind !== "type" && timerModule(node.source.value)) inspectTimerImport(node); },
      CallExpression: moduleReach,
      ImportExpression: moduleReach,
      TSExternalModuleReference: moduleReach,
      MemberExpression(node) { if (memberName(node) === "waitForTimeout") follow(node, "api"); },
      ExportNamedDeclaration(node) {
        if (node.exportKind !== "type" && node.source !== null && timerModule(node.source.value)) {
          for (const specifier of node.specifiers) if (specifier.exportKind !== "type" && !exempt.has(specifier.local.name ?? specifier.local.value)) record(specifier);
        }
      },
      ExportAllDeclaration(node) { if (node.exportKind !== "type" && timerModule(node.source.value)) record(node); },
      "Program:exit"() {
        for (const scope of sourceCode.scopeManager.scopes) for (const reference of scope.references) inspectReference(reference);
        for (const violation of recorded.values()) {
          if (violation.messageId === "unanalyzable") recordGuardCatch({ guard: "cairn/no-test-sleep", file: context.filename, line: violation.node.loc.start.line, shape: violation.data.reason }, started);
          violations.push(violation);
        }
      },
    }, violations);
  },
};
