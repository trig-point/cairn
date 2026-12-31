import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { parseLaneStartArguments, runLaneStartCommand } from "../src/lane-start.ts";
import { runLaneTemplatesCommand } from "../src/lane-templates.ts";

const SAMPLES = {
  "box-a": { agentName: "twill", machine: "machine-a", kind: "claude", folder: "projects", model: "opus", effort: "medium" },
  "dev-box": { machine: "machine-b", kind: "claude", folder: "C:\\work", model: "opus", effort: "medium" },
};
async function makeSandbox(context: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cairn-lane-templates-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment: NodeJS.ProcessEnv = { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const templatesPath = join(dirname(resolveConfigFilePath(environment)), "lane-templates.json");
  await mkdir(dirname(templatesPath), { recursive: true });
  return { environment, templatesPath };
}
async function runCommand(args: readonly string[], environment: NodeJS.ProcessEnv) {
  const output: string[] = [], warnings: string[] = [];
  const code = await runLaneStartCommand(args, { environment, print: (line) => output.push(line), warn: (line) => warnings.push(line) });
  return { code, output, warnings };
}
void test("cairn lane templates prints saved templates, handles empty and help, and rejects extra args", async (context) => {
  const { environment, templatesPath } = await makeSandbox(context);
  await writeFile(templatesPath, JSON.stringify(SAMPLES), "utf8");
  assert.deepEqual(await runCommand(["templates"], environment), { code: 0, warnings: [], output: [
    "box-a  agentName=twill  machine=machine-a  kind=claude  folder=projects  model=opus  effort=medium",
    "dev-box  machine=machine-b  kind=claude  folder=C:\\work  model=opus  effort=medium",
  ] });
  await writeFile(templatesPath, "{}", "utf8");
  assert.deepEqual(await runCommand(["templates"], environment), { code: 0, warnings: [], output: ["No saved lane templates."] });
  const helpOut: string[] = [];
  assert.equal(runLaneTemplatesCommand(["templates", "--help"], { environment, print: (line) => helpOut.push(line), warn: () => undefined }), 0);
  assert.deepEqual(helpOut, ["  cairn lane templates"]);
  assert.equal((await runCommand(["templates", "add"], environment)).code, 2);
});
void test("cairn lane start --template supplies defaults, explicit flags override them, and --brief stays required", async (context) => {
  const { environment, templatesPath } = await makeSandbox(context);
  await writeFile(templatesPath, JSON.stringify(SAMPLES), "utf8");
  assert.deepEqual(parseLaneStartArguments(["start", "quick-lane", "--template", "box-a", "--brief", "brief.md"], environment),
    { name: "quick-lane", nodeId: "machine-a", kind: "claude", workingDirectory: "projects", model: "opus", effort: "medium", oneShot: false, briefPath: "brief.md" });
  assert.deepEqual(parseLaneStartArguments(["start", "quick-lane", "--template", "box-a", "--machine", "machine-b", "--kind", "agy", "--cwd", "C:\\other", "--model", "gemini-2.5", "--effort", "high", "--bypass", "--brief", "brief.md"], environment),
    { name: "quick-lane", nodeId: "machine-b", kind: "gemini", workingDirectory: "C:\\other", model: "gemini-2.5", effort: "high", permissionMode: "bypass", oneShot: false, briefPath: "brief.md" });
  assert.throws(() => parseLaneStartArguments(["start", "quick-lane", "--template", "box-a"], environment), /lane-start-usage/u);
  await writeFile(templatesPath, JSON.stringify({ risky: { machine: "machine-a", kind: "codex", folder: "/dev", model: "gpt-test", effort: "high", bypass: true } }), "utf8");
  assert.equal("permissionMode" in parseLaneStartArguments(["start", "quick-lane", "--template", "risky", "--brief", "brief.md"], environment), false);
});
void test("missing file, unknown id, malformed file, and unknown field refuse with one line naming the path", async (context) => {
  const { environment, templatesPath } = await makeSandbox(context);
  const refuse = async (args: readonly string[], needle: string) => {
    const { code, output, warnings } = await runCommand(args, environment);
    assert.deepEqual({ code, output }, { code: 1, output: [] });
    assert.ok(warnings.length === 1 && warnings[0]?.includes(templatesPath) && warnings[0].includes(needle) && !warnings[0].includes("\n"));
  };
  await refuse(["start", "quick-lane", "--template", "box-a", "--brief", "brief.md"], "not found");
  await writeFile(templatesPath, JSON.stringify(SAMPLES), "utf8");
  await refuse(["start", "quick-lane", "--template", "nope", "--brief", "brief.md"], "nope");
  await writeFile(templatesPath, "{broken", "utf8");
  await refuse(["templates"], "malformed");
  await writeFile(templatesPath, JSON.stringify({ bad: { machine: "machine-a", parent: "lead" } }), "utf8");
  await refuse(["start", "quick-lane", "--template", "bad", "--brief", "brief.md"], 'unknown field "parent"');
});
