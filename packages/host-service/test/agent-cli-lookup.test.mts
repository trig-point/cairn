import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createWindowsAgentCliResolver, resolveAgentCliInLoginShell, resolveServiceAgentCli } from "../src/agent-cli-lookup.ts";

const CLI = "fake-agent-cli";

// The login-shell lookup is the POSIX resolver; Windows resolves CLIs through PowerShell.
const posixLoginShell = { skip: process.platform === "win32" ? "the login-shell lookup runs a POSIX shell" : false };
const shellHeader = process.platform === "darwin" ? "#!/bin/zsh" : "#!/bin/bash";

// A stand-in login shell. It prints what a Kiro or Amazon Q profile hook prints (an escape
// sequence with no trailing newline), then runs the lookup script. The CAIRN_TEST_* variables
// make it answer the way a hostile or broken profile could.
const FAKE_SHELL = [
  shellHeader,
  "script=\"$4\"",
  "shift 5",
  "if [ \"$1\" = cairn-lookup-error ]; then command() { return 2; }; fi",
  "if [ \"$1\" = cairn-lookup-closing-only ]; then",
  "  printf() { builtin printf '%s%s%s%s%s\\n' \"${2%<}\" \"$3\" \"$4\" \"$5\" \"$6\"; }",
  "else printf '\\033]697;DoneSourcing\\007'; fi",
  "if [ -n \"$CAIRN_TEST_ANSWER\" ]; then command() { printf '%s' \"$CAIRN_TEST_ANSWER\"; }; fi",
  "eval \"$script\"",
  "if [ -n \"$CAIRN_TEST_REPEAT\" ]; then eval \"$script\"; fi",
  "if [ -n \"$CAIRN_TEST_TRAILER\" ]; then printf '%s\\n' \"$CAIRN_TEST_TRAILER\"; fi",
  "",
].join("\n");

async function withCli(context: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-cli-lookup-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const cliDirectory = join(directory, "cli-bin");
  await mkdir(cliDirectory);
  await writeFile(join(cliDirectory, CLI), "#!/bin/sh\n", { mode: 0o755 });
  return cliDirectory;
}

async function withFakeShell(context: TestContext, variables: Readonly<Record<string, string>> = {}): Promise<string> {
  const cliDirectory = await withCli(context);
  const shellPath = join(dirname(cliDirectory), "fake-login-shell");
  await writeFile(shellPath, FAKE_SHELL.replace(`${shellHeader}\n`, `${shellHeader}\nPATH="${cliDirectory}:$PATH"; export PATH\n`));
  await chmod(shellPath, 0o755);
  const saved = new Map(["SHELL", ...Object.keys(variables)].map((key) => [key, process.env[key]]));
  process.env.SHELL = shellPath;
  for (const [key, value] of Object.entries(variables)) process.env[key] = value;
  context.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  });
  return cliDirectory;
}

void test("a CLI is resolved even when the login shell's profile hook prints before the answer", posixLoginShell, async (context) => {
  const cliDirectory = await withFakeShell(context, { PATH: `/unused\nentry:${process.env.PATH ?? ""}` });

  const installed = await resolveAgentCliInLoginShell(CLI);
  assert.ok(installed.found);
  assert.deepEqual([installed.command, installed.directory, installed.executable], [CLI, cliDirectory, join(cliDirectory, CLI)]);
  assert.equal(installed.searchPath?.[0], cliDirectory);
  assert.ok(installed.searchPath?.includes("/unused\nentry"));
  const missing = await resolveAgentCliInLoginShell("cairn-no-such-agent-cli");
  assert.ok(!missing.found && missing.absent === true);
  assert.equal(missing.command, "cairn-no-such-agent-cli");
  const failed = await resolveAgentCliInLoginShell("cairn-lookup-error");
  assert.ok(!failed.found && !failed.absent, JSON.stringify(failed));
  assert.match(failed.detail, /exit 2/u);
  const closingOnly = await resolveAgentCliInLoginShell("cairn-lookup-closing-only");
  assert.ok(!closingOnly.found && !closingOnly.absent);
  assert.match(closingOnly.detail, /exactly one lookup opening and closing/u);
});

