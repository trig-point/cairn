import { findVariable, repoPath, resolveSpecifier, TRANSPARENT, unwrap } from "./lib/source-analysis.mjs";

const WORD = /\b(?:powershell|pwsh)(?:\.exe)?\b/iu;
// Stands for a part of a string the rule cannot see, so it never completes the word.
const HOLE = "\u0000";
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
// A PowerShell value interpolated into a new string is counted where it is read; the new string carries it no further.
const PASS = new Set([...TRANSPARENT, "TSTypeAssertion", "ChainExpression", "AwaitExpression", "LogicalExpression", "TSInstantiationExpression"]);
// Parents that read a value and pass nothing on. A value reaching any parent not listed here or in STEPS is refused.
const CONSUMED = new Set(["ExpressionStatement", "IfStatement", "WhileStatement", "DoWhileStatement", "ForStatement", "ForInStatement", "SwitchStatement", "SwitchCase", "UnaryExpression", "UpdateExpression", "ThrowStatement", "ExportSpecifier", "TSTypeQuery", "JSXExpressionContainer"]);
const SOURCES = new Set(["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"]);
const NOT_VALUES = new Set([...SOURCES, "TSLiteralType", "TSImportType", "TSExternalModuleReference"]);

/** Every report for the files this rule linted, for the runner that writes the allowance file. */
export const collected = [];

const within = (inner, outer) => inner.range[0] >= outer.range[0] && inner.range[1] <= outer.range[1];
const nameOf = (node) => (node?.type === "Identifier" ? node.name : node?.type === "Literal" ? String(node.value) : node?.type === "PrivateIdentifier" ? `#${node.name}` : undefined);
// Overload signatures precede the implementation, which owns the parameters and launch sites.
const definitionOf = (variable) => {
  const first = variable?.defs[0];
  return first?.node.type === "TSDeclareFunction"
    ? variable.defs.find((definition) => definition.node.type === "FunctionDeclaration") ?? first
    : first;
};
const enclosing = (node, types) => {
  for (let current = node.parent; current !== null && current !== undefined; current = current.parent) if (types.has(current.type)) return current;
  return undefined;
};
const inType = (node) => {
  for (let current = node; current !== undefined && current !== null; current = current.parent) if (current.type === "TSTypeQuery") return true;
  return false;
};
const patternNames = (pattern) => {
  if (pattern === null) return [];
  if (pattern.type === "Identifier") return [pattern];
  if (pattern.type === "AssignmentPattern") return patternNames(pattern.left);
  if (pattern.type === "RestElement") return patternNames(pattern.argument);
  if (pattern.type === "ArrayPattern") return pattern.elements.flatMap(patternNames);
  if (pattern.type === "ObjectPattern") return pattern.properties.flatMap((property) => patternNames(property.type === "RestElement" ? property : property.value));
  if (pattern.type === "TSParameterProperty") return patternNames(pattern.parameter);
  return [];
};
const functionName = (node) => {
  const fn = enclosing(node, FUNCTIONS);
  if (fn === undefined) return "module scope";
  const holder = fn.parent;
  const name = nameOf(fn.id) ?? (holder.type === "VariableDeclarator" ? nameOf(holder.id) : ["MethodDefinition", "Property", "PropertyDefinition"].includes(holder.type) ? nameOf(holder.key) : undefined);
  return name ?? functionName(fn);
};

// Constant text of a string expression; templates and `+` are folded through const strings. `raw` reads template
// text as written, which is what String.raw returns: cooked text loses the backslash before `pwsh.exe` in a path.
function fold(node, sourceCode, raw, seen = new Set()) {
  const value = unwrap(node);
  if (value.type === "Literal") return typeof value.value === "string" || typeof value.value === "number" ? String(value.value) : undefined;
  if (value.type === "TemplateLiteral") return value.quasis.map((quasi, index) => ((raw ? quasi.value.raw : quasi.value.cooked) ?? "") + (index < value.expressions.length ? fold(value.expressions[index], sourceCode, raw, seen) ?? HOLE : "")).join("");
  if (value.type === "BinaryExpression" && value.operator === "+") return (fold(value.left, sourceCode, raw, seen) ?? HOLE) + (fold(value.right, sourceCode, raw, seen) ?? HOLE);
  if (value.type !== "Identifier" || seen.has(value.name)) return undefined;
  const definition = findVariable(sourceCode.getScope(value), value.name)?.defs.find((candidate) => candidate.type === "Variable" && candidate.parent.kind === "const" && candidate.node.id.type === "Identifier");
  return definition?.node.init ? fold(definition.node.init, sourceCode, raw, new Set([...seen, value.name])) : undefined;
}

const MAX_PATH = 4;
const keyOf = (node, computed) => (computed ? (node.type === "Literal" ? String(node.value) : "*") : nameOf(node) ?? "*");
const CLASSES = new Set(["ClassDeclaration", "ClassExpression"]);

