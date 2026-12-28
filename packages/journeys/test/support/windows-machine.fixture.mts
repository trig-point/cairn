import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { inheritedModuleCachePath } from "@cairn/host-service/windows-child-environment";

/** Runs the real Windows driver on any system, with the machine's PowerShell and commands faked. */
export async function fakeWindowsMachine(context: TestContext, script = "install-windows.mts") {
  const directory = await mkdtemp(join(tmpdir(), "windows-driver-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const driver = realpathSync(process.env.CAIRN_INSTALL_TEST_DRIVER ?? fileURLToPath(new URL(`../../support/${script}`, import.meta.url)));
  const identity = { account: "GUEST\\tester", computer: "guest-host", session: 1, runnerId: 123, accountSid: "S-1-5-21-100-1001" };
  const answersFile = join(directory, "answers.json");
  const inputs = join(directory, "replica.json");
  await writeFile(inputs, JSON.stringify({ ...identity, answersFile, cloudflareTokenFile: join(directory, "api") }));
  await writeFile(answersFile, JSON.stringify({ answers: { role: "host", nodeId: "guest-host", gatewayKinds: [], cloudflare: { domain: "localhost" }, destination: {} } }));
  const tokenId = randomUUID();
  const preload = `
    import childProcess from "node:child_process";
    import os from "node:os";
    import { EventEmitter } from "node:events";
    import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { join } from "node:path";
    import { PassThrough } from "node:stream";
    const home = process.env.FIXTURE_HOME;
    const identity = ${JSON.stringify(identity)};
    const accountId = "a".repeat(32), tokenId = process.env.CAIRN_REPLICA_ACCESS_TOKEN_ID, clientId = "fixture.access";
    Object.defineProperty(process, "platform", { value: "win32" });
    os.homedir = () => home;
    process.on("exit", () => console.log("Later steps use: " + (process.env.CAIRN_INSTALLED_AGENT ?? "both agents")));
    globalThis.fetch = async input => {
      const path = new URL(input).pathname;
      if (path === "/client/v4/accounts") return Response.json({ success: true, result: [{ id: accountId }], result_info: { page: 1, total_pages: 1, total_count: 1 } });
      if (path.endsWith("/service_tokens/" + tokenId)) return Response.json({ success: true, result: { id: tokenId, client_id: clientId } });
      throw new Error("Unexpected fixture request");
    };
    const installedCodex = join(home, "codex.cmd"), claude = join(home, ".local", "bin", "claude.exe");
    let codexVersion = "codex-cli 0.167.0";
    childProcess.execFile = (program, args, _options, callback) => {
      if (program.toLowerCase().endsWith("powershell.exe")) {
        const found = existsSync(installedCodex) ? "C:\\\\guest\\\\npm\\\\codex.cmd" : null;
        queueMicrotask(() => callback(null, "cairn-task-result:" + JSON.stringify({ status: "resolved", path: "C:\\\\guest\\\\npm", source: found }), ""));
        return new EventEmitter();
      }
      if (args.join(" ") === "/d /c gh auth status") {
        const signedIn = process.env.FIXTURE_GITHUB_LOGIN === "1", missing = process.env.FIXTURE_GITHUB_LOGIN === "no gh";
        queueMicrotask(() => callback(signedIn ? null : Object.assign(new Error("signed out"), { code: 1 }), "", signedIn ? "Logged in" : missing ? "'gh' is not recognized" : "You are not logged into any GitHub hosts."));
        return {};
      }
      if (program !== "cmd.exe" || args.join(" ") !== "/d /c claude auth status --json") throw new Error("Unexpected fixture command");
      const configured = existsSync(join(home, ".claude/settings.json"));
      console.log("Claude status after stand-in: " + configured);
      queueMicrotask(() => callback(null, JSON.stringify({ loggedIn: configured && process.env.FIXTURE_SIGNED_OUT !== "1" }), ""));
      return {};
    };
    childProcess.spawn = (program, args, options) => {
      if (program === "cmd.exe" && args.slice(2, 4).join(" ") === "npm uninstall") {
        console.log("Fixture: " + args.slice(2).join(" "));
        rmSync(installedCodex);
      } else if (program === "gh" || program === "git") {
        const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
        const answer = process.env.FIXTURE_GITHUB, folder = options.env.GH_CONFIG_DIR ?? "", quiet = options.env.GIT_TERMINAL_PROMPT === "0" && options.env.GCM_INTERACTIVE === "never" && options.env.GIT_ASKPASS === "";
        const [code, text] = program === "git" ? answer === "git" || !quiet ? [0, ""] : [128, answer === "git-broken" ? "fatal: bad config" : "fatal: could not read Username: terminal prompts disabled"]
          : args[0] === "--version" ? [answer === "gh-missing" ? 1 : 0, ""] : [answer === "gh-killed" ? null : answer === "gh-broken" ? 4 : existsSync(join(folder, "hosts.yml")) || answer === "keyring" && folder.includes("AppData") ? 0 : 1, ""];
        queueMicrotask(() => { child.stdout.end("fixture-token"); child.stderr.end(text); setImmediate(() => child.emit("close", code, code === null ? "SIGTERM" : null)); });
        return child;
      } else if (program !== "powershell.exe") throw new Error("Unexpected fixture command");
      const source = program === "cmd.exe" ? "npm uninstall" : args.at(-1);
      const codexPath = process.env.LOCALAPPDATA.replaceAll("/", "\\\\") + "\\\\Programs\\\\OpenAI\\\\Codex\\\\bin\\\\codex.exe", signsIn = source.includes("| & '" + codexPath + "' login --with-api-key");
      if (signsIn) console.log("Fixture: codex login");
      const privateFile = source.includes("ReplicaPrivateFile");
      let output = "", code = 0;
      const defender = source.includes("Get-MpComputerStatus");
      if (defender) output = process.env.FIXTURE_DEFENDER ?? JSON.stringify({ RealTimeProtectionEnabled: true, AntivirusSignatureVersion: "1.451.2.0" });
      else if (source.includes("Win32_OperatingSystem")) output = process.env.FIXTURE_EDITION ?? "3";
      else if (source.includes("desktop=(")) {
        const desktop = process.env.FIXTURE_DESKTOP;
        if (desktop === "query") throw new Error("Private guest text");
        output = JSON.stringify({ ...identity, session: desktop === "background" ? 0 : 1, desktop: desktop !== "missing",
          desktopOwnerSids: [desktop === "other" ? "S-1-5-21-100-1002" : identity.accountSid], elevated: false, homePresent: false });
      } else if (privateFile) {
        const access = { replica: "windows", accountId, tokenId, clientId, clientSecret: "fixture" };
        output = JSON.stringify({ bytes: Buffer.from(JSON.stringify(access)).toString("base64"), identity: "fixture" });
      } else if (source.includes("GetFolderPath")) output = join(home, "profile.ps1");
      else if (source.includes("Get-ScheduledTask")) output = JSON.stringify({ tasks: [], services: process.env.FIXTURE_RUNNING ? ["cairn-fixture"] : [], processes: [{ pid: 1, ppid: 0, command: "fixture" }] });
      else if (source.includes("uninstall --yes")) output = process.env.FIXTURE_UNINSTALL_FAILED ? "Unconfirmed uninstall\\nHarness exit code: 0" : "Cairn uninstall completed.\\nHarness exit code: 0";
      else if (source.includes("CODEX_RELEASE")) {
        const release = source.split("'").at(-4);
        console.log("Fixture: codex install " + release);
        codexVersion = "codex-cli " + release;
        const bin = join(process.env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "bin");
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, "codex.exe"), "new");
      }
      else if (source.includes("| iex")) {
        console.log("Claude Code install after stand-in: " + existsSync(join(home, ".claude/settings.json")) + ", old copy there: " + existsSync(claude) + ", the run's own names: " + Object.keys(options.env).filter(name => /^(?:GH_|GITHUB_|CAIRN_|MADE_UP_)/u.test(name)).length + ", Windows' names: " + ["PATH", "LOCALAPPDATA"].every(name => options.env[name] !== undefined));
        mkdirSync(join(home, ".local", "bin"), { recursive: true });
        writeFileSync(claude, "new");
        output = "Installation complete!";
      }
      else if (source.includes("Get-Command codex")) output = JSON.stringify({ path: process.env.LOCALAPPDATA.replaceAll("/", "\\\\") + "\\\\Programs\\\\OpenAI\\\\Codex\\\\bin\\\\codex.exe", version: codexVersion });
      else if (source.includes("Get-Command claude")) if (!existsSync(claude)) code = 1; else output = JSON.stringify({ path: home.replaceAll("/", "\\\\") + "\\\\.local\\\\bin\\\\claude.exe", version: "2.1.340 (Claude Code)" });
      else if (program !== "cmd.exe" && !signsIn && !source.includes("DoNotExpandEnvironmentNames")) throw new Error("Unexpected PowerShell fixture command");
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      const close = () => { child.stdout.end(output); child.stderr.end(); child.emit("close", defender && output === "fixture-query-error" ? 1 : code, null); };
      if (privateFile) {
        let request = "";
        child.stdin.setEncoding("utf8").on("data", chunk => { request += chunk; }).on("end", () => {
          const operation = JSON.parse(request);
          if (operation.operation === "directory") { mkdirSync(operation.path); output = ""; }
          close();
        });
      } else queueMicrotask(close);
      return child;
    };
    syncBuiltinESMExports();
  `;
  const run = (stage: string, overrides: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, driver, stage], {
      encoding: "utf8", windowsHide: true, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...inheritedModuleCachePath(process.env), FIXTURE_HOME: directory,
        LOCALAPPDATA: directory, RUNNER_WORKSPACE: directory, RUNNER_NAME: "fixture", GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1",
        GITHUB_STEP_SUMMARY: join(directory, "summary"), GITHUB_OUTPUT: join(directory, "output"), GITHUB_PATH: join(directory, "path"), CAIRN_WINDOWS_REPLICA_INPUT: inputs,
        CAIRN_REPLICA_ACCESS_FILE: join(directory, ".config/cairn-replica-access/fixture"), CAIRN_REPLICA_ACCESS_TOKEN_ID: tokenId,
        RUNNER_TEMP: directory, ...overrides },
    });
    assert.ifError(result.error);
    return result;
  };
  return { directory, run };
}