function outputThrough(stdout: Readable, pattern: RegExp, prefix = ""): Promise<string> {
  const matched = Promise.withResolvers<string>();
  let received = prefix;
  const collect = (chunk: Buffer): void => {
    received += chunk.toString();
    if (!pattern.test(received)) return;
    stdout.off("data", collect);
    matched.resolve(received);
  };
  stdout.on("data", collect);
  return matched.promise;
}

async function observeLookup(context: TestContext, environment: NodeJS.ProcessEnv, command: string,
  options?: { signal?: AbortSignal; prefixPattern?: RegExp | undefined; prefixGate?: boolean | undefined }) {
  const spawned = Promise.withResolvers<{
    pid: number;
    stdout: Readable;
    stderr: Readable;
    firstChunk: Promise<Buffer>;
    prefix: Promise<string> | undefined;
    exit: Promise<readonly [number | null, NodeJS.Signals | null]>;
  }>();
  const emitter: { emit: (this: EventEmitter, event: string | symbol, ...args: unknown[]) => boolean } = EventEmitter.prototype;
  const { emit } = emitter;
  const observeSpawn = context.mock.method(EventEmitter.prototype, "emit", function (this: EventEmitter, event: string | symbol, ...args: unknown[]) {
    if (event === "spawn" && "spawnfile" in this && this.spawnfile === environment.SHELL &&
        "pid" in this && typeof this.pid === "number" && "stdout" in this && this.stdout instanceof Readable &&
        "stderr" in this && this.stderr instanceof Readable) {
      const firstChunk = Promise.withResolvers<Buffer>();
      this.stdout.once("data", firstChunk.resolve);
      spawned.resolve({ pid: this.pid, stdout: this.stdout, stderr: this.stderr, firstChunk: firstChunk.promise,
        prefix: options?.prefixPattern === undefined ? undefined : outputThrough(this.stdout, options.prefixPattern),
        exit: new Promise(resolve => this.once("exit", (code, signal) => resolve([code, signal]))) });
    }
    return emit.call(this, event, ...args);
  });
  const lookup = resolveAgentCliInLoginShell(command, undefined, environment, options?.signal);
  const observed = await Promise.race([spawned.promise, lookup.then(() => undefined)]);
  observeSpawn.mock.restore();
  assert.ok(observed, "the resolver spawned a login shell");
  if (options?.prefixGate) {
    assert.ok(environment.LOOKUP_GATE);
    await observed.firstChunk;
    await writeFile(`${environment.LOOKUP_GATE}.prefix`, "\n");
  }
  return { ...observed, lookup };
}

const pipeHolder = '/bin/cat "$LOOKUP_GATE" &\nprintf "%s\\n" "$!" > "$LOOKUP_GATE.pid"';
function splitReply(splitMarker: boolean): string {
  return `${splitMarker ? "" : '/usr/bin/mkfifo "$LOOKUP_GATE.prefix" || exit 2'}
printf() {
  if [ -n "\${ZSH_VERSION:-}" ] || [ -n "\${BASH_VERSION:-}" ]; then printer=builtin; else printer=command; fi
  ${splitMarker ? '$printer printf \'\\n%s%s%s%s>\' "$2" "$3" "$4" "$5"' : `$printer printf '\\n'
  IFS= read -r release < "$LOOKUP_GATE.prefix" || return 2
  $printer printf '%s' "$2"`}
  ( IFS= read -r release < "$LOOKUP_GATE" || exit 2
    ${splitMarker ? '$printer printf \'%s\\n\' "${6#>}"' : '$printer printf \'%s%s%s%s\\n\' "$3" "$4" "$5" "$6"'}
    IFS= read -r release < "$LOOKUP_GATE.hold" ) &
  $printer printf '%s\\n' "$!" > "$LOOKUP_GATE.pid"
}`;
}

