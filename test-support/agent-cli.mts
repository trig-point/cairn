import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export function writeFixtureLoginShell(path: string, profile = ""): Promise<void> {
  return writeFile(path, `#!/bin/sh\n${profile}\nexec /bin/bash --noprofile --norc "$@"\n`, { mode: 0o755 });
}

/** An agy that is missing, fails or answers nothing, and the reason setup gives when it goes on without it. */
export const UNUSABLE_AGY = [
  { state: "missing", script: undefined, reason: "missing" },
  { state: "broken", script: "#!/bin/sh\nexit 1\n", reason: "cannot verify" },
  { state: "silent", script: "#!/bin/sh\nexit 0\n", reason: "unexpected version (empty output)" },
] as const;

/** A login shell that starts a worker holding stdout, then exits fatally. */
export async function fatalShellHoldingStdout(context: TestContext, home: string, shell: string) {
  const own = await mkdtemp(join(tmpdir(), "cairn-worker-"));
  const gate = join(own, "gate");
  await writeFile(shell, `#!/bin/sh\n/usr/bin/mkfifo "${gate}" || exit 3\n/bin/cat "${gate}" &\nprintf '%s' "$!" > "${gate}.pid"\nexit 2\n`, { mode: 0o755 });
  const worker = async () => {
    const pid = Number(await readFile(`${gate}.pid`, "utf8"));
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    return pid;
  };
  context.after(async () => {
    try { process.kill(await worker(), "SIGKILL"); }
    catch (error) { if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
    await rm(own, { recursive: true, force: true });
  });
  return { environment: { HOME: home, SHELL: shell, PATH: home }, worker };
}

export async function loginShellAgent(home: string, agent: "claude" | "codex", source: string) {
  const bin = join(home, "agent-bin");
  const executable = join(bin, agent);
  const shell = join(home, "login-shell");
  await mkdir(bin, { recursive: true });
  await writeFixtureLoginShell(shell, 'export PATH="$HOME/agent-bin:$PATH"');
  await writeFile(executable, `#!/usr/bin/env node\nif (!process.env.PATH.split(":").includes(${JSON.stringify(bin)})) process.exit(2);\n${source}\n`, { mode: 0o755 });
  return { executable, environment: { HOME: home, SHELL: shell, PATH: home } };
}

export function fixtureAgentResolution(command: string, directory = "/fixture/agent-bin") {
  return Promise.resolve({ found: true as const, command, directory, executable: join(directory, command), environment: { PATH: directory } });
}
