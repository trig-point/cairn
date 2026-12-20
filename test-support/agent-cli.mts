import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export function writeFixtureLoginShell(path: string, profile = ""): Promise<void> {
  return writeFile(path, `#!/bin/sh\n${profile}\nexec /bin/bash --noprofile --norc "$@"\n`, { mode: 0o755 });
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
