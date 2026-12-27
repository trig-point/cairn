import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const OPENER_FILE = "packages/cli/src/dashboard-browser.ts";
const OPENER_CONSTANTS = new Set(["SETUP_MAC_BROWSER_PROGRAM", "SETUP_WINDOWS_BROWSER_PROGRAM", "SETUP_WINDOWS_BROWSER_ARGUMENT"]);
// Matched against a literal's last path segment, so `/usr/bin/xdg-open` counts too.
const OPENER_PROGRAMS = /^(?:xdg-open|sensible-browser|gnome-open|kde-open|wslview|rundll32(?:\.exe)?|url\.dll,FileProtocolHandler|explorer(?:\.exe)?|osascript)$/i;
// Matched anywhere in a literal's text, so a PowerShell or shell command string counts too.
const OPENER_COMMANDS = /\b(?:Start-Process|osascript)\b/i;
const CMD_PROGRAM = /^cmd(?:\.exe)?$/i;
const START_ARGUMENT = /(?:^|\s)start(?:\s|$)/i;
const EVENT_METHODS = new Set(["on", "once", "off", "addListener", "removeListener", "prependListener", "prependOnceListener", "emit", "addEventListener", "removeEventListener"]);
const SOURCE_FILE = /\.(?:ts|mts|tsx)$/;
const SKIPPED_SOURCE_FILE = /\.(?:test\.[cm]?tsx?|d\.[cm]?ts)$/;

// Parsing every source cost most of this file, so only a text that could hold one of the shapes above is parsed.
const MAY_NAME_OPENER = /open(?:["'`]|\$\{)|-open|osascript|Start-Process|rundll32|url\.dll|explorer|sensible-browser|wslview|SETUP_\w*BROWSER|\bcmd(?:\.exe)?(?:["'`]|\$\{)|\\[ux\r\n]/i;

type OpenerUse = Readonly<{ line: number; name: string; target: string | undefined }>;
type OpenerAllowance = Readonly<{ name: string; count: number; target?: RegExp; reason: string }>;
const ALLOWED_OPENER_USES = new Map<string, OpenerAllowance>([
  ["packages/cli/src/uninstall-after-exit.ts", { name: "cmd.exe", count: 2, reason: "the after-exit helper starts its wait probe with start /b /wait, not a browser" }],
  ["packages/contract/src/config-values.ts", { name: "/usr/bin/osascript", count: 1, reason: "herdr signing runs JavaScript for Automation for keychain checks and file moves" }],
  ["packages/cli/src/setup-handoffs.ts", { name: "/usr/bin/open", count: 1, reason: "openDesktopEditor opens the paste file with open -e, which always starts TextEdit, not a browser" }],
  ["packages/sidecar/src/answer/index.ts",{ name: "open", count: 1, reason: "the view state handed to queuedQuestion, not a launched program" }],
  ["apps/web/src/features/agent/slashCommands.ts", { name: "/open", count: 1, reason: "an agy slash command name in the static picker table, not a launched program" }],
]);

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return name === "node_modules" || name === "dist" || name === "generated" ? [] : sourceFiles(path);
    return SOURCE_FILE.test(name) && !SKIPPED_SOURCE_FILE.test(name) ? [path] : [];
  });
}

function packageSources(): string[] {
  return ["packages", "apps"].flatMap((group) => readdirSync(join(repository, group))
    .map((name) => join(repository, group, name, "src"))
    .filter((path) => { try { return statSync(path).isDirectory(); } catch { return false; } })
    .flatMap(sourceFiles));
}

function repositoryPath(path: string): string {
  return relative(repository, path).split("\\").join("/");
}

function literalText(node: ts.Node): string | undefined {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) ? node.text : undefined;
}

/** The expression a literal stands in for, past parentheses, `as` and `satisfies`; a conditional branch is a state value rather than a program. */
function standIn(node: ts.Node): ts.Node {
  const parent = node.parent;
  return ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent) ? standIn(parent) : node;
}

/** Where an "open" literal is a launched program: a variable's value, or a call argument followed by its arguments. */
function openLaunch(literal: ts.Node): Readonly<{ target: string | undefined }> | undefined {
  const node = standIn(literal);
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent)) return parent.initializer === node ? { target: undefined } : undefined;
  if (!ts.isCallExpression(parent) && !ts.isNewExpression(parent)) return undefined;
  if (ts.isPropertyAccessExpression(parent.expression) && EVENT_METHODS.has(parent.expression.name.text)) return undefined;
  const argumentsList: readonly ts.Expression[] = parent.arguments ?? [];
  const next = argumentsList[argumentsList.indexOf(node as ts.Expression) + 1];
  if (next === undefined || ts.isFunctionLike(next) || (ts.isStringLiteralLike(next) && !next.text.includes(":"))) return undefined;
  const first = ts.isArrayLiteralExpression(next) ? next.elements[0] : next;
  return { target: first === undefined ? undefined : literalText(first) };
}