async function releaseReply(child: Awaited<ReturnType<typeof observeLookup>>, gate: string, suffix?: RegExp) {
  assert.ok(child.prefix);
  const prefix = await Promise.race([child.prefix, child.lookup.then(() => undefined)]);
  assert.ok(prefix, "lookup finished before the framed reply prefix arrived");
  await setImmediate();
  const closing = outputThrough(child.stdout, suffix ?? />cairn-cli-lookup-[0-9a-f]{24}/u, prefix);
  await writeFile(gate, "\n");
  const completed = await Promise.race([closing.then(() => true), child.lookup.then(() => false)]);
  assert.ok(completed, "lookup finished before the required reply bytes arrived");
  if (suffix !== undefined && !child.stdout.readableEnded) await once(child.stdout, "end");
}

async function lookupAfterPipeDrain(lookup: Awaited<ReturnType<typeof observeLookup>>["lookup"]) {
  const result = await Promise.race([lookup, setImmediate().then(() => setImmediate())]);
  assert.ok(result, "lookup is still pending after the shell exit and the required reply bytes");
  return result;
}

async function trackWorker(context: TestContext, gate: string): Promise<number> {
  const pid = Number(await readFile(`${gate}.pid`, "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  context.after(() => {
    try { process.kill(pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  });
  return pid;
}

void test("login shell lookup finishes on a complete stdout frame", posixLoginShell, async context => {
  const cases = [
    { name: "split reply after exit", profile: splitReply(false), holdsPipe: true,
      prefixPattern: /cairn-cli-lookup-[0-9a-f]{24}<$/u, prefixGate: true },
    { name: "closing marker split across chunks", profile: splitReply(true), holdsPipe: true,
      prefixPattern: /cairn-cli-lookup-[0-9a-f]{24}<.*>$/su },
    { name: "closing marker followed by a non-newline byte in the next chunk", holdsPipe: true,
      prefixPattern: />cairn-cli-lookup-[0-9a-f]{24}$/u, suffix: /X\n$/u,
      failure: "printed a malformed lookup frame", profile: `printf() {
  /usr/bin/printf '\\n%s%s%s%s%s' "$2" "$3" "$4" "$5" "$6"
  ( IFS= read -r release < "$LOOKUP_GATE" || exit 2
    /usr/bin/printf 'X\\n'
    exec 1>&-
    IFS= read -r release < "$LOOKUP_GATE.hold" ) &
  /usr/bin/printf '%s\\n' "$!" > "$LOOKUP_GATE.pid"
}` },
    { name: "stderr redirected", profile: 'exec 2> "$LOOKUP_GATE.stderr"' },
    { name: "minimal PATH", profile: 'export PATH="$LOOKUP_CLI_DIR"' },
    { name: "profile saves stdout on fd 3", profile: "exec 3>&1" },
    { name: "command not found with stdout held open", profile: pipeHolder, holdsPipe: true, absent: true },
    { name: "complete reply with stdout held open", profile: pipeHolder, holdsPipe: true },
    { name: "complete absent reply with exit 127", profile: "command() { return 127; }", absent: true, exitCode: 127 },
    { name: "fatal exit with stdout held open", profile: `${pipeHolder}\nexit 2`, holdsPipe: true, exitCode: 2,
      failure: "lookup failed (exit 2)" },
    { name: "shell killed by a signal", profile: 'kill -KILL "$$"', exitSignal: "SIGKILL",
      failure: "lookup failed: lookup ended with SIGKILL" },
  ];
  const shells = ["/bin/bash", "/bin/zsh", "/bin/dash"].filter(existsSync);
  assert.ok(shells.length > 0);
  for (const shell of shells) {
    await context.test(basename(shell), async shellTest => {
      for (const scenario of cases) {
        await shellTest.test(scenario.name, async row => {
          const cliDirectory = await withCli(row);
          const home = dirname(cliDirectory);
          const entry = join(home, "login-shell");
          const gate = join(home, "gate");
          const options = basename(shell) === "bash" ? "--noprofile --norc" : basename(shell) === "zsh" ? "-f" : "";
          await writeFile(entry, `#!/bin/sh
export LOOKUP_SCRIPT="$4"
exec ${shell} ${options} -l -i -c '. "$LOOKUP_PROFILE"; eval "$LOOKUP_SCRIPT"' "$5" "$6"
`, { mode: 0o755 });
          const profile = join(home, "profile");
          await writeFile(profile, `export PATH="$LOOKUP_CLI_DIR:/usr/bin:/bin"
[ -z "\${ZSH_VERSION:-}" ] || unsetopt HUP
${scenario.holdsPipe ? '/usr/bin/mkfifo "$LOOKUP_GATE" "$LOOKUP_GATE.hold" || exit 2' : ""}
${scenario.profile}
`);
          const command = scenario.absent ? "cairn-no-such-agent-cli" : CLI;
          const environment = { SHELL: entry, HOME: home, ZDOTDIR: home, LOOKUP_PROFILE: profile,
            LOOKUP_CLI_DIR: cliDirectory, LOOKUP_GATE: gate };
          const kill = row.mock.method(process, "kill");
          const child = await observeLookup(row, environment, command, { prefixPattern: scenario.prefixPattern,
            prefixGate: scenario.prefixGate });
          const exit = await child.exit;
          const worker = scenario.holdsPipe ? await trackWorker(row, gate) : undefined;
          const missingCode = basename(shell) === "dash" ? 127 : 1;
          assert.deepEqual(exit, [scenario.exitSignal ? null : scenario.exitCode ?? (scenario.absent ? missingCode : 0),
            scenario.exitSignal ?? null]);
          if (scenario.prefixPattern) await releaseReply(child, gate, scenario.suffix);
          const result = worker === undefined ? await child.lookup : await lookupAfterPipeDrain(child.lookup);
          if (worker !== undefined) {
            assert.ok(process.kill(worker, 0));
            assert.deepEqual(kill.mock.calls.filter(call => call.arguments[0] === -child.pid && call.arguments[1] !== 0), []);
          }
          if (scenario.failure) assert.deepEqual(result, { found: false, command, detail: `${entry} ${scenario.failure}` });
          else if (scenario.absent) assert.deepEqual(result, { found: false, command, absent: true,
            detail: `${entry} did not find ${command}` });
          else assert.equal(result.found ? result.executable : result.detail, join(cliDirectory, CLI));
        });
      }
    });
  }
});

void test("lookup termination kills the process group before settling", posixLoginShell, async context => {
  const cases = [
    { name: "stdout exceeds 1 MiB", script: "exec /usr/bin/yes", error: "lookup stdout exceeded its limit" },
    { name: "stderr exceeds 1 MiB", script: "exec /usr/bin/yes >&2", error: "lookup stderr exceeded its limit" },
    { name: "stdout crosses 1 MiB in flight at successful shell exit", pendingOutput: "stdout" as const,
      error: "lookup stdout exceeded its limit", script: `/usr/bin/mkfifo "$LOOKUP_GATE" || exit 2
printf() {
  frame=$(command printf "$@") || return 2
  /usr/bin/head -c "$((1048576 - \${#frame} - 1))" /dev/zero || return 2
  command printf '%s\\n' "$frame" || return 2
  IFS= read -r release < "$LOOKUP_GATE" || return 2
  command printf 'X'
}
PATH="$LOOKUP_CLI_DIR:/usr/bin:/bin"
script="$4"
set -- "$6"
eval "$script"` },
    { name: "stderr crosses 1 MiB in flight at successful shell exit", pendingOutput: "stderr" as const,
      error: "lookup stderr exceeded its limit", script: `/usr/bin/mkfifo "$LOOKUP_GATE" || exit 2
/usr/bin/head -c 1048576 /dev/zero >&2 || exit 2
printf() {
  command printf "$@" || return 2
  IFS= read -r release < "$LOOKUP_GATE" || return 2
  command printf 'X' >&2
}
PATH="$LOOKUP_CLI_DIR:/usr/bin:/bin"
script="$4"
set -- "$6"
eval "$script"` },
    { name: "deadline expires", stop: "deadline", error: "lookup timed out" },
    { name: "caller aborts", stop: "abort", error: "lookup cancelled" },
  ];
  for (const scenario of cases) {
    await context.test(scenario.name, async row => {
      const cliDirectory = await withCli(row);
      const entry = join(dirname(cliDirectory), "login-shell");
      const gate = join(dirname(cliDirectory), "gate");
      const stalled = `/usr/bin/mkfifo "$LOOKUP_GATE" || exit 2
trap '' TERM
printf 'ready\\n'
IFS= read -r release < "$LOOKUP_GATE"`;
      await writeFile(entry, `#!/bin/sh\n${scenario.script ?? stalled}\n`, { mode: 0o755 });
      const controller = new AbortController();
      const kill = row.mock.method(process, "kill");
      if (scenario.stop) row.mock.timers.enable({ apis: ["setTimeout"] });
      const child = await observeLookup(row, { SHELL: entry, LOOKUP_GATE: gate, LOOKUP_CLI_DIR: cliDirectory }, CLI, {
        signal: controller.signal, prefixPattern: scenario.pendingOutput ? />cairn-cli-lookup-[0-9a-f]{24}\n/u : undefined,
      });
      let exited = false;
      void child.exit.then(() => { exited = true; });
      row.after(async () => {
        if (!exited) process.kill(-child.pid, "SIGKILL");
        await child.exit;
      });
      const signals = () => kill.mock.calls.filter(call => call.arguments[0] === -child.pid && call.arguments[1] !== 0)
        .map(call => call.arguments[1]);
      if (scenario.pendingOutput) {
        const stream = child[scenario.pendingOutput];
        const paused = Promise.withResolvers<void>();
        let bytes = 0;
        stream.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes !== 1024 * 1024) return;
          stream.pause();
          paused.resolve();
        });
        const ready = await Promise.race([Promise.all([paused.promise, child.prefix]), child.lookup.then(() => undefined)]);
        assert.ok(ready, `lookup settled before ${scenario.pendingOutput} reached the cap and the reply arrived`);
        await writeFile(gate, "\n");
        assert.deepEqual(await child.exit, [0, null]);
        stream.resume();
      }
      if (scenario.stop) {
        assert.equal((await child.firstChunk).toString(), "ready\n");
        if (scenario.stop === "deadline") {
          row.mock.timers.tick(14_999);
          assert.deepEqual(signals(), []);
          row.mock.timers.tick(1);
        } else controller.abort();
        assert.deepEqual(signals(), ["SIGTERM"]);
        row.mock.timers.tick(1_999);
        assert.deepEqual(signals(), ["SIGTERM"]);
        assert.equal(await Promise.race([child.lookup, setImmediate()]), undefined, "lookup settled while the group was alive");
        row.mock.timers.tick(1);
      }
      assert.deepEqual(await child.lookup, { found: false, command: CLI, detail: `${entry} lookup failed: ${scenario.error}`,
        ...(scenario.stop === "deadline" ? { timedOut: true } : {}) });
      assert.throws(() => process.kill(-child.pid, 0), { code: "ESRCH" });
      assert.deepEqual(await child.exit, scenario.pendingOutput ? [0, null] : [null, scenario.stop ? "SIGKILL" : "SIGTERM"]);
      assert.deepEqual(signals(), scenario.stop ? ["SIGTERM", "SIGKILL"] : ["SIGTERM"]);
    });
  }
});

