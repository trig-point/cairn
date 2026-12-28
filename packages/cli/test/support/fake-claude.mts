#!/usr/bin/env node
import { appendFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const home = process.env.HOME!;
const args = process.argv.slice(2);
// Read before the first write: outside its tests there is no plan, and this must not touch a real home folder.
const plan = JSON.parse(readFileSync(join(home, "fake-plan.json"), "utf8")) as { exit?: number; stdout?: string; stderr?: string; signal?: boolean; acknowledged?: boolean }[];
const log = join(home, "fake-claude.jsonl");
const count = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).length : 0;
// Node adds NODE_V8_COVERAGE to every child while coverage runs, and no launch allowlist can remove it.
const environmentNames = Object.keys(process.env).filter((name) => name !== "NODE_V8_COVERAGE");
appendFileSync(log, `${JSON.stringify({ args, environmentNames })}\n`);
if (args.includes("get") || args.includes("list")) { process.stderr.write("Forbidden read\n"); process.exit(97); }
const step = plan[count];
if (step === undefined) { process.stderr.write("Unexpected call\n"); process.exit(98); }
if (step.signal) process.kill(process.pid, "SIGKILL");
const acknowledgement = args[1] === "remove"
  ? `Removed MCP server cairn-corpus from user config\nFile modified: ${join(process.env.CLAUDE_CONFIG_DIR ?? home, ".claude.json")}\n`
  : "Added stdio MCP server cairn-corpus to user config\n";
process.stdout.write(step.acknowledged ? acknowledgement : step.stdout ?? "");
process.stderr.write(step.stderr ?? "");
process.exitCode = step.exit ?? 0;