const end = (path) => ({ kind: "end", path });
const keyed = (parent, path) => [keyOf(parent.key, parent.computed), ...path].slice(0, MAX_PATH);
const bind = (parent, node, path, from, target) => (parent[from] === node ? { kind: "bind", node: parent, target: parent[target], path } : end(path));
const call = (parent, node, path) => (parent.callee === node ? { kind: "call", node: parent, path } : { kind: "arg", node: parent, index: parent.arguments.indexOf(node), path });
const toReturn = (parent, node, path) => ({ kind: "return", node: parent, fn: enclosing(parent, FUNCTIONS), path });
const member = (parent, node, path) => {
  if (parent.object !== node) return end(path);
  const key = keyOf(parent.property, parent.computed);
  return path.length > 0 && ![key, "*"].includes(path[0]) && key !== "*" ? { kind: "dropped" } : { next: parent, path: path.slice(1) };
};

/**
 * One step up from `node`: the sink its value reaches, or `{ next, path }` when the parent keeps carrying it. `path`
 * is where in the value the PowerShell part sits ([] is the whole value, "*" any key); reading another member drops it.
 */
const STEPS = {
  ConditionalExpression: (parent, node, path) => (parent.test === node ? end(path) : { next: parent, path }),
  SequenceExpression: (parent, node, path) => (parent.expressions.at(-1) === node ? { next: parent, path } : end(path)),
  TemplateLiteral: (parent, node, path, strings) => (strings ? { next: parent, path } : end(path)),
  BinaryExpression: (parent, node, path, strings) => (strings && parent.operator === "+" ? { next: parent, path } : end(path)),
  MemberExpression: member,
  Property: (parent, node, path) => (parent.value === node && parent.parent.type === "ObjectExpression" ? { next: parent.parent, path: keyed(parent, path) } : end(path)),
  ArrayExpression: (parent, node, path) => ({ next: parent, path: ["*", ...path].slice(0, MAX_PATH) }),
  CallExpression: call,
  NewExpression: call,
  VariableDeclarator: (parent, node, path) => bind(parent, node, path, "init", "id"),
  AssignmentExpression: (parent, node, path) => bind(parent, node, path, "right", "left"),
  AssignmentPattern: (parent, node, path) => bind(parent, node, path, "right", "left"),
  ReturnStatement: toReturn,
  YieldExpression: toReturn,
  ArrowFunctionExpression: (parent, node, path) => (parent.body === node ? { kind: "return", node: parent, fn: parent, path } : end(path)),
  PropertyDefinition: (parent, node, path) => (parent.value === node ? { kind: "store", node: parent, owner: enclosing(parent, CLASSES), path: keyed(parent, path) } : end(path)),
  ExportDefaultDeclaration: (parent) => ({ kind: "refuse", node: parent, why: "a PowerShell value is the default export" }),
  // A spread copies the value into the enclosing object or array, or passes it as arguments.
  SpreadElement: (parent, node, path) => (["ObjectExpression", "ArrayExpression"].includes(parent.parent.type) ? { next: parent.parent, path } : call(parent.parent, parent, path)),
  TaggedTemplateExpression: (parent, node, path) => (parent.quasi === node ? { next: parent, path } : end(path)),
  ForOfStatement: (parent, node, path) => {
    if (parent.right !== node || (path.length > 0 && path[0] !== "*")) return end(path);
    return { kind: "bind", node: parent, target: parent.left.type === "VariableDeclaration" ? parent.left.declarations[0].id : parent.left, path: path.slice(1) };
  },
};

// Where a value goes next. A parameter is also followed into the strings built from it.
function climb(start, startPath, throughStrings = false) {
  let step = { next: start, path: startPath };
  while (step.kind === undefined) {
    const parent = step.next.parent;
    const move = STEPS[parent.type];
    if (move !== undefined) step = move(parent, step.next, step.path, throughStrings);
    else if (PASS.has(parent.type)) step = { next: parent, path: step.path };
    else step = CONSUMED.has(parent.type) ? end(step.path) : { kind: "refuse", node: parent, why: `a PowerShell value reaches a ${parent.type} the rule cannot follow` };
  }
  return step;
}