void test("a noisy profile's stdout is scanned for the closing marker in linear work", posixLoginShell, async context => {
  const cliDirectory = await withCli(context);
  const home = dirname(cliDirectory);
  const entry = join(home, "login-shell");
  const noiseBytes = 4000 * 101;
  await writeFile(entry, `#!/bin/sh
export LOOKUP_SCRIPT="$4"
exec /bin/sh -c 'n=0; while [ $n -lt 4000 ]; do printf "%0100d\\n" 0; n=$((n+1)); done; eval "$LOOKUP_SCRIPT"' "$5" "$6"
`, { mode: 0o755 });
  const includes = context.mock.method(String.prototype, "includes");
  const result = await resolveAgentCliInLoginShell(CLI, undefined, { SHELL: entry, HOME: home, PATH: `${cliDirectory}:/usr/bin:/bin` });
  const markerChecks = includes.mock.calls.filter(call => String(call.arguments[0]).startsWith(">cairn-cli-lookup-"));
  includes.mock.restore();
  assert.equal(result.found ? result.executable : result.detail, join(cliDirectory, CLI));
  assert.ok(markerChecks.length > 1);
  const scanned = markerChecks.reduce((total, call) => total + String(call.this).length, 0);
  assert.ok(scanned <= noiseBytes + 1_024 + markerChecks.length * 64,
    `scanned ${String(scanned)} characters over ${String(markerChecks.length)} marker checks`);
});

