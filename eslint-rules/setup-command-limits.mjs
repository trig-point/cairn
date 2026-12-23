import { builtinRules } from "eslint/use-at-your-own-risk";
import { allowanceSchema, countedVisitors, countMessage } from "./lib/test-shape.mjs";
import { findVariable, unwrap } from "./lib/source-analysis.mjs";

export const setupCommandFiles = [
  "packages/cli/src/setup.ts", "packages/cli/src/setup-*.ts", "packages/cli/src/setup/**/*.ts",
  "packages/cli/src/uninstall.ts", "packages/cli/src/uninstall-*.ts",
  "packages/cli/src/install-host.ts", "packages/cli/src/install-member.ts",
  "packages/cli/src/host-install-*.ts", "packages/cli/src/member-install-*.ts",
  "packages/host-service/src/plane-client.ts",
];

const runners = new Set(["runOutsideCommand", "withOutsideCommands", "captureLoggedToolProcess", "createSetupCommandRunner"]);
const limitSlots = new Set(["timeout", "timeoutms", "timeoutmilliseconds", "timeoutseconds", "limitms", "limitmilliseconds",
  "deadline", "deadlinems", "deadlinemilliseconds", "ceilingms", "ceilingmilliseconds"]);
const unusedVars = builtinRules.get("no-unused-vars");
const functionTypes = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const compactName = (name) => name.toLowerCase().replaceAll("_", "");
const memberName = (node) => node.computed ? node.property.type === "Literal" ? node.property.value : undefined : node.property.name;
const catchCallback = (node) => node?.parent?.type === "CallExpression" && node.parent.arguments[0] === node
  && node.parent.callee.type === "MemberExpression" && memberName(node.parent.callee) === "catch";

