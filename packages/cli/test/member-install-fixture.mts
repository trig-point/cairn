import { createHmac } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { parseExistingConfig, resolveSelfRevokeSocketPath } from "@cairn/contract/config";
import { parseMachineCredential, type ConnectorRevokeSelfReplyFrame } from "@cairn/contract/fleet";
import { NO_LAUNCHD_JOBS } from "./support/fake-launchd.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { mkdir, realpath, writeFile, rm, readFile } from "node:fs/promises";
import { writeFixtureLoginShell } from "../../../test-support/agent-cli.mts";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MEMBER_INSTALL_BUILT_FILES, resolveMemberInstallPaths } from "@cairn/contract/install-config";
import { resolveAgentCliInLoginShell } from "@cairn/host-service";
import { fixtureCliResolver, fixtureLaunchctl, fixtureNodeProgram, treeBytes } from "./host-install-fixture.mts";
import type { KeyRunner } from "../src/install-types.ts";
import type { MemberInstallContext, MemberInstallRequest } from "../src/member-install-types.ts";
import type { AdmissionClock, AdmissionResult } from "../src/admission-probe.ts";
import type { UninstallContext } from "../src/uninstall.ts";
import { windowsMember } from "./support/windows-member-fixture.mts";
export { treeBytes };

export async function memberVersionCliFixture(root: string, shimmed = false) {
  const shims = join(root, "shims");
  const real = { claude: join(root, "real claude"), codex: join(root, "real codex") };
  await Promise.all([shims, ...Object.values(real)].map(directory => mkdir(directory)));
  for (const [agent, directory] of Object.entries(real)) {
    await writeFile(join(directory, agent), `#!/bin/sh\n[ "$1" = --version ] || exit 2\nprintf '1.2.3\\n'\nprintf '%s\\n' "$PATH" > ${agent}-version-read\n`, { mode: 0o755 });
    if (shimmed) await writeFile(join(shims, agent), `#!/bin/sh\nexport PATH="\${PATH#*"\${0%/*}:"}"\ncommand -v ${agent} >/dev/null || exit 127\nexec ${agent} "$@"\n`, { mode: 0o755 });
  }
  const shell = join(root, "login-shell");
  await writeFixtureLoginShell(shell);
  const environment = { SHELL: shell, PATH: [...(shimmed ? [shims, root] : []), ...Object.values(real)].join(":") };
  return { shims, real, resolveCli: (command: string) => resolveAgentCliInLoginShell(command, undefined, environment) };
}

// Keep fakes local so imports do not load installers before Windows fixture hooks register.
const EMPTY_GIT_CONFIG: UninstallContext["git"] = { checkEditable: () => Promise.resolve(), read: () => Promise.resolve([]), replace: () => Promise.reject(new Error("unexpected Git write")) };
const EMPTY_USER_PATH: UninstallContext["userPath"] = { entriesInside: () => Promise.resolve([]) };

export const memberRequest: MemberInstallRequest = { role: "member", nodeId: "member-node", uplinkUrl: "ws://127.0.0.1:8422/connector", reviewResearchHost: "research-node", overwrite: false };
export class SteppedAdmissionClock implements AdmissionClock {
  private instant = 0;
  private sequence = 0;
  private readonly timers = new Map<number, { at: number; callback: () => void }>();
  public now(): number { return this.instant; }
  public schedule(callback: () => void, milliseconds: number): () => void {
    const identity = ++this.sequence;
    this.timers.set(identity, { at: this.instant + milliseconds, callback });
    return () => { this.timers.delete(identity); };
  }
  public wait(milliseconds: number, signal: AbortSignal): Promise<void> { if (!signal.aborted) this.step(milliseconds); return Promise.resolve(); }
  public step(milliseconds: number): void {
    this.instant += milliseconds;
    for (const [identity, timer] of this.timers) if (timer.at <= this.instant) { this.timers.delete(identity); timer.callback(); }
  }
  public pendingTimers(): number { return this.timers.size; }
}

