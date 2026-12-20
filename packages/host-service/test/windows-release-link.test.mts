import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWindowsTaskServiceManager, recordedProgramArguments, taskProgramProcessId, type ServiceSpec } from "../src/index.ts";
import { quote, runToolProcess, WINDOWS_ADD_TYPE_PRELUDE } from "../src/windows-powershell.ts";
import { releaseLinkLines, windowsPairedLauncher } from "../src/windows-task-startup.ts";
import type { WindowsTaskName } from "../src/windows-task-name.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { answerOf, as, capture, replay, withAnswer } from "./support/windows-task-replay.mts";

const NODE = "C:\\Program Files\\nodejs\\node.exe";
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const RELEASES = "C:\\Profiles\\Ada\\AppData\\Local\\Cairn\\tools\\releases";
const LINK = `${RELEASES}\\current`;
const SHA = "1642a099d9e88e71de51f4706b321219d13b27b2";
const OTHER_SHA = "a226ca4ad0000000000000000000000000000000";
const ENTRY = "\\packages\\connector\\dist\\bin.js";
const CONFIG = "\\packages\\mcp\\dist\\server.mjs";
const LAUNCHER_PATH = "C:\\cairn-host\\state\\launchers\\cairn.connector.ps1";
const LAUNCHER = { pid: 5100, parentPid: 912, executablePath: POWERSHELL, commandLine: `powershell.exe -NoProfile -File "${LAUNCHER_PATH}"` };

/** The task's job as the launcher leaves it: the launcher and one node child with these arguments. */
const reading = (...argumentList: string[]) => ({
  job: "present" as const,
  processes: [LAUNCHER, { pid: 5200, parentPid: 5100, executablePath: NODE, commandLine: `"${NODE}" ${argumentList.map((argument) => `"${argument}"`).join(" ")}` }],
});
const program = (releaseLink?: string) => ({
  launcherPath: LAUNCHER_PATH, program: NODE, arguments: [`${LINK}${ENTRY}`, "--mcp", `${LINK}${CONFIG}`], ...(releaseLink === undefined ? {} : { releaseLink }),
});
const real = (sha: string, rest: string, releases = RELEASES) => `${releases}\\cairn-${sha}${rest}`;

void test("a process running the real release the link named matches, and only through one canonical folder", () => {
  assert.equal(taskProgramProcessId(reading(real(SHA, ENTRY), "--mcp", real(SHA, CONFIG)), program(LINK)), 5200);
  assert.equal(taskProgramProcessId(reading(real(SHA, ENTRY, RELEASES.toUpperCase()), "--mcp", real(SHA, CONFIG)), program(LINK)), 5200);
  const rejected: [string, string[]][] = [
    ["every link argument left literal", [`${LINK}${ENTRY}`, "--mcp", `${LINK}${CONFIG}`]],
    ["one link argument resolved and one left literal", [real(SHA, ENTRY), "--mcp", `${LINK}${CONFIG}`]],
    ["no release link in the spec", [real(SHA, ENTRY), "--mcp", real(SHA, CONFIG)]],
    ["a 39-character sha", [real(SHA.slice(1), ENTRY), "--mcp", real(SHA.slice(1), CONFIG)]],
    ["uppercase hex", [real(SHA.toUpperCase(), ENTRY), "--mcp", real(SHA.toUpperCase(), CONFIG)]],
    ["an extra segment", [real(`${SHA}\\nested\\cairn-${SHA}`, ENTRY), "--mcp", real(`${SHA}\\nested\\cairn-${SHA}`, CONFIG)]],
    ["a different releases folder", [real(SHA, ENTRY, "D:\\elsewhere\\releases"), "--mcp", real(SHA, CONFIG, "D:\\elsewhere\\releases")]],
    ["another user's releases folder of the same length", [real(SHA, ENTRY, RELEASES.replace("Ada", "Bob")), "--mcp", real(SHA, CONFIG, RELEASES.replace("Ada", "Bob"))]],
    ["mixed shas", [real(SHA, ENTRY), "--mcp", real(OTHER_SHA, CONFIG)]],
    ["the rest in another case", [real(SHA, ENTRY.toUpperCase()), "--mcp", real(SHA, CONFIG)]],
    ["a forward slash before the release", [`${RELEASES}/cairn-${SHA}${ENTRY}`, "--mcp", real(SHA, CONFIG)]],
    ["the release folder itself as a link target outside releases", [`C:\\cairn-${SHA}${ENTRY}`, "--mcp", `C:\\cairn-${SHA}${CONFIG}`]],
  ];
  for (const [name, argumentList] of rejected) {
    assert.equal(taskProgramProcessId(reading(...argumentList), program(name === "no release link in the spec" ? undefined : LINK)), undefined, name);
  }
  const lookalike = { ...program(LINK), arguments: [`${LINK}x${ENTRY}`] };
  assert.equal(taskProgramProcessId(reading(real(SHA, `x${ENTRY}`)), lookalike), undefined, "a sibling whose name starts with the link's");
  assert.equal(taskProgramProcessId(reading(`${LINK}x${ENTRY}`), lookalike), 5200, "an argument that only looks like the link stays exact");
  assert.equal(taskProgramProcessId(reading(real(SHA, ""), "--mcp", real(SHA, CONFIG)), { ...program(LINK), arguments: [LINK, "--mcp", `${LINK}${CONFIG}`] }), 5200, "the link itself");
});