void test("an executable with another name is not accepted as the CLI", posixLoginShell, async (context) => {
  await withFakeShell(context, { CAIRN_TEST_ANSWER: "/bin/sh" });

  const lookup = await resolveAgentCliInLoginShell(CLI);

  assert.equal(lookup.found, false, JSON.stringify(lookup));
  assert.match(lookup.found ? "" : lookup.detail, /not named fake-agent-cli/u);
});

void test("filtered login lookup refuses an excluded shell and probes from the filesystem root", posixLoginShell, async context => {
  const bin = await withFakeShell(context);
  const shellPath = process.env.SHELL!;
  const probeCwd = join(bin, "probe-cwd");
  await writeFile(shellPath, FAKE_SHELL.replace(shellHeader, `${shellHeader}
pwd > "${probeCwd}"`));
  const lookup = (trusted: boolean) => resolveAgentCliInLoginShell(CLI, undefined, { SHELL: shellPath, PATH: bin }, undefined, {
    path: () => [bin],
    executable: candidate => trusted || candidate !== shellPath ? candidate : undefined,
  });

  const refused = await lookup(false);
  assert.equal(refused.found, false);
  await assert.rejects(readFile(probeCwd), { code: "ENOENT" });
  assert.equal((await lookup(true)).found, true);
  assert.equal((await readFile(probeCwd, "utf8")).trim(), "/");
});