export function fixtureDeployKey() {
  const keyCalls: string[][] = [];
  const publicKey = `ssh-ed25519 ${Buffer.from("runtime-public-half").toString("base64")}`;
  const keyRunner: KeyRunner = async (argumentsList) => {
    keyCalls.push([...argumentsList]);
    if (argumentsList[0] === "-y") return { exitCode: 0, stdout: `${publicKey}\n` };
    const destination = argumentsList[argumentsList.indexOf("-f") + 1]!;
    const comment = argumentsList[argumentsList.indexOf("-C") + 1]!;
    await writeFile(destination, "runtime-test-private-half\n", { mode: 0o600 });
    await writeFile(`${destination}.pub`, `${publicKey} ${comment}\n`, { mode: 0o600 });
    return { exitCode: 0, stdout: "" };
  };
  return { keyCalls, publicKey, keyRunner };
}

export async function memberFixture(platform: NodeJS.Platform = process.platform === "win32" ? "win32" : "darwin", temporaryDirectory = tmpdir()) {
  const root = await realpath(await privateTempDirectory(join(temporaryDirectory, "cairn-member-test-")));
  const repositoryRoot = join(root, "release");
  const home = join(root, "home");
  await mkdir(repositoryRoot);
  await mkdir(home, { mode: 0o700 });
  await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
  for (const entry of MEMBER_INSTALL_BUILT_FILES) {
    const path = join(repositoryRoot, entry);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "");
  }
  await writeFile(join(repositoryRoot, "packages", "connector", "package.json"), JSON.stringify({ name: "@cairn/connector" }));
  // The sidecar digest covers the web build, so a release without one has no sidecar identity.
  await mkdir(join(repositoryRoot, "apps", "web", "dist"), { recursive: true });
  await writeFile(join(repositoryRoot, "apps", "web", "dist", "index.html"), "<!doctype html>\n");
  const launchctl = fixtureLaunchctl(join(root, "agents"));
  const output: string[] = [];
  const warnings: string[] = [];
  const { keyCalls, publicKey, keyRunner } = fixtureDeployKey();
  const control: { admission: AdmissionResult; preflight: boolean } = { admission: { kind: "denied" }, preflight: true };
  const clock = new SteppedAdmissionClock();
  const context: MemberInstallContext = {
    repositoryRoot, runningNodeVersion: "v22.23.4", platform: "darwin", stdoutIsTerminal: false, docker: ABSENT_DOCKER,
    environment: { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") },
    print: (line) => output.push(line), warn: (line) => warnings.push(line),
    // The fixtures' Herdr program is not on disk.
    herdrVersion: () => Promise.resolve("herdr 0.9.5"),
    member: { manager: launchctl.manager, keyRunner, resolveCli: fixtureCliResolver, nodeProgram: fixtureNodeProgram, clock,
      herdrRead: () => Promise.resolve({ type: "agent_list", agents: [] }),
      preflight: () => Promise.resolve(control.preflight), codexPort: () => Promise.resolve(45_999),
      admission: () => Promise.resolve(control.admission), socket: () => { throw new Error("fixture has no host socket"); },
    },
  };
  const paths = resolveMemberInstallPaths(context.environment, memberRequest.nodeId!);
  const fixture = { root, context, paths, launchctl, output, warnings, keyCalls, keyRunner, publicKey, control, clock,
    windows: undefined as Awaited<ReturnType<typeof windowsMember>> | undefined,
    close: () => rm(root, { recursive: true, force: true }) };
  if (platform !== "win32") return fixture;
  const windows = await windowsMember(fixture);
  return { ...fixture, context: windows.context, windows,
    launchctl: { ...launchctl, manager: windows.scheduler.manager, loaded: windows.scheduler.loaded } };
}