function analyze(context, options, report) {
  const sourceCode = context.sourceCode;
  const filename = context.filename;
  const file = repoPath(context.cwd, filename);
  const { guarded, internal, barrels, packages } = options;
  const guardedModules = new Set([...Object.keys(guarded), ...Object.keys(barrels)].map((key) => key.split("#")[0]));
  const resolveSource = (specifier) => resolveSpecifier(context.cwd, filename, specifier, packages);
  const moduleScope = sourceCode.scopeManager.globalScope.childScopes.find((scope) => scope.type === "module") ?? sourceCode.scopeManager.globalScope;
  const refuse = (node, why) => report({ node, messageId: "refused", data: { why } });
  const declared = (identifier) => findVariable(sourceCode.getScope(identifier), identifier.name);

  // Each variable maps to the places in its value that hold PowerShell; `results` are where a call's result holds it.
  const tainted = new Map();
  const flowTainted = new Set();
  const stores = [];
  const sites = [];
  const queue = [];
  const taint = (variable, info, byFlow) => {
    if (variable === undefined) return;
    if (byFlow) flowTainted.add(variable);
    const infos = tainted.get(variable) ?? new Map();
    tainted.set(variable, infos);
    const key = JSON.stringify([info.path, info.results, byFlow]);
    if (infos.has(key)) return;
    infos.set(key, { ...info, flow: byFlow });
    queue.push([variable, info]);
  };
  const localFunction = (callee) => {
    const target = unwrap(callee);
    if (FUNCTIONS.has(target.type)) return target;
    const definition = target.type === "Identifier" ? definitionOf(declared(target)) : undefined;
    if (definition?.type === "FunctionName") return definition.node;
    const init = definition?.type === "Variable" ? definition.node.init : null;
    return init !== null && init !== undefined && FUNCTIONS.has(init.type) ? init : undefined;
  };
  const taintFunctionValue = (fn, info) => {
    const holder = fn.parent;
    if (fn.type === "FunctionDeclaration") return taint(sourceCode.getDeclaredVariables(fn)[0], info, true);
    if (["MethodDefinition", "PropertyDefinition"].includes(holder.type)) return taintClass(enclosing(holder, CLASSES), { ...info, results: [[]] });
    return flowValue(fn, info);
  };
  function taintClass(owner, info) {
    if (owner.type === "ClassDeclaration" && owner.id !== null) taint(sourceCode.getDeclaredVariables(owner)[0], info, true);
    else flowValue(owner, info);
  }
  const memberKeys = (member) => (member.type === "MemberExpression" ? [...memberKeys(unwrap(member.object)), keyOf(member.property, member.computed)] : []);
  const rootObject = (member) => (member.type === "MemberExpression" ? rootObject(unwrap(member.object)) : member);
  const bindName = (pattern, path, info, sinkNode) => {
    const variable = declared(pattern);
    stores.push({ node: sinkNode, variable, member: false });
    taint(variable, { ...info, path }, true);
  };
  const bindArray = (pattern, path, info, sinkNode) => {
    for (const element of pattern.elements) {
      if (element?.type === "RestElement") bindPattern(element, path, info, sinkNode);
      else if (element !== null && (path.length === 0 || path[0] === "*")) bindPattern(element, path.slice(1), info, sinkNode);
    }
  };
  const bindObject = (pattern, path, info, sinkNode) => {
    for (const property of pattern.properties) {
      const key = property.type === "RestElement" ? undefined : keyOf(property.key, property.computed);
      if (key === undefined) bindPattern(property, path, info, sinkNode);
      else if (path.length === 0) bindPattern(property.value, [], info, sinkNode);
      else if ([key, "*"].includes(path[0]) || key === "*") bindPattern(property.value, path.slice(1), info, sinkNode);
    }
  };
  // A member write taints the object it writes to; a write to `this` taints the class's instances.
  const bindMember = (pattern, path, info, sinkNode) => {
    const root = rootObject(pattern);
    const stored = [...memberKeys(pattern), ...path].slice(0, MAX_PATH);
    if (root.type === "ThisExpression") return storeOnThis(root, stored, info, sinkNode);
    if (root.type !== "Identifier") return refuse(sinkNode, "a PowerShell value is stored where the rule cannot follow it");
    const variable = declared(root);
    stores.push({ node: sinkNode, variable, member: true });
    return taint(variable, { ...info, path: stored }, true);
  };
  // A value stored on `this` taints the class's instances, and every read of that field in the class is a use.
  const thisStores = [];
  const thisMembers = [];
  function storeOnThis(thisNode, keys, info, sinkNode) {
    const owner = enclosing(thisNode, CLASSES);
    if (owner === undefined) return refuse(sinkNode, "a PowerShell value is stored on `this` outside a class");
    thisStores.push({ owner, keys, info });
    return taintClass(owner, { ...info, path: [], results: [keys] });
  }
  const STORE_METHODS = new Set(["set", "add", "push", "unshift", "splice"]);
  // A value passed to a built-in, or stored into a same-file container, comes back out of that call or container.
  function passOut(sink, info) {
    const callee = unwrap(sink.node.callee);
    const root = rootObject(callee);
    const variable = root.type === "Identifier" ? declared(root) : undefined;
    const container = callee.type === "MemberExpression" && STORE_METHODS.has(keyOf(callee.property, callee.computed));
    const held = { ...info, path: [], results: [[]] };
    // A PowerShell string passed to any other function, such as a path join, comes back in its result.
    if (info.string && !container) return flowValue(sink.node, { ...info, path: [], results: [] });
    if (container && root.type === "ThisExpression") return storeOnThis(root, memberKeys(unwrap(callee.object)), held, sink.node);
    if (container && variable !== undefined && variable.defs.length > 0 && variable.defs[0].type !== "ImportBinding") {
      stores.push({ node: sink.node, variable, member: true });
      return taint(variable, held, true);
    }
    return variable === undefined || variable.defs.length === 0 ? flowValue(sink.node, held) : undefined;
  }
  const binders = {
    Identifier: bindName,
    AssignmentPattern: (pattern, ...rest) => bindPattern(pattern.left, ...rest),
    RestElement: (pattern, ...rest) => bindPattern(pattern.argument, ...rest),
    TSParameterProperty: (pattern, ...rest) => bindPattern(pattern.parameter, ...rest),
    ArrayPattern: bindArray,
    ObjectPattern: bindObject,
    MemberExpression: bindMember,
  };
  function bindPattern(pattern, path, info, sinkNode) {
    const binder = binders[pattern.type];
    if (binder === undefined) return refuse(sinkNode, "a PowerShell value is stored where the rule cannot follow it");
    return binder(pattern, path, info, sinkNode);
  }
  function callResult(sink, info) {
    if (sink.path.length > 0) return;
    const callee = unwrap(sink.node.callee);
    // `.bind` hands back the same function.
    if (callee.type === "MemberExpression" && keyOf(callee.property, callee.computed) === "bind") return flowValue(sink.node, info);
    for (const result of info.results) flowValue(sink.node, { ...info, path: result, results: [] });
  }
  function passArgument(sink, info) {
    const fn = localFunction(sink.node.callee);
    if (fn === undefined) return passOut(sink, info);
    const argument = sink.node.arguments[sink.index];
    const parameter = fn.params[sink.index] ?? (fn.params.at(-1)?.type === "RestElement" ? fn.params.at(-1) : undefined);
    if (argument.type === "SpreadElement" || parameter === undefined) return refuse(argument, "a PowerShell value is passed where the rule cannot map it to a parameter");
    return bindPattern(parameter, sink.path, info, sink.node);
  }
  function handle(sink, info) {
    if (sink.kind === "call") callResult(sink, info);
    else if (sink.kind === "arg") passArgument(sink, info);
    else if (sink.kind === "bind") bindPattern(sink.target, sink.path, info, sink.node);
    else if (sink.kind === "return" && sink.fn !== undefined) taintFunctionValue(sink.fn, { ...info, path: [], results: [sink.path] });
    else if (sink.kind === "store") {
      thisStores.push({ owner: sink.owner, keys: sink.path, info });
      taintClass(sink.owner, { ...info, path: [], results: [sink.path] });
    }
    else if (sink.kind === "refuse") refuse(sink.node, sink.why);
  }
  const flowValue = (node, info) => handle(climb(node, info.path), info);

  // Static PowerShell strings, counted once at the outermost expression.
  const strings = [];
  const isFoldPart = (node) => {
    let current = node;
    while (TRANSPARENT.has(current.parent.type)) current = current.parent;
    const parent = current.parent;
    return (parent.type === "TemplateLiteral" && parent.expressions.includes(current)) || (parent.type === "BinaryExpression" && parent.operator === "+");
  };
  const keyPosition = (node) => ["Property", "MethodDefinition", "PropertyDefinition", "TSPropertySignature", "TSEnumMember"].includes(node.parent.type) && node.parent.key === node && node.parent.computed !== true;
  const candidate = (node) => {
    if (NOT_VALUES.has(node.parent.type) || keyPosition(node) || isFoldPart(node) || inType(node)) return;
    if ([false, true].some((raw) => WORD.test(fold(node, sourceCode, raw) ?? ""))) strings.push(node);
  };

  const split = (path) => (path === "" ? [] : path.split("."));
  const taintEntry = (variable, entry, what) => {
    for (const path of entry.value) taint(variable, { entry, what, path: split(path), results: path === "" ? entry.result.map(split) : [] }, false);
  };
  const importFrom = (node) => {
    if (node.importKind === "type") return;
    const target = resolveSource(node.source.value);
    if (target === undefined && node.source.value.startsWith("@cairn/")) return refuse(node.source, `${node.source.value} does not resolve to a package source file`);
    for (const specifier of node.specifiers) {
      if (specifier.importKind === "type") continue;
      if (specifier.type !== "ImportSpecifier") {
        if (guardedModules.has(target)) refuse(specifier, `${node.source.value} is imported whole, so its PowerShell uses cannot be followed`);
        continue;
      }
      const key = `${target}#${nameOf(specifier.imported)}`;
      const entry = guarded[barrels[key] ?? key];
      if (entry !== undefined) taintEntry(sourceCode.getDeclaredVariables(specifier)[0], entry, nameOf(specifier.imported));
    }
  };
  const exportsSeen = new Set();
  const pins = [];
  const reexport = (node) => {
    if (node.exportKind === "type" || node.source === null) return;
    const target = resolveSource(node.source.value);
    if (target === undefined && node.source.value.startsWith("@cairn/")) return refuse(node.source, `${node.source.value} does not resolve to a package source file`);
    if (node.type === "ExportAllDeclaration") {
      if (guardedModules.has(target)) refuse(node, `export * from ${node.source.value} re-exports PowerShell uses unpinned`);
      return;
    }
    for (const specifier of node.specifiers) {
      if (specifier.exportKind === "type") continue;
      const key = `${target}#${nameOf(specifier.local)}`;
      const origin = barrels[key] ?? key;
      if (guarded[origin] === undefined) continue;
      pin(specifier, origin);
    }
  };
  const pin = (specifier, origin) => {
    const key = `${file}#${nameOf(specifier.exported)}`;
    pins.push({ key, origin });
    if (barrels[key] === origin) exportsSeen.add(key);
    else refuse(specifier, `re-export of ${nameOf(specifier.local)} is not pinned in the allowance file`);
  };
  // `require`, a `createRequire` result, a `.resolve`, or `import x = require()`.
  const requireLike = (call) => {
    const callee = unwrap(call.callee);
    if (callee.type === "CallExpression") return nameOf(unwrap(callee.callee)) === "createRequire";
    if (callee.type === "MemberExpression") return keyOf(callee.property, callee.computed) === "resolve";
    const init = callee.type === "Identifier" ? declared(callee)?.defs[0]?.node.init : undefined;
    return nameOf(callee) === "require" || (init?.type === "CallExpression" && nameOf(unwrap(init.callee)) === "createRequire");
  };
  // A module named to a require or import(); only a destructured `await import()` can be followed.
  const namesGuardedModule = (node) => {
    const value = node.type === "Literal" ? node.value : node.expressions.length === 0 ? node.quasis[0].value.cooked : undefined;
    const dynamic = node.parent.type === "ImportExpression";
    const required = node.parent.type === "TSExternalModuleReference" || (node.parent.type === "CallExpression" && node.parent.arguments[0] === node && requireLike(node.parent));
    if (typeof value !== "string" || !(dynamic || required)) return;
    if (!value.startsWith("@cairn/") && !/^\.\.?\/.*\.(?:[cm]?[jt]s|tsx)$/u.test(value)) return;
    const target = resolveSource(value);
    if (!guardedModules.has(target) || (dynamic && dynamicImport(node.parent, target))) return;
    refuse(node, `"${value}" names a module with PowerShell uses outside a static import`);
  };
  const dynamicImport = (importNode, target) => {
    let pattern;
    const awaited = importNode.parent.type === "ArrayExpression" ? importNode.parent.parent.parent : importNode.parent;
    const declarator = awaited.type === "AwaitExpression" ? awaited.parent : undefined;
    if (declarator?.type !== "VariableDeclarator" || declarator.init !== awaited) return false;
    if (importNode.parent.type === "ArrayExpression") {
      const all = importNode.parent.parent;
      const index = importNode.parent.elements.indexOf(importNode);
      if (all.type !== "CallExpression" || all.parent !== awaited || declarator.id.type !== "ArrayPattern") return false;
      pattern = declarator.id.elements[index];
    } else pattern = declarator.id;
    if (pattern?.type !== "ObjectPattern") return false;
    for (const property of pattern.properties) {
      if (property.type === "RestElement" || property.computed) return false;
      const local = property.value.type === "AssignmentPattern" ? property.value.left : property.value;
      if (local.type !== "Identifier") return false;
      const key = `${target}#${nameOf(property.key)}`;
      const entry = guarded[barrels[key] ?? key];
      if (entry !== undefined) taintEntry(declared(local), entry, nameOf(property.key));
    }
    return true;
  };

  // Top-level bindings and their exported names.
  function exportsOf(program) {
    const exportedNames = new Map();
    const addExport = (variable, name) => exportedNames.set(variable, [...(exportedNames.get(variable) ?? []), name]);
    const topLevel = moduleScope.variables.filter((variable) => ["FunctionName", "ClassName", "Variable"].includes(variable.defs[0]?.type));
    for (const variable of topLevel) {
      const definition = definitionOf(variable);
      const holder = (definition.type === "Variable" ? definition.parent : definition.node).parent.type;
      if (holder === "ExportNamedDeclaration") addExport(variable, variable.name);
      if (holder === "ExportDefaultDeclaration") addExport(variable, "default");
    }
    for (const statement of program.body) {
      if (statement.type === "ExportDefaultDeclaration" && statement.declaration.type === "Identifier") addExport(declared(statement.declaration), "default");
      if (statement.type !== "ExportNamedDeclaration" || statement.source !== null || statement.exportKind === "type") continue;
      for (const specifier of statement.specifiers) if (specifier.exportKind !== "type") addExport(declared(specifier.local), nameOf(specifier.exported));
    }
    return { topLevel, exportedNames };
  }

  const readsPart = (identifier, path) => {
    let node = identifier;
    for (let rest = path; rest.length > 0; rest = rest.slice(1)) {
      while (TRANSPARENT.has(node.parent.type) || node.parent.type === "ChainExpression") node = node.parent;
      if (member(node.parent, node, rest).next === undefined) return false;
      node = node.parent;
    }
    return true;
  };

  const use = (node, path, sink, info) => {
    // A use reads the PowerShell part itself or hands it to another file; carrying a holder object is followed instead.
    const crossFile = sink.kind === "arg" && localFunction(sink.node.callee) === undefined;
    if ((readsPart(node, path) || crossFile) && !sites.some((site) => site.node === node)) sites.push({ node, what: info.what });
    handle(sink, info);
  };
  const readVariable = (variable, info) => {
    for (const reference of variable.references) {
      const identifier = reference.identifier;
      const typeOnly = reference.isTypeReference === true && reference.isValueReference !== true;
      if (reference.init === true || (reference.isWrite() && !reference.isRead()) || typeOnly || inType(identifier) || identifier.parent.type === "ExportSpecifier") continue;
      const sink = climb(identifier, info.path);
      if (sink.kind !== "dropped") use(identifier, info.path, sink, info);
    }
  };
  const readField = ({ owner, keys, info }) => {
    for (const member of thisMembers) {
      const written = member.parent.type === "AssignmentExpression" && member.parent.left === member;
      if (written || enclosing(member, CLASSES) !== owner || keyOf(member.property, member.computed) !== keys[0]) continue;
      const sink = climb(member, keys.slice(1));
      if (sink.kind !== "dropped") use(member, keys.slice(1), sink, { ...info, path: keys.slice(1) });
    }
  };
  // Counts every read of a PowerShell part until no new value is reached.
  function propagate() {
    for (;;) {
      if (queue.length > 0) readVariable(...queue.shift());
      else if (thisStores.length > 0) readField(thisStores.shift());
      else return;
    }
  }

  // A same-file function whose parameter steers a launch is itself a launcher: every call to it counts.
  function taintLaunchingFunctions() {
    const functions = sourceCode.scopeManager.scopes.flatMap((scope) => scope.variables).flatMap((variable) => {
      const definition = definitionOf(variable);
      const fn = definition?.type === "FunctionName" ? definition.node : definition?.type === "Variable" ? definition.node.init : null;
      return fn !== null && FUNCTIONS.has(fn.type) ? [[variable, fn]] : [];
    });
    for (let changed = true; changed;) {
      changed = false;
      parameterMemo.clear();
      for (const [variable, fn] of functions) {
        if (tainted.has(variable) || !sites.some((site) => within(site.node, fn)) || ![...fn.params.keys()].some((index) => parameterLaunch(fn, index) !== undefined)) continue;
        taint(variable, { what: variable.name, path: [], results: [] }, false);
        changed = true;
      }
      propagate();
    }
  }

  // A local re-export of an imported guarded binding needs the same pin as a `from` re-export.
  function checkPins(program) {
    for (const statement of program.body) {
      if (statement.type !== "ExportNamedDeclaration" || statement.source !== null) continue;
      for (const specifier of statement.specifiers) {
        const variable = declared(specifier.local);
        const entry = [...(tainted.get(variable)?.values() ?? [])].find((info) => info.entry !== undefined)?.entry;
        if (variable?.defs[0]?.type === "ImportBinding" && entry !== undefined) pin(specifier, Object.keys(guarded).find((key) => guarded[key] === entry));
      }
    }
    for (const key of Object.keys(barrels)) if (key.startsWith(`${file}#`) && !exportsSeen.has(key)) report({ node: program, messageId: "stale", data: { key } });
  }

  function finish(program) {
    const { topLevel, exportedNames } = exportsOf(program);
    for (const [variable, names] of exportedNames) {
      for (const name of names) if (guarded[`${file}#${name}`] !== undefined) taintEntry(variable, guarded[`${file}#${name}`], name);
    }
    for (const node of strings) {
      sites.push({ node, what: "a PowerShell string" });
      flowValue(node, { what: "a PowerShell string", path: [], results: [], string: true });
    }
    propagate();
    taintLaunchingFunctions();
    checkPins(program);
    const carriers = classify(topLevel, exportedNames, program);
    collected.push({ file, sites: sites.map((site) => ({ what: site.what, where: functionName(site.node) })), carriers, pins });
    // The shared modules are where PowerShell belongs, so only their exports are checked, not their uses.
    return options.shared.includes(file) ? undefined : sites;
  }

  // A top-level binding reaches PowerShell when its declaration holds a counted use or a same-file binding that does.
  function carriersOf(topLevel) {
    const rangeOf = (variable) => definitionOf(variable).node;
    const carrier = new Set(topLevel.filter((variable) => tainted.has(variable) || sites.some((site) => within(site.node, rangeOf(variable)))));
    const pending = [...carrier];
    while (pending.length > 0) {
      for (const reference of pending.pop().references) {
        const holder = inType(reference.identifier) ? undefined : topLevel.find((variable) => within(reference.identifier, rangeOf(variable)));
        if (holder !== undefined && !carrier.has(holder)) {
          carrier.add(holder);
          pending.push(holder);
        }
      }
    }
    return carrier;
  }

  // Why an exported carrier's classification is wrong, or undefined. The shared modules check their own arguments.
  function misclassified(key, proof) {
    const entry = guarded[key];
    if (options.shared.includes(file)) return entry === undefined && internal[key] === undefined ? { messageId: "unclassified" } : undefined;
    if (entry !== undefined) {
      const uncovered = [...proof.value.filter((path) => !covers(entry.value, path)), ...proof.result.filter((path) => !covers(entry.result, path))];
      if (uncovered.length > 0) return { messageId: "unsafeEntry", why: `PowerShell also sits at ${uncovered.map((path) => path || "the whole value").join(", ")}` };
      return entry.arguments === "data" && proof.launches !== undefined ? { messageId: "unsafeEntry", why: `a parameter ${proof.launches}` } : undefined;
    }
    if (internal[key] === undefined) return { messageId: "unclassified" };
    const why = proof.material ? "it hands out a PowerShell value" : proof.launches !== undefined ? `a parameter ${proof.launches}` : proof.stores ? "it stores a PowerShell value where callers can reach it" : undefined;
    return why === undefined ? undefined : { messageId: "notInternal", why };
  }

  function classify(topLevel, exportedNames, program) {
    const results = [];
    for (const variable of carriersOf(topLevel)) {
      for (const name of exportedNames.get(variable) ?? []) {
        const key = `${file}#${name}`;
        const proof = prove(variable);
        results.push({ key, ...proof });
        const problem = misclassified(key, proof);
        if (problem !== undefined) report({ node: definitionOf(variable).node, messageId: problem.messageId, data: { key, why: problem.why } });
      }
    }
    const classified = new Set(results.map((result) => result.key));
    for (const key of [...Object.keys(guarded), ...Object.keys(internal)]) if (key.startsWith(`${file}#`) && !classified.has(key)) report({ node: program, messageId: "stale", data: { key } });
    return results;
  }

  // The functions a caller can reach through a binding: itself, an object literal's methods, or a class's members.
  const callables = (node) => {
    const value = node === null ? null : unwrap(node);
    if (value === null) return [];
    if (FUNCTIONS.has(value.type)) return [value];
    if (value.type === "ObjectExpression") return value.properties.flatMap((property) => (property.type === "Property" ? callables(property.value) : []));
    return CLASSES.has(value.type) ? value.body.body.flatMap((member) => (member.value ? callables(member.value) : [])) : [];
  };
  const covers = (paths, path) => paths.some((prefix) => prefix === "" || path === prefix || path.startsWith(`${prefix}.`));
  // Whether callers of an exported binding can get launch material, steer a launch, or reach a stored PowerShell value.
  function prove(variable) {
    const node = definitionOf(variable).node;
    const outside = (target) => target === undefined || !within(target.defs[0].name, node);
    const stored = stores.some((store) => within(store.node, node) && (outside(store.variable) || (store.member && store.variable?.defs[0]?.type === "Parameter")));
    const functions = callables(node.type === "VariableDeclarator" ? node.init : node);
    let launches;
    for (const fn of functions) {
      for (const index of fn.params.keys()) launches ??= parameterLaunch(fn, index);
    }
    const flows = [...(tainted.get(variable)?.values() ?? [])].filter((info) => info.flow);
    const unique = (paths) => [...new Set(paths.map((path) => path.join(".")))].sort();
    const callable = functions.length > 0;
    const value = callable ? (flows.length > 0 || launches !== undefined || stored ? [""] : []) : unique(flows.map((info) => info.path));
    return { material: flowTainted.has(variable), value, result: unique(flows.flatMap((info) => info.results)), launches, stores: stored };
  }

  const parameterMemo = new Map();
  function parameterLaunch(fn, index) {
    const memoKey = `${fn.range[0]}:${index}`;
    if (parameterMemo.has(memoKey)) return parameterMemo.get(memoKey);
    parameterMemo.set(memoKey, undefined);
    const followed = new Set();
    const pending = [];
    const follow = (identifiers) => {
      for (const identifier of identifiers) {
        const variable = declared(identifier);
        if (variable !== undefined && !followed.has(variable)) { followed.add(variable); pending.push(variable); }
      }
    };
    follow(patternNames(fn.params[index]));
    const step = (node) => {
      if (strings.some((string) => within(node, string))) return "reaches a PowerShell string";
      const sink = climb(node, [], true);
      if (sink.kind === "refuse") return "reaches an expression the rule cannot follow";
      if (sink.kind === "call") return step(sink.node);
      if (sink.kind === "arg") {
        const callee = unwrap(sink.node.callee);
        const root = callee.type === "MemberExpression" ? rootObject(callee) : callee;
        const launcher = [...((root.type === "Identifier" ? tainted.get(declared(root)) : undefined)?.values() ?? [])].find((info) => info.entry?.arguments !== "data");
        if (launcher !== undefined) return `reaches ${launcher.what}`;
        if (sites.some((site) => within(site.node, sink.node) && site.node !== root)) return "reaches a PowerShell launch";
        const local = localFunction(callee);
        const inner = local === undefined || sink.index < 0 || local.params.length === 0 ? undefined : parameterLaunch(local, Math.min(sink.index, local.params.length - 1));
        return inner ?? step(sink.node);
      }
      if (sink.kind === "bind") follow(patternNames(sink.target.type === "MemberExpression" ? rootObject(sink.target) : sink.target));
      return undefined;
    };
    let found;
    while (pending.length > 0 && found === undefined) {
      for (const reference of pending.pop().references) {
        if (reference.init === true || !reference.isRead() || inType(reference.identifier)) continue;
        found ??= step(reference.identifier);
      }
    }
    parameterMemo.set(memoKey, found);
    return found;
  }

  return {
    ImportDeclaration: importFrom,
    ExportNamedDeclaration: reexport,
    ExportAllDeclaration: reexport,
    Literal(node) {
      if (typeof node.value !== "string") return;
      namesGuardedModule(node);
      candidate(node);
    },
    TemplateLiteral(node) {
      namesGuardedModule(node);
      candidate(node);
    },
    BinaryExpression(node) {
      if (node.operator === "+") candidate(node);
    },
    MemberExpression(node) {
      if (node.object.type === "ThisExpression") thisMembers.push(node);
    },
    finish,
  };
}