void test("filtered login lookup restricts inherited profile selectors", posixLoginShell, async context => {
  const bin = await withFakeShell(context);
  const shell = process.env.SHELL!;
  const profile = join(bin, "profile");
  const excluded = join(bin, "excluded");
  await writeFile(shell, FAKE_SHELL.replace(shellHeader, `${shellHeader}
printf '%s|%s|%s|%s' "$HOME" "$ZDOTDIR" "$ENV" "$BASH_ENV" > "${profile}"`));
  const result = await resolveAgentCliInLoginShell(CLI, undefined, {
    SHELL: shell, PATH: bin, HOME: excluded, ZDOTDIR: excluded, ENV: excluded, BASH_ENV: excluded,
  }, undefined, {
    path: value => value === bin ? [bin] : [],
    executable: candidate => candidate,
  });
  assert.ok(result.found);
  assert.equal(await readFile(profile, "utf8"), "/|||");
});

void test("filtered login lookup keeps trusted inherited entries after replacement PATH", posixLoginShell, async context => {
  const bin = await withFakeShell(context);
  const shell = process.env.SHELL!;
  const login = join(bin, "login");
  await mkdir(login);
  await writeFile(shell, FAKE_SHELL.replace(shellHeader, `${shellHeader}
export PATH="${login}"`));
  const result = await resolveAgentCliInLoginShell(CLI, undefined, { SHELL: shell, PATH: bin }, undefined, {
    path: value => value === bin || value === login ? [value] : [],
    executable: candidate => candidate,
  });
  assert.ok(result.found);
  assert.equal(result.executable, join(bin, CLI));
  assert.deepEqual(result.environment.PATH?.split(":").slice(0, 2), [login, bin]);
});