/** Every place a file names a browser opener program; declaring an opener constant is not a use. */
function openerUses(path: string, text: string): OpenerUse[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const literals: ts.Node[] = [];
  const found: OpenerUse[] = [];
  const at = (node: ts.Node, name: string, target?: string): void => { found.push({ line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, name, target }); };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && OPENER_CONSTANTS.has(node.text) && !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)) at(node, node.text);
    const declaresConstant = ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name) && OPENER_CONSTANTS.has(node.parent.name.text);
    if (literalText(node) !== undefined && !declaresConstant) literals.push(node);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);
  // `cmd` opens a page only through `start`, which may sit in a separate argument array.
  const startArgument = literals.some((literal) => START_ARGUMENT.test(literalText(literal)!));
  for (const literal of literals) {
    const content = literalText(literal)!;
    const program = content.split(/[\\/]/).at(-1)!;
    const command = OPENER_COMMANDS.exec(content);
    const launch = program === "open" ? openLaunch(literal) : undefined;
    if (OPENER_PROGRAMS.test(program) || (program === "open" && program !== content)) at(literal, content);
    else if (command !== null) at(literal, command[0]);
    else if (CMD_PROGRAM.test(program) && startArgument) at(literal, content);
    else if (launch !== undefined) at(literal, content, launch.target);
  }
  return found.sort((left, right) => left.line - right.line);
}

/** A file's opener uses as `file:line:name`, empty when its allowance covers every one; an allowance that no longer matches is reported too. */
function openerOffenders(file: string, text: string): string[] {
  const uses = ALLOWED_OPENER_USES.has(file) || MAY_NAME_OPENER.test(text) ? openerUses(file, text) : [];
  const named = uses.map((use) => `${file}:${use.line}:${use.name}`);
  const allowance = ALLOWED_OPENER_USES.get(file);
  if (allowance === undefined) return named;
  const allowed = uses.length === allowance.count
    && uses.every((use) => use.name === allowance.name && (allowance.target === undefined || allowance.target.test(use.target ?? "")));
  return allowed ? [] : [`${file}: allowed ${allowance.count} ${allowance.name}, saw ${uses.length}`, ...named];
}

await test("CAI-3134 only dashboard-browser.ts names a browser opener program", () => {
  const files = packageSources();
  assert.ok(files.some((path) => repositoryPath(path) === OPENER_FILE), "the scan must reach the opener file");
  assert.ok(files.length > 500, `the scan must cover every package source, saw ${files.length}`);
  const offenders = files.map(repositoryPath).filter((file) => file !== OPENER_FILE).flatMap((file) => openerOffenders(file, readFileSync(join(repository, file), "utf8")));
  assert.deepEqual(offenders, []);
  assert.notDeepEqual(openerUses(OPENER_FILE, readFileSync(join(repository, OPENER_FILE), "utf8")), [], "the opener file must still name its programs");
});

await test("CAI-3134 the opener scan flags each opener shape it covers and leaves event names and state values clean", () => {
  const cases: readonly (readonly [string, string])[] = [
    ['import { SETUP_MAC_BROWSER_PROGRAM } from "x"; run(SETUP_MAC_BROWSER_PROGRAM, [url]);', "SETUP_MAC_BROWSER_PROGRAM"],
    ['spawn("xdg-open", [url]);', "xdg-open"],
    ['execFile("rundll32.exe", ["url.dll,FileProtocolHandler", url]);', "rundll32.exe"],
    ['handoffs.terminal("Open.", "open", [url]);', "open"],
    ['spawn("/usr/bin/open", [url]);', "/usr/bin/open"],
    ['spawn("/usr/bin/xdg-open", [url]);', "/usr/bin/xdg-open"],
    ['spawn("cmd.exe", ["/c", "start", "", url]);', "cmd.exe"],
    ['spawn("cmd", ["/c", "start", "", url]);', "cmd"],
    ['spawn("explorer.exe", [url]);', "explorer.exe"],
    ['spawn("explorer", [url]);', "explorer"],
    ['spawn("powershell.exe", ["-Command", `Start-Process "${url}"`]);', "Start-Process"],
    ['spawn("osascript", ["-e", `open location "${url}"`]);', "osascript"],
    ['spawn("open", args);', "open"],
    ['spawn("open", [...base, url]);', "open"],
    ['const program = "open"; spawn(program, [url]);', "open"],
    ['const program = ("open" as const); spawn(program, [url]);', "open"],
    ['spawn("rundll32.exe", [url]);', "rundll32.exe"],
    ['spawn("wslview", [url]);', "wslview"],
    ['spawn("sensible-browser", [url]);', "sensible-browser"],
    ['spawn(program, ["url.dll,FileProtocolHandler", url]);', "url.dll,FileProtocolHandler"],
    ['spawn(`/usr/bin/open${suffix}`, [url]);', "/usr/bin/open"],
    ['spawn("\\x6fpen", [url]);', "open"],
  ];
  const missed = cases.filter(([text, name]) => !openerUses("case.ts", text).some((use) => use.name === name)).map(([text]) => text);
  assert.deepEqual(missed, []);
  assert.deepEqual(cases.filter(([text]) => !MAY_NAME_OPENER.test(text)), [], "the scan must parse every flagged shape");
  assert.deepEqual(openerUses("config.ts", 'export const SETUP_MAC_BROWSER_PROGRAM = "open"; export const SETUP_WINDOWS_BROWSER_PROGRAM = "rundll32.exe";'), []);
  assert.deepEqual(openerUses("socket.ts", 'socket.on("open", () => undefined); socket.once("open", listener);'), []);
  assert.deepEqual(openerUses("file.ts", 'fs.open(path, "r", callback); await open(path, "r");'), []);
  assert.deepEqual(openerUses("state.ts", 'book.move(leg, "open", "socket opened"); type View = "collapsed" | "open"; const frame = { type: "open" };'), []);
  assert.deepEqual(openerUses("view.ts", 'const state: View = moving ? "opening" : (expanded ? "open" : "closed");'), []);
  assert.deepEqual(openerUses("shell.ts", 'const shells = new Set(["cmd", "powershell"]); run("agent.start");'), []);
});