/** Uninstall runs as the platform the fixture's services were installed for. */
export function memberUninstallContext(fixture: Awaited<ReturnType<typeof memberFixture>>): UninstallContext {
  const print = (line: string) => fixture.output.push(line);
  if (fixture.windows !== undefined) {
    return { git: EMPTY_GIT_CONFIG, userPath: EMPTY_USER_PATH, discoverLaunchdLabels: NO_LAUNCHD_JOBS, environment: fixture.context.environment, platform: "win32", manager: fixture.windows.scheduler.manager, print, docker: ABSENT_DOCKER,
      discoverWindowsTasks: (namePrefix) => Promise.resolve({ outcome: "no-matching-tasks", namePrefix, message: "none" }) };
  }
  return { git: EMPTY_GIT_CONFIG, userPath: EMPTY_USER_PATH, environment: fixture.context.environment, platform: "darwin",
    launchctl: () => Promise.resolve({ exitCode: 0, stdout: "disabled services = {\n}\n", stderr: "" }), manager: fixture.launchctl.manager, docker: ABSENT_DOCKER,
    agentsDirectory: join(fixture.root, "agents"), discoverLaunchdLabels: () => Promise.resolve([]), print };
}

export function signedReply(requestId: string, result: ConnectorRevokeSelfReplyFrame["result"], secret: string, source = "host") {
  const fields = result.kind === "committed" ? [result.kind, result.generation] : result.kind === "refused" ? [result.kind, result.reason] : [result.kind];
  const proof = createHmac("sha256", secret).update(JSON.stringify(["cairn.member-self-revoke.reply.v1", requestId, source, fields])).digest("hex");
  const holder = result.kind === "refused" ? result.holder : undefined;
  const holderProof = holder === undefined ? undefined : createHmac("sha256", secret)
    .update(JSON.stringify(["cairn.member-self-revoke.reply.v1", requestId, source, [...fields, holder.pid, holder.command, holder.acquiredAt]])).digest("hex");
  return { type: "connector.revoke.self.reply", requestId, result, source, proof, holderProof };
}

export async function replyPeer(fixture: Awaited<ReturnType<typeof memberFixture>>, respond: (socket: Socket, requestId: string, secret: string, deadline: number) => void) {
  const config = parseExistingConfig(await readFile(fixture.paths.configPath, "utf8"), fixture.paths.configPath);
  const socketPath = resolveSelfRevokeSocketPath(config.connector!.paths.stateRoot);
  const { secret } = parseMachineCredential(JSON.parse(await readFile(fixture.paths.credentialPath, "utf8")));
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
  const server = createServer({ allowHalfOpen: true }, (socket) => socket.once("data", (bytes) => {
    const request = JSON.parse(String(bytes)) as { requestId: string; deadline: number };
    respond(socket, request.requestId, secret, request.deadline);
  }));
  server.listen(socketPath); await once(server, "listening");
  return server;
}

/** Real agent executables a test installs, removes and moves between folders, and the login lookup that finds them. */
export function agentDesk(root: string) {
  let installed = new Map<string, string>();
  const folder = (name: string) => join(root, name);
  return {
    folder,
    async install(next: Readonly<Record<string, string>>): Promise<void> {
      for (const [command, name] of installed) await rm(join(folder(name), command));
      for (const [command, name] of Object.entries(next)) {
        await mkdir(folder(name), { recursive: true, mode: 0o700 });
        await writeFile(join(folder(name), command), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      }
      installed = new Map(Object.entries(next));
    },
    resolveCli: (command: string) => {
      if (!["claude", "codex", "agy", "agy-launcher"].includes(command)) return fixtureCliResolver(command);
      const name = installed.get(command);
      const searchPath = [...new Set([...installed.values()].map(folder))];
      return Promise.resolve(name === undefined ? { found: false as const, command, absent: true as const, detail: "not installed" }
        : { found: true as const, command, directory: folder(name), executable: join(folder(name), command), searchPath });
    },
  };
}
