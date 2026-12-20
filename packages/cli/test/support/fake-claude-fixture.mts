import { copyFile, readFile, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";

export type FakeClaudeStep = { exit?: number; stdout?: string; stderr?: string; signal?: boolean; acknowledged?: boolean };

export async function fakeClaudeFixture(home: string, environmentNode = false) {
  const source = await readFile(new URL("./fake-claude.mts", import.meta.url), "utf8");
  const executable = join(home, "fake-claude.mts");
  await writeFile(executable, environmentNode ? source : source.replace("#!/usr/bin/env node", `#!${process.execPath}`), { mode: 0o700 });
  const plan = async (...steps: FakeClaudeStep[]) => {
    await writeFile(join(home, "fake-plan.json"), JSON.stringify(steps));
    await writeFile(join(home, "fake-claude.jsonl"), "");
  };
  const calls = async () => (await readFile(join(home, "fake-claude.jsonl"), "utf8")).trim().split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as { args: string[]; environment: Record<string, string> });
  const copyExecutable = async (destination: string) => {
    const loader = join(dirname(destination), "fake-executable-loader.mts");
    await copyFile(new URL("./fake-executable-loader.mts", import.meta.url), loader);
    await writeFile(destination, stripTypeScriptTypes(source).replace("#!/usr/bin/env node", `#!${process.execPath} ${loader}`), { mode: 0o700 });
  };
  return { executable, plan, calls, copyExecutable };
}