const entrySchema = (properties) => ({ type: "object", additionalProperties: { type: "object", properties: { ...properties, reason: { type: "string", minLength: 1 } }, required: ["reason", ...Object.keys(properties)], additionalProperties: false } });

const rule = {
  meta: {
    type: "problem",
    docs: { description: "Count every PowerShell start and native-file use per file against a reviewed allowance, and refuse shapes the count cannot follow." },
    schema: [{
      type: "object",
      properties: {
        shared: { type: "array", items: { type: "string" } },
        guarded: entrySchema({ value: { type: "array", items: { type: "string" } }, result: { type: "array", items: { type: "string" } }, arguments: { enum: ["launch", "data"] } }),
        internal: entrySchema({}),
        barrels: { type: "object", additionalProperties: { type: "string" } },
        packages: { type: "object", additionalProperties: { type: "string" } },
        files: entrySchema({ count: { type: "integer", minimum: 1 } }),
      },
      required: ["shared", "guarded", "internal", "barrels", "packages", "files"],
      additionalProperties: false,
    }],
    messages: {
      use: "{{what}} is a PowerShell use in a file with no allowance; go through an already allowed module, or get the operator to allow this file.",
      counted: "{{what}} is one of this file's counted PowerShell uses.",
      allowanceMismatch: "This file is allowed {{expected}} PowerShell uses ({{reason}}) but has {{actual}}; a new use needs the operator's review.",
      allowanceUnused: "This file has a PowerShell allowance but no PowerShell use; remove the entry.",
      refused: "{{why}}; the PowerShell guard cannot follow this, and no allowance can permit it.",
      unclassified: "{{key}} reaches PowerShell and is exported, but is neither guarded nor internal in the allowance file.",
      notInternal: "{{key}} is classified internal, but {{why}}.",
      unsafeEntry: "{{key}} is guarded with a field that is too weak: {{why}}.",
      stale: "{{key}} is in the allowance file but this file no longer has it; remove the entry.",
    },
  },
  create(context) {
    const options = context.options[0];
    const handlers = analyze(context, options, (problem) => context.report(problem));
    const { finish, ...visitors } = handlers;
    return {
      ...visitors,
      "Program:exit"(program) {
        const sites = finish(program);
        if (sites === undefined) return;
        const entry = options.files[repoPath(context.cwd, context.filename)];
        const each = (messageId) => sites.forEach((site) => context.report({ node: site.node, messageId, data: { what: site.what } }));
        if (entry === undefined) each("use");
        else if (sites.length === 0) context.report({ node: program, messageId: "allowanceUnused" });
        else if (entry.count !== sites.length) {
          context.report({ node: program, messageId: "allowanceMismatch", data: { expected: entry.count, actual: sites.length, reason: entry.reason } });
          each("counted");
        }
      },
    };
  },
};

export default rule;