const WORK = (() => {
  const task = answerOf(capture("register-registered")).task as Readonly<{ actions: readonly string[] }>;
  const directory = /-File "(.+)\\launchers\\cairn-lane-smoke-cai-2041\.ps1"/u.exec(task.actions[0] ?? "")?.[1];
  assert.ok(directory !== undefined, "the registration capture names its launcher");
  return directory;
})();

function spec(overrides: Partial<ServiceSpec> = {}): ServiceSpec {
  return {
    target: { kind: "windows-task", taskName: "cairn-lane-smoke-cai-2041" }, program: "C:\\Windows\\System32\\cmd.exe",
    arguments: ["/c", `${LINK}${ENTRY}`], workingDirectory: WORK, environment: {}, agentCommands: ["cmd"], run: { kind: "always" },
    logPath: `${WORK}\\service.log`, ...overrides,
  };
}

async function launcherFor(service: ServiceSpec, work = WORK): Promise<string> {
  const tool = replay(capture("resolve-cli-found"), as(withAnswer(capture("replace-read"), (answer) => {
    Object.assign(answer, { status: "rendered", definition: "scheduler fields" });
  }), "render"));
  const rendered = await createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: `${work}\\launchers`, runTool: tool.runTool }).render(service);
  assert.equal(rendered.status, "rendered", JSON.stringify(rendered));
  const launcher = rendered.status === "rendered" ? rendered.definitions.find((definition) => definition.path.endsWith(".ps1")) : undefined;
  assert.ok(launcher !== undefined);
  return launcher.text;
}

void test("a launcher with a release link resolves it once before the loop and runs the real folder", async () => {
  const text = await launcherFor(spec({ releaseLink: LINK }));
  const lines = text.split("\r\n");
  const programArguments = lines.findIndex((line) => line.startsWith("$programArguments = @("));
  const resolution = lines.findIndex((line) => line.startsWith("$releaseLink = "));
  const loop = lines.indexOf("while ($true) {");
  assert.ok(programArguments >= 0 && programArguments < resolution && resolution < loop, "the literal arguments, then the resolution, then the loop");
  assert.equal(lines[programArguments], `$programArguments = @('/c', '${LINK}${ENTRY}')`);
  assert.deepEqual(recordedProgramArguments([{ path: "launcher.ps1", text }], "windows-task"), ["/c", `${LINK}${ENTRY}`]);
  const loopText = lines.slice(loop).join("\n");
  assert.match(loopText, /& \$program @runArguments 2>&1/u);
  assert.doesNotMatch(loopText, /@programArguments|CairnReleaseLink/u);
  const failure = lines.slice(resolution, loop).join("\n");
  assert.match(failure, /release link is not a release folder, so the program was not started[^\n]*\n {2}exit 1\n\}/u);
});

