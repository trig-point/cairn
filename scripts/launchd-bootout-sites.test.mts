import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";

// CAI-3130: without polling until launchd reports the job gone, a plist can be deleted or a new job bootstrapped
// while the old job is still loaded. Every launchctl bootout must use one of these functions, each of which waits.
const WAITING_BOOTOUT_SITES = [
  "packages/cli/smoke/member-admit.mts stopAll",
  "packages/host-service/src/launchd.ts bootOut",
  "packages/journeys/support/gateway-supervisor.mts stopLaunchd",
  "packages/journeys/support/install-sidecar-swap.mts bootOutSidecar",
] as const;

// A job removing itself cannot wait for its own exit: its definition is deleted before bootout, so launchd cannot start it again.
const SELF_REMOVAL_BOOTOUT_SITES = [
  "packages/host-service/src/launchd.ts removeSelf",
] as const;

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

function functionName(node: ts.Node): string {
  for (let current: ts.Node | undefined = node; current !== undefined; current = current.parent) {
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) && current.name !== undefined) return current.name.getText();
    if ((ts.isArrowFunction(current) || ts.isFunctionExpression(current)) && ts.isVariableDeclaration(current.parent)) return current.parent.name.getText();
  }
  return "<module>";
}

/** One "<path> <function>" entry per array literal starting with "bootout" that is passed straight to a call: how every launchctl runner here is invoked. */
function bootoutSites(sources: ReadonlyMap<string, string>): string[] {
  const sites: string[] = [];
  for (const [path, text] of sources) {
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        for (const argument of node.arguments) {
          const first = ts.isArrayLiteralExpression(argument) ? argument.elements[0] : undefined;
          if (first !== undefined && ts.isStringLiteralLike(first) && first.text === "bootout") sites.push(`${path} ${functionName(node)}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return sites.sort();
}

function shippedSources(): Map<string, string> {
  const listed = execFileSync("git", ["ls-files", "-z", "--", "packages", "apps"], { cwd: repositoryRoot, encoding: "utf8", windowsHide: true });
  const paths = listed.split("\0").filter((path) => /\.(?:[cm]?ts|[cm]?js)$/u.test(path) && !/(?:^|\/)(?:test|fixtures|node_modules|dist)\//u.test(path) && !/\.(?:test|spec)\.[cm]?[jt]s$/u.test(path));
  return new Map(paths.map((path) => [path, readFileSync(`${repositoryRoot}${path}`, "utf8")]));
}

void test("every launchctl bootout in shipped source sits in exactly one waiting or self-removal function", () => {
  const waiting = new Set<string>(WAITING_BOOTOUT_SITES);
  const selfRemoval = new Set<string>(SELF_REMOVAL_BOOTOUT_SITES);
  assert.deepEqual([...selfRemoval].filter((site) => waiting.has(site)), [], "a bootout site cannot sit in both lists");
  assert.deepEqual(bootoutSites(shippedSources()), [...WAITING_BOOTOUT_SITES, ...SELF_REMOVAL_BOOTOUT_SITES].sort());
});
