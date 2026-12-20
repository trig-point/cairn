import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  createLaunchdServiceManager,
  createSystemdUserServiceManager,
  createWindowsTaskServiceManager,
  headlessHerdrServiceSpec,
  packagedTaskHost,
  type AgentCliLookup,
  type HeadlessHerdrServiceOptions,
  type ServiceDefinition,
  type ServiceManager,
  type ServiceSpec,
  type ServiceTarget,
  type ToolRun,
} from "../src/index.ts";

const RESTARTS_HERDR = "Herdr's service definition changed, so installing this release restarts Herdr and every pane in it on every machine. "
  + "Update the golden only for a change that is meant to do that.";

const POSIX_RELEASE = "/srv/cairn-release";
const WINDOWS_RELEASE = "C:\\srv\\cairn-release";
const WINDOWS_SOCKET = "D:\\Profiles\\Jane Doe\\.config\\herdr\\herdr.sock";
const WINDOWS_FEED = `unix:///${encodeURIComponent(`/./pipe/${WINDOWS_SOCKET.replaceAll("\\", "/")}`)}`;

const posixAgents = (command: string): Promise<AgentCliLookup> => Promise.resolve({ found: true, command, directory: `/opt/${command}/bin` });
const windowsAgents = (command: string): Promise<AgentCliLookup> => Promise.resolve({ found: true, command, directory: "D:\\Profiles\\ops\\AppData\\Roaming\\npm" });
const noTools = (): Promise<ToolRun> => Promise.reject(new Error("no tool call expected"));

/** Answers the single PowerShell call from a Windows render with the sent task XML, standing in for Task Scheduler's normalization. */
async function echoTaskXml(_executable: string, argumentList: readonly string[]): Promise<ToolRun> {
  const script = (await readFile(argumentList.at(-1) ?? "", "utf8")).replace(/^\uFEFF/u, "");
  const encoded = /FromBase64String\('([^']+)'\)/u.exec(script)?.[1] ?? "";
  const definition = Buffer.from(encoded, "base64").toString("utf8");
  return { exitCode: 0, stdout: `cairn-task-result:${JSON.stringify({ status: "rendered", definition })}\n`, stderr: "" };
}

const MANAGERS: Readonly<Record<ServiceTarget["kind"], () => ServiceManager>> = {
  launchd: () => createLaunchdServiceManager({ platform: "darwin", userId: 501, agentsDirectory: "/srv/ops/Library/LaunchAgents", resolveAgentCli: posixAgents, runTool: noTools }),
  "systemd-user": () => createSystemdUserServiceManager({ platform: "linux", userName: "ops", unitDirectory: "/srv/ops/.config/systemd/user", resolveAgentCli: posixAgents, runTool: noTools }),
  "windows-task": () => createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: "D:\\Profiles\\ops\\AppData\\Local\\Cairn\\launchers",
    resolveAgentCli: windowsAgents, runTool: echoTaskXml, taskHost: packagedTaskHost() }),
};

const TARGETS: Readonly<Record<ServiceTarget["kind"], ServiceTarget>> = {
  launchd: { kind: "launchd", label: "cairn.herdr" },
  "systemd-user": { kind: "systemd-user", unitName: "cairn-herdr" },
  "windows-task": { kind: "windows-task", taskName: "cairn.herdr" },
};

function directOptions(kind: ServiceTarget["kind"], session?: string): HeadlessHerdrServiceOptions {
  const daemon = session === undefined ? {} : { session };
  if (kind === "windows-task") {
    return { target: TARGETS[kind], daemon: { ...daemon, stateFeedUrl: WINDOWS_FEED }, herdrProgram: "D:\\Profiles\\ops\\AppData\\Local\\Cairn\\tools\\herdr-0.9.5\\herdr.exe",
      nodeDirectory: "C:\\Program Files\\nodejs", homeDirectory: "D:\\Profiles\\Jane Doe", configHome: "D:\\Profiles\\Jane Doe\\.config",
      logPath: "D:\\Profiles\\Jane Doe\\.local\\state\\cairn\\logs\\herdr.log" };
  }
  return { target: TARGETS[kind], daemon, herdrProgram: "/srv/ops/.local/share/cairn/tools/herdr-0.9.5/herdr", nodeDirectory: "/srv/ops/.nvm/versions/node/v22.23.4/bin",
    homeDirectory: "/srv/ops", configHome: "/srv/ops/.config", stateHome: "/srv/ops/.local/state", logPath: "/srv/ops/.local/state/cairn/logs/herdr.log" };
}

/** The start-guard definition an earlier release registered: the pinned Node running the guard from a release checkout. */
function legacySpec(kind: ServiceTarget["kind"]): ServiceSpec {
  const direct = headlessHerdrServiceSpec(directOptions(kind));
  const windows = kind === "windows-task";
  const release = windows ? WINDOWS_RELEASE : POSIX_RELEASE;
  const guard = windows ? `${release}\\packages\\host-service\\dist\\headless-herdr-start.js` : `${release}/packages/host-service/dist/headless-herdr-start.js`;
  const { HERDR_SOCKET_PATH: socket, ...environment } = direct.environment;
  const { pathLead, ...rest } = direct;
  return { ...rest, program: windows ? `${pathLead}\\node.exe` : `${pathLead}/node`, environment,
    arguments: [guard, "--repository-root", release, "--herdr", direct.program, ...(socket === undefined ? [] : ["--socket-path", socket])],
    run: { kind: "always", restartThrottleSeconds: 300 } };
}