void test("launchers without a release link match the direct-launch fixtures", async () => {
  const base = JSON.parse(readFileSync(new URL("./fixtures/windows-release-link/base-launchers.json", import.meta.url), "utf8")) as Record<string, unknown>;
  const work = "C:\\Profiles\\Ada\\work";
  const logged = spec({ workingDirectory: work, logPath: `${work}\\service.log` });
  const unlogged: ServiceSpec = Object.fromEntries(Object.entries(logged).filter(([key]) => key !== "logPath")) as ServiceSpec;
  const accepted = { binary: { path: "C:\\Tools\\agy.exe", id: "00000001/0000000000000001" }, launcher: { path: "C:\\Tools\\agy-launcher.exe", id: "00000001/0000000000000002" } };
  const paired = (service: ServiceSpec) => windowsPairedLauncher("cairn.connector" as WindowsTaskName, LAUNCHER_PATH,
    { ...service, antigravityPaths: { binary: "C:\\Tools\\agy.exe", launcher: "C:\\Tools\\agy-launcher.exe" } }, ["C:\\Tools"], accepted);
  // The embedded job type is gzip, whose header byte 9 names the OS that compressed it; only that byte may differ.
  const withoutGzipOs = (text: unknown) => {
    assert.equal(typeof text, "string");
    const launcher = String(text);
    const blobs = launcher.match(/H4sI[A-Za-z0-9+/=]+/gu) ?? [];
    assert.equal(blobs.length, 1, "one embedded gzip blob");
    const blob = blobs[0] ?? "";
    return launcher.replace(blob, () => { const bytes = Buffer.from(blob, "base64"); bytes[9] = 0; return bytes.toString("base64"); });
  };
  assert.equal(withoutGzipOs(await launcherFor(logged, work)), withoutGzipOs(base.plainLogged));
  assert.equal(withoutGzipOs(await launcherFor(unlogged, work)), withoutGzipOs(base.plainUnlogged));
  assert.deepEqual(paired(logged), base.pairedLogged);
  assert.deepEqual(paired(unlogged), base.pairedUnlogged);
});

void test("a release link must be a normalized absolute Windows path", async () => {
  for (const releaseLink of ["releases\\current", "/opt/cairn/current", "C:\\releases\\cur\u0007rent", "C:\\releases\\current\\", "C:\\",
    "C:\\releases\\.\\current", "C:\\releases\\old\\..\\current", "C:\\releases\\\\current", "C:/releases/current"]) {
    const tool = replay();
    const rendered = await createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: `${WORK}\\launchers`, runTool: tool.runTool }).render(spec({ releaseLink }));
    assert.equal(rendered.status, "refused", releaseLink);
    assert.match(JSON.stringify(rendered), /releaseLink must be a normalized absolute Windows path/u, releaseLink);
  }
});

