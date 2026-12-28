import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import type { WorkflowChangeRequestMessage } from "@cairn/contract";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";
import { runWorkflowChangeCommand } from "../src/workflow-change-command.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS as timeout } from "./support/backup-hang-ceiling.mts";
import { startFakePlane } from "./support/setup-plane.mts";

const workflows = ".github/workflows";

/** A checkout whose origin reads as a GitHub address and is a bare repository on this disk. */
async function checkout(context: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "workflow-change-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const environment: NodeJS.ProcessEnv = { ...windowsChildVariables(process.env), PATH: process.env.PATH, HOME: home,
    XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), GIT_CONFIG_NOSYSTEM: "1", HERDR_PANE_ID: "pane-lane" };
  const root = join(home, "work");
  const origin = join(home, "bare-origin");
  const git = (...args: string[]) => execFileSync("git", args, { env: environment, cwd: home, encoding: "utf8", windowsHide: true });
  const inRoot = (...args: string[]) => git("-C", root, ...args);
  git("init", "--quiet", "--bare", origin);
  git("init", "--quiet", "--initial-branch=agent/work", root);
  const address = `https://${["github", "com"].join(".")}/Acme/Widgets.git`;
  for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.invalid"], ["core.autocrlf", "false"],
    [["remote", "origin", "url"].join("."), address], [`url.${pathToFileURL(origin).href}.insteadOf`, address]]) inRoot("config", key!, value!);
  const put = async (path: string, content: string | Uint8Array) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  };
  await put(`${workflows}/ci.yml`, "on: push\n");
  await put(`${workflows}/old.yml`, "on: pull_request\n");
  await put(`${workflows}/same.yml`, "on: workflow_dispatch\n");
  inRoot("add", "-A");
  inRoot("commit", "--quiet", "-m", "first");
  inRoot("push", "--quiet", "origin", "agent/work");
  return { home, root, environment, put, head: inRoot("rev-parse", "HEAD").trim() };
}

async function member(context: TestContext, environment: NodeJS.ProcessEnv) {
  const requests: WorkflowChangeRequestMessage[] = [];
  const plane = await startFakePlane({ statuses: [], path: "/lane", workflowReplies: message => {
    requests.push(message);
    return [{ type: "workflow-change.result", requestId: message.requestId, result: { kind: "list", changes: [] } }];
  } });
  context.after(plane.close);
  const secret = randomBytes(32).toString("base64url");
  const config = buildInstallConfig({ role: "member", nodeId: "member", environment, uplinkUrl: plane.endpoint.url });
  const configPath = resolveConfigFilePath(environment);
  const credentialPath = config.connector!.uplink.credentialPath;
  await mkdir(dirname(configPath), { recursive: true });
  await mkdir(dirname(credentialPath), { recursive: true });
  await writeFile(configPath, JSON.stringify(config));
  await writeFile(credentialPath, JSON.stringify({ nodeId: "member", secret }), { mode: 0o600 });
  return requests;
}

async function run(environment: NodeJS.ProcessEnv, directory: string, ...args: string[]) {
  const printed: string[] = [];
  const warned: string[] = [];
  const code = await runWorkflowChangeCommand(args, { environment, directory, checkPane: () => Promise.resolve(undefined),
    print: line => { printed.push(line); }, warn: line => { warned.push(line); } });
  return { code, printed, warned: warned.join("\n") };
}

const send = ["send", "--branch", "agent/work", "--title", "Run on tags", "--ticket", "CAI-1"];

void test("send hands in added, changed and deleted files with their exact bytes and says what it read", { timeout }, async context => {
  const { root, environment, put, head } = await checkout(context);
  const changed = "\uFEFFon: push\r\nname: \u200Bci";
  await put(`${workflows}/ci.yml`, changed);
  await put(`${workflows}/new.yml`, "on: release\n");
  await rm(join(root, workflows, "old.yml"));
  await put(".github/actions/setup/action.yml", "name: setup\n");
  const requests = await member(context, environment);

  const sent = await run(environment, root, ...send);
  assert.equal(sent.code, 0, sent.warned);
  assert.deepEqual(requests.map(({ paneId, operation }) => ({ paneId, operation })), [{ paneId: "pane-lane", operation: {
    action: "send", repository: "acme/widgets", branch: "agent/work", head, title: "Run on tags", ticket: "CAI-1",
    files: [
      { path: `${workflows}/ci.yml`, change: "changed", text: changed },
      { path: `${workflows}/new.yml`, change: "added", text: "on: release\n" },
      { path: `${workflows}/old.yml`, change: "deleted" },
    ],
  } }]);
  const said = sent.printed.join("\n");
  for (const part of ["(working tree)", head, `changed ${workflows}/ci.yml`, `added ${workflows}/new.yml`, `deleted ${workflows}/old.yml`,
    "Push any script or action", "Not pushed: .github/actions/setup/action.yml"]) assert.ok(said.includes(part), part);
});

void test("send compares and sends what git would commit under the checkout's line-end rule", { timeout }, async context => {
  const { root, environment, put } = await checkout(context);
  await put(".gitattributes", "* text=auto eol=lf\n");
  await put(`${workflows}/ci.yml`, "on: push\r\n");
  await put(`${workflows}/old.yml`, "on: release\r\n");
  const requests = await member(context, environment);
  const sent = await run(environment, root, ...send);
  assert.equal(sent.code, 0, sent.warned);
  assert.deepEqual(requests.map(({ operation }) => operation.action === "send" && operation.files),
    [[{ path: `${workflows}/old.yml`, change: "changed", text: "on: release\n" }]]);
});

void test("send refuses what it cannot hand in, each with its own message", { timeout }, async context => {
  const { root, environment, put } = await checkout(context);
  const path = `${workflows}/ci.yml`;
  const restore = async () => { await rm(join(root, path)); await put(path, "on: push\n"); };
  const refused = async (message: RegExp) => {
    const outcome = await run(environment, root, ...send);
    assert.equal(outcome.code, 1);
    assert.match(outcome.warned, message);
  };
  await refused(/No file under \.github\/workflows\/ differs/u);
  await put(path, Uint8Array.of(0x6f, 0xff, 0x0a));
  await refused(/ci\.yml: the text is not UTF-8/u);
  await restore();
  // Windows has neither symlinks for a plain account nor an executable bit.
  if (process.platform !== "win32") {
    await rm(join(root, path));
    await symlink("same.yml", join(root, path));
    await refused(/ci\.yml: a symlink cannot be handed in/u);
    await restore();
    await chmod(join(root, path), 0o755);
    await refused(/ci\.yml: a changed file mode cannot be handed in/u);
    await restore();
  }
  await mkdir(join(root, workflows, "nested"));
  execFileSync("git", ["init", "--quiet", join(root, workflows, "nested")], { env: environment, windowsHide: true });
  await refused(/nested: a submodule cannot be handed in/u);
  await rm(join(root, workflows, "nested"), { recursive: true });
  const missing = await run(environment, root, "send", "--branch", "agent/absent", "--title", "x");
  assert.match(missing.warned, /Branch agent\/absent is not pushed/u);
});