void test("a command name that is not a plain word is never handed to the shell", async () => {
  const lookup = await resolveAgentCliInLoginShell("codex; touch /tmp/owned");
  assert.deepEqual(lookup, { found: false, command: "codex; touch /tmp/owned", detail: "not a plain command name" });
});

void test("service PATH lookup distinguishes a refused executable from an absent CLI", posixLoginShell, async context => {
  const directory = await withFakeShell(context);
  const executable = join(directory, CLI);
  await chmod(executable, 0o600);
  const environment = { PATH: directory };
  const refused = resolveServiceAgentCli(CLI, environment);
  assert.ok(!refused.found && refused.absent === undefined);
  assert.match(refused.detail, /not an executable file/u);
  await rm(executable);
  const absent = resolveServiceAgentCli(CLI, environment);
  assert.ok(!absent.found && absent.absent === true);
});

void test("Windows agent lookup cache shares successes and retries stale entries and failures", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-windows-lookup-"));
  const previousDirectory = process.cwd();
  context.after(async () => {
    process.chdir(previousDirectory);
    await rm(directory, { recursive: true, force: true });
  });
  process.chdir(directory);
  const root = process.platform === "win32" ? directory : "C:\\cairn-lookup";
  const original = win32.join(root, `${CLI}.exe`);
  const replacement = win32.join(root, `${CLI}.cmd`);
  await Promise.all([original, replacement].map(path => writeFile(path, "", { flag: "wx", mode: 0o700 })));
  const cases = [
    { name: "warm lookup starts no PowerShell", starts: 1 },
    { name: "changed PATH starts a fresh lookup", changedPath: true, starts: 2 },
    { name: "expired entry starts a fresh lookup", age: 30_000, starts: 2 },
    { name: "expiry discovers the upgrade while the old executable still exists", age: 30_000, upgraded: true, starts: 2 },
    { name: "a miss is retried", miss: true, starts: 2 },
    { name: "a failed lookup is retried", failed: true, starts: 2 },
    { name: "a late success does not replace a newer miss", overlapping: true, starts: 3 },
    { name: "missing executable starts a fresh lookup", removed: true, upgraded: true, starts: 2 },
  ];
  for (const scenario of cases) {
    await context.test(scenario.name, async row => {
      let now = 0;
      row.mock.method(performance, "now", () => now);
      const environment = { path: root };
      let starts = 0;
      let executable = original;
      const releaseFirst = Promise.withResolvers<void>();
      const resolve = () => createWindowsAgentCliResolver(async () => {
        const attempt = ++starts;
        if (attempt === 1 && scenario.overlapping) await releaseFirst.promise;
        if (attempt === 1 && scenario.failed) return { exitCode: 1, stdout: "", stderr: "" };
        const missed = (attempt === 1 && scenario.miss === true) || (attempt === 2 && scenario.overlapping === true);
        const answer = { status: "resolved", path: root, source: missed ? null : executable };
        return { exitCode: 0, stdout: `cairn-task-result:${JSON.stringify(answer)}`, stderr: "" };
      }, environment, "login", environment)(CLI);
      const first = resolve();
      if (scenario.overlapping) {
        const newer = await resolve();
        releaseFirst.resolve();
        assert.equal(newer.found, false);
      }
      assert.equal((await first).found, !scenario.miss && !scenario.failed);
      now = 29_999;
      await resolve();
      if (scenario.removed) await rm(original);
      if (scenario.changedPath) environment.path += ";C:\\other-tools";
      executable = scenario.upgraded ? replacement : original;
      now = scenario.age ?? now;
      const next = await resolve();
      assert.equal(next.found && next.executable, executable);
      assert.equal(starts, scenario.starts);
    });
  }
});