export default {
  meta: {
    type: "problem",
    docs: { description: "Require shared command limits and retain caught command failures. Static limit slots, named time constants, timer imports and clock.set/schedule are checked; runtime-built names and indirect callbacks need review." },
    schema: [allowanceSchema],
    hasSuggestions: true,
    messages: {
      ...unusedVars.meta.messages,
      literal: "{{slot}} introduces a literal time limit; use the logged command policy.",
      unanalyzable: "Cannot prove the time limit in {{slot}}; use the logged command policy or a reviewed allowance.",
      dropped: "This command catch has no error parameter; retain the command's cause.",
      count: countMessage,
    },
  },
  create(context) {
    const source = context.sourceCode;
    const violations = [];
    const variableAt = (node) => findVariable(source.getScope(node), node.name);

    function runnerBinding(expression, seen = new Set()) {
      const node = unwrap(expression);
      if (node.type !== "Identifier") return false;
      const variable = variableAt(node);
      if (variable === undefined || seen.has(variable)) return false;
      seen.add(variable);
      return variable.defs.some((definition) => {
        if (definition.type === "ImportBinding") return runners.has(definition.node.imported?.name ?? definition.node.imported?.value);
        if (definition.type === "FunctionName") return runners.has(definition.name.name);
        const initializer = definition.node.init == null ? null : unwrap(definition.node.init);
        return definition.type === "Variable" && definition.parent.kind === "const" && initializer !== null
          && (runnerBinding(initializer, seen) || initializer.type === "CallExpression" && runnerBinding(initializer.callee, seen));
      });
    }

    function containsCommand(node) {
      if (node === null || node === undefined) return false;
      if (node.type === "CallExpression") {
        const callee = unwrap(node.callee);
        if (runnerBinding(callee) || functionTypes.has(callee.type) && containsCommand(callee.body)) return true;
      }
      if (functionTypes.has(node.type)) return false;
      return (source.visitorKeys[node.type] ?? []).some((key) => {
        const children = Array.isArray(node[key]) ? node[key] : [node[key]];
        return children.some((child) => containsCommand(child));
      });
    }

    function limitKind(expression, seen = new Set()) {
      if (expression === undefined || expression === null) return "unanalyzable";
      const node = unwrap(expression);
      if (node.type === "Literal") return typeof node.value === "number" ? "literal" : "other";
      if (node.type === "UnaryExpression") return limitKind(node.argument, seen);
      if (["BinaryExpression", "LogicalExpression"].includes(node.type)) {
        const parts = [limitKind(node.left, new Set(seen)), limitKind(node.right, new Set(seen))];
        return parts.includes("literal") ? "literal" : parts.includes("unanalyzable") ? "unanalyzable" : "other";
      }
      if (node.type === "ConditionalExpression") {
        const parts = [limitKind(node.consequent, new Set(seen)), limitKind(node.alternate, new Set(seen))];
        return parts.includes("literal") ? "literal" : "unanalyzable";
      }
      if (node.type !== "Identifier") return "unanalyzable";
      const variable = variableAt(node);
      if (variable === undefined || seen.has(variable)) return "unanalyzable";
      seen.add(variable);
      if (variable.defs.some(definition => definition.type === "ImportBinding")) return "policy";
      const definition = variable.defs.find(candidate => candidate.type === "Variable" && candidate.parent.kind === "const");
      return definition === undefined ? "unanalyzable" : limitKind(definition.node.init, seen);
    }

    function checkLimit(node, value, slot) {
      const kind = limitKind(value);
      if (kind === "literal" || kind === "unanalyzable") violations.push({ node, messageId: kind, data: { slot } });
    }

    function importedTimerArgument(variable) {
      for (const definition of variable?.defs ?? []) {
        if (definition.type !== "ImportBinding") continue;
        const imported = definition.node.imported?.name ?? definition.node.imported?.value;
        const module = definition.node.parent.source.value;
        if (["setTimeout", "setInterval"].includes(imported) && ["node:timers", "timers", "node:timers/promises", "timers/promises"].includes(module)) {
          return module.endsWith("/promises") ? 0 : 1;
        }
      }
      return undefined;
    }

    function timerArgument(callee) {
      const node = unwrap(callee);
      if (node.type === "Identifier") {
        const variable = variableAt(node);
        if ((variable?.defs.length ?? 0) === 0 && ["setTimeout", "setInterval"].includes(node.name)) return 1;
        return importedTimerArgument(variable);
      }
      if (node.type !== "MemberExpression") return undefined;
      const name = memberName(node);
      if (node.object.type === "Identifier" && node.object.name === "AbortSignal" && name === "timeout"
        && (variableAt(node.object)?.defs.length ?? 0) === 0) return 0;
      const receiver = node.object.type === "Identifier" ? compactName(node.object.name) : "";
      if (["set", "schedule", "setTimeout", "setInterval"].includes(name) && receiver.endsWith("clock")) return 1;
      if (["setTimeout", "setInterval"].includes(name) && ["globalThis", "global", "window"].includes(node.object.name)
        && (variableAt(node.object)?.defs.length ?? 0) === 0) return 1;
      return undefined;
    }

    function namedLimit(name) {
      const words = name.replace(/([a-z])([A-Z])/gu, "$1_$2").toLowerCase().split("_");
      return words.some(word => ["timeout", "deadline", "ceiling"].includes(word))
        || words.includes("limit") && words.some(word => ["ms", "milliseconds", "seconds"].includes(word));
    }

    const coreContext = Object.create(context);
    Object.defineProperties(coreContext, {
      options: { value: [{ caughtErrors: "all", args: "all" }] },
      report: { value: (descriptor) => {
        const variable = descriptor.node.type === "Identifier" ? variableAt(descriptor.node) : undefined;
        if (variable?.defs.some(definition => definition.type === "CatchClause"
          || definition.type === "Parameter" && catchCallback(definition.node))) violations.push(descriptor);
      } },
    });
    const unusedVisitors = unusedVars.create(coreContext);
    return countedVisitors(context, {
      ...unusedVisitors,
      VariableDeclarator(node) {
        if (node.id.type === "Identifier" && node.init !== null && namedLimit(node.id.name)
          && limitKind(node.init) === "literal") checkLimit(node, node.init, node.id.name);
      },
      Property(node) {
        const name = node.computed ? node.key.type === "Literal" ? node.key.value : undefined : node.key.name ?? node.key.value;
        if (typeof name === "string" && limitSlots.has(compactName(name)) && node.parent.type === "ObjectExpression") checkLimit(node, node.value, name);
      },
      TryStatement(node) {
        if (node.handler?.param === null && containsCommand(node.block)) violations.push({ node: node.handler, messageId: "dropped" });
      },
      CallExpression(node) {
        const index = timerArgument(node.callee);
        if (index !== undefined) checkLimit(node, node.arguments[index], source.getText(node.callee));
        if (node.callee.type !== "MemberExpression" || memberName(node.callee) !== "catch") return;
        const callback = node.arguments[0];
        if (callback !== undefined && functionTypes.has(callback.type) && callback.params.length === 0
          && containsCommand(node.callee.object)) violations.push({ node: callback, messageId: "dropped" });
      },
    }, violations);
  },
};