void test("the paired launcher passes the resolved arguments to its child only when the spec has a release link", () => {
  const accepted = { binary: { path: "C:\\Tools\\agy.exe", id: "00000001/0000000000000001" }, launcher: { path: "C:\\Tools\\agy-launcher.exe", id: "00000001/0000000000000002" } };
  const paired = { ...spec(), antigravityPaths: { binary: "C:\\Tools\\agy.exe", launcher: "C:\\Tools\\agy-launcher.exe" } };
  const start = (service: ServiceSpec) => windowsPairedLauncher("cairn.connector" as WindowsTaskName, LAUNCHER_PATH, service, [], accepted).spawn.find((line) => line.includes("[CairnServiceChild]::Start("));
  assert.match(start({ ...paired, releaseLink: LINK }) ?? "", /Start\(\$program, \$childArguments, \$cwd/u);
  assert.match(start(paired) ?? "", /Start\(\$program, '\/c .+bin\.js', \$cwd/u);
});

const windowsOnly = { skip: process.platform === "win32" ? false : "junctions and Windows PowerShell exist only on Windows", timeout: HOST_SERVICE_TEST_HANG_CEILING_MS };

/** The link with a soft hyphen inside its last name, which a culture-aware compare ignores and an ordinal one does not. */
const softHyphen = (link: string) => link.replace(/current$/u, "cur­rent");

/** Runs the rendered resolution block in Windows PowerShell 5.1 against a scratch releases folder. */
async function resolveInPowerShell(root: string, link: string): Promise<Readonly<{ exitCode: number; stdout: string }>> {
  const script = [
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    WINDOWS_ADD_TYPE_PRELUDE,
    `$programArguments = @(${[`${link}${ENTRY}`, "--name", "two words", `${link}x`, softHyphen(link)].map(quote).join(", ")})`,
    ...releaseLinkLines("cairn.connector" as WindowsTaskName, link, (text) => `  [Console]::Out.WriteLine(${text})`),
    "[Console]::Out.WriteLine('RESULT ' + (ConvertTo-Json -Compress @{ release = $release; run = $runArguments; child = $childArguments }))",
  ].join("\r\n");
  const path = join(root, `resolve-${randomUUID()}.ps1`);
  writeFileSync(path, `\uFEFF${script}`);
  const result = await runToolProcess(POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path]);
  return { exitCode: result.exitCode, stdout: result.stdout };
}

void test("Windows PowerShell 5.1 resolves a canonical release link and refuses every other shape before the program starts", windowsOnly, async (context) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-release-link-ps-")));
  context.after(() => { rmSync(root, { recursive: true, force: true }); });
  const releases = join(root, "releases");
  const release = join(releases, `cairn-${SHA}`);
  mkdirSync(release, { recursive: true });
  const link = join(releases, "current");
  symlinkSync(release, link, "junction");
  const resolved = await resolveInPowerShell(root, link);
  assert.equal(resolved.exitCode, 0, resolved.stdout);
  const result = JSON.parse(/^RESULT (.+)$/mu.exec(resolved.stdout)?.[1] ?? "{}") as { release?: string; run?: string[]; child?: string };
  assert.deepEqual(result, {
    release, run: [`${release}${ENTRY}`, "--name", "two words", `${link}x`, softHyphen(link)],
    child: `${release}${ENTRY} --name "two words" ${link}x ${softHyphen(link)}`,
  });
  assert.notEqual(softHyphen(link), link);

  const refusals: [string, () => string][] = [
    ["no link", () => { rmSync(link); return link; }],
    ["a broken link", () => { const gone = join(releases, `cairn-${OTHER_SHA}`); mkdirSync(gone); symlinkSync(gone, link, "junction"); rmSync(gone, { recursive: true }); return link; }],
    ["uppercase hex", () => { rmSync(link); const upper = join(releases, `cairn-${OTHER_SHA.toUpperCase()}`); mkdirSync(upper); symlinkSync(upper, link, "junction"); return link; }],
    ["a short name", () => { rmSync(link); const short = join(releases, "cairn-short"); mkdirSync(short); symlinkSync(short, link, "junction"); return link; }],
    ["a target outside releases", () => { rmSync(link); const outside = join(root, `cairn-${SHA}`); mkdirSync(outside); symlinkSync(outside, link, "junction"); return link; }],
    ["a linked releases folder", () => {
      const aliased = join(root, "aliased"); symlinkSync(releases, aliased, "junction");
      rmSync(link); symlinkSync(release, link, "junction"); return join(aliased, "current");
    }],
    ["a file named like a release", () => {
      rmSync(link); const file = join(releases, `cairn-${"c".repeat(40)}`); writeFileSync(file, "not a folder"); symlinkSync(file, link, "junction"); return link;
    }],
    ["a chained junction that leaves releases", () => {
      rmSync(link); const outside = join(root, "outside"); mkdirSync(outside);
      const hop = join(releases, `cairn-${"d".repeat(40)}`); symlinkSync(outside, hop, "junction"); symlinkSync(hop, link, "junction"); return link;
    }],
  ];
  for (const [name, arrange] of refusals) {
    const refused = await resolveInPowerShell(root, arrange());
    assert.equal(refused.exitCode, 1, `${name}: ${refused.stdout}`);
    assert.match(refused.stdout, /cairn: cairn\.connector release link is not a release folder, so the program was not started: /u, name);
    assert.doesNotMatch(refused.stdout, /^RESULT /mu, name);
  }
  assert.equal(readdirSync(release).length, 0, "the release folder is untouched");
});