async function rendered(kind: ServiceTarget["kind"], spec: ServiceSpec): Promise<readonly ServiceDefinition[]> {
  const result = await MANAGERS[kind]().render(spec);
  assert.equal(result.status, "rendered", JSON.stringify(result));
  return result.status === "rendered" ? result.definitions : [];
}

/** Gzip's header names the OS that compressed it, so the golden pins each embedded payload's decompressed text instead. */
function portable(text: string): string {
  return text.replace(/FromBase64String\('(H4sI[A-Za-z0-9+/=]+)'\)/gu, (_whole, payload: string) => `FromBase64String(<gzip>${gunzipSync(Buffer.from(payload, "base64")).toString("utf8")}</gzip>)`);
}

// JSON keeps each definition's bytes exact, including the Windows launcher's mixed line endings.
const GOLDENS = JSON.parse(await readFile(new URL("fixtures/headless-herdr/definitions.json", import.meta.url), "utf8")) as Record<ServiceTarget["kind"], string[]>;

for (const kind of ["launchd", "systemd-user", "windows-task"] as const) {
  void test(`Herdr's ${kind} definition runs the pinned Herdr binary with bounded logs and matches its golden`, async () => {
    const definitions = await rendered(kind, headlessHerdrServiceSpec(directOptions(kind)));
    assert.deepEqual(definitions.map((definition) => portable(definition.text)), GOLDENS[kind], RESTARTS_HERDR);
  });

  void test(`a legacy start-guard and a direct Herdr ${kind} definition put the same PATH in front of panes`, async () => {
    const pathOf = (definitions: readonly ServiceDefinition[]): string | undefined => definitions.map((definition) =>
      /<key>PATH<\/key><string>([^<]*)<\/string>/u.exec(definition.text)?.[1]
      ?? /^Environment="PATH=([^"]*)"$/mu.exec(definition.text)?.[1]
      ?? /^\$env:PATH = '([^']*)' \+ \$env:PATH\r?$/mu.exec(definition.text)?.[1]).find((path) => path !== undefined);
    const legacy = pathOf(await rendered(kind, legacySpec(kind)));
    const direct = pathOf(await rendered(kind, headlessHerdrServiceSpec(directOptions(kind))));
    assert.ok(legacy !== undefined && legacy.split(kind === "windows-task" ? ";" : ":")[0] === headlessHerdrServiceSpec(directOptions(kind)).pathLead, legacy);
    assert.equal(direct, legacy);
  });
}

void test("Windows starts herdr.exe as the launcher's program, sets a planned socket with spaces as one value, and clears an inherited one otherwise", async () => {
  const launcher = async (session?: string): Promise<string> => (await rendered("windows-task", headlessHerdrServiceSpec(directOptions("windows-task", session))))[1]!.text;
  const lines = (await launcher()).split("\r\n");
  assert.deepEqual(lines.filter((line) => /^\$program(?:Arguments)? = /u.test(line)), [
    "$program = 'D:\\Profiles\\ops\\AppData\\Local\\Cairn\\tools\\herdr-0.9.5\\herdr.exe'", "$programArguments = @('server')"]);
  assert.ok(lines.includes(`$env:HERDR_SOCKET_PATH = '${WINDOWS_SOCKET}'`), lines.join("\n"));
  assert.ok(!lines.some((line) => /node(?:\.exe)?'/iu.test(line)), "no node between the launcher and herdr.exe");
  const named = (await launcher("work")).split("\r\n");
  assert.ok(named.includes("$env:HERDR_SOCKET_PATH = $null"), "a server planned without a socket drops an inherited User-level HERDR_SOCKET_PATH");
  assert.ok(named.includes("$programArguments = @('--session', 'work', 'server')"), named.join("\n"));
  const connector = await rendered("windows-task", { ...headlessHerdrServiceSpec(directOptions("windows-task", "work")), target: { kind: "windows-task", taskName: "cairn.connector" } });
  assert.ok(!connector[1]!.text.includes("HERDR_SOCKET_PATH"), "another task keeps the User-level HERDR_SOCKET_PATH its clients read");
});

void test("only Herdr's Windows task may set HERDR_SOCKET_PATH, and a relative PATH lead refuses", async () => {
  const herdr = headlessHerdrServiceSpec(directOptions("windows-task"));
  const refusals: readonly [string, ServiceTarget["kind"], ServiceSpec][] = [
    ["another Windows task", "windows-task", { ...herdr, target: { kind: "windows-task", taskName: "cairn.connector" } }],
    ["a launchd job", "launchd", { ...headlessHerdrServiceSpec(directOptions("launchd")), environment: { HOME: "/srv/ops", HERDR_SOCKET_PATH: "/tmp/herdr.sock" } }],
    ["a systemd unit", "systemd-user", { ...headlessHerdrServiceSpec(directOptions("systemd-user")), environment: { HOME: "/srv/ops", HERDR_SOCKET_PATH: "/tmp/herdr.sock" } }],
    ["a relative PATH lead", "launchd", { ...headlessHerdrServiceSpec(directOptions("launchd")), pathLead: "node/bin" }],
  ];
  for (const [name, kind, spec] of refusals) {
    const result = await MANAGERS[kind]().render(spec);
    assert.equal(result.status, "refused", name);
    assert.match(result.status === "refused" ? result.message : "", /HERDR_SOCKET_PATH|pathLead/u, name);
  }
});