const lookupReply = (source: string | null, exitCode = 0) => ({ exitCode, stderr: "",
  stdout: exitCode === 0 ? `cairn-task-result:${JSON.stringify({ status: "resolved", path: "C:\\cairn-lookup", source })}` : "" });

/** A caller of a shared lookup: what ended its own process, and whether it still has time to wait. */
function sharedCaller(own: boolean, expired = false) {
  const adopted: unknown[] = [];
  return { adopted, ending: () => ({ ownLimit: own, failure: "starter failure" }), adopt: (failure: unknown) => { adopted.push(failure); },
    wait: <Value,>(running: Promise<Value>) => expired ? Promise.resolve(undefined) : running };
}

function sharedLookups() {
  const environment = { PATH: "C:\\cairn-lookup" };
  const replies: PromiseWithResolvers<ReturnType<typeof lookupReply>>[] = [];
  const ask = (caller: ReturnType<typeof sharedCaller>) => createWindowsAgentCliResolver(() => {
    const reply = Promise.withResolvers<ReturnType<typeof lookupReply>>();
    replies.push(reply);
    return reply.promise;
  }, environment, "login", environment, caller)(CLI);
  return { replies, ask };
}

const WINDOWS_CLI = `C:\\cairn-lookup\\${CLI}.exe`;

void test("two Windows lookups at the same time start one process", async () => {
  const { replies, ask } = sharedLookups();
  const asked = [ask(sharedCaller(false)), ask(sharedCaller(false))];
  assert.equal(replies.length, 1);
  replies[0]?.resolve(lookupReply(WINDOWS_CLI));
  assert.deepEqual((await Promise.all(asked)).map(lookup => lookup.found && lookup.executable), [WINDOWS_CLI, WINDOWS_CLI]);
});

void test("a failed shared Windows lookup is shared, then asked again and counted", async () => {
  const { replies, ask } = sharedLookups();
  const joiner = sharedCaller(false);
  const asked = [ask(sharedCaller(false)), ask(joiner)];
  assert.equal(replies.length, 1);
  replies[0]?.resolve(lookupReply(null, 1));
  const [first, second] = await Promise.all(asked);
  assert.equal(first?.found, false);
  assert.deepEqual(second, first);
  assert.deepEqual(joiner.adopted, ["starter failure"]);
  const again = ask(sharedCaller(false));
  assert.equal(replies.length, 2);
  replies[1]?.resolve(lookupReply(null));
  await again;
});

void test("joiners of a lookup that hit its starter's own limit share one new lookup", async () => {
  const { replies, ask } = sharedLookups();
  const joiners = [sharedCaller(false), sharedCaller(false)];
  const starter = ask(sharedCaller(true));
  const joined = joiners.map(ask);
  replies[0]?.resolve(lookupReply(null, 1));
  assert.equal((await starter).found, false);
  await setImmediate();
  assert.equal(replies.length, 2);
  replies[1]?.resolve(lookupReply(WINDOWS_CLI));
  assert.deepEqual((await Promise.all(joined)).map(lookup => lookup.found), [true, true]);
});

void test("a joiner out of time reads a shared Windows lookup as timed out", async () => {
  const { replies, ask } = sharedLookups();
  const starter = ask(sharedCaller(false));
  const joined = ask(sharedCaller(false, true));
  assert.equal(replies.length, 1);
  const late = await joined;
  assert.equal(!late.found && late.timedOut, true);
  replies[0]?.resolve(lookupReply(WINDOWS_CLI));
  assert.equal((await starter).found, true);
});
