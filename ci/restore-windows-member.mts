#!/usr/bin/env node
import { execFile } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { isMainModule } from "../scripts/main-module.mts";

const exec = promisify(execFile);

export type RestoreIo = Readonly<{
  env: NodeJS.ProcessEnv;
  ec2: (...args: string[]) => Promise<string>;
  appendFile: (path: string, text: string) => Promise<void>;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
  log: (line: string) => void;
}>;

const RUNNING_STATES = ["pending", "in-progress", "failing", "failing-detached"];
const DESCRIBE_ATTEMPTS = 3;
const POLL_MILLISECONDS = 10_000;

function required(env: NodeJS.ProcessEnv, name: string, pattern: RegExp): string {
  const value = env[name];
  if (!value || !pattern.test(value)) throw new Error(`Missing or invalid ${name}`);
  return value;
}

function timedOut(task: string): Error {
  return new Error(`AWS Windows member restore ${task} timed out`);
}

async function describeTask(io: RestoreIo, task: string, deadline: number): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await io.ec2("describe-replace-root-volume-tasks", "--replace-root-volume-task-ids", task,
        "--query", "ReplaceRootVolumeTasks[0].TaskState", "--output", "text");
    } catch (error) {
      if (attempt >= DESCRIBE_ATTEMPTS) throw error;
      if (io.now() + POLL_MILLISECONDS >= deadline) throw timedOut(task);
      io.log(`AWS Windows member restore ${task}: describe failed (${error instanceof Error ? error.message : String(error)}), retrying`);
      await io.sleep(POLL_MILLISECONDS);
    }
  }
}

async function waitForRestore(io: RestoreIo, task: string, started: number): Promise<void> {
  const deadline = started + 12 * 60_000;
  while (io.now() < deadline) {
    const state = await describeTask(io, task, deadline);
    io.log(`AWS Windows member restore ${task}: ${state} (${Math.floor((io.now() - started) / 1000)}s elapsed)`);
    if (state === "succeeded" && io.now() <= deadline) return;
    if (state === "succeeded") break;
    if (!RUNNING_STATES.includes(state)) throw new Error(`AWS Windows member restore ${task} did not succeed (${state})`);
    await io.sleep(POLL_MILLISECONDS);
  }
  throw timedOut(task);
}

export async function restore(io: RestoreIo): Promise<void> {
  const instance = required(io.env, "CAIRN_AWS_WINDOWS_MEMBER_INSTANCE_ID", /^i-[0-9a-f]{17}$/u);
  const snapshot = required(io.env, "CAIRN_AWS_WINDOWS_MEMBER_SNAPSHOT_ID", /^snap-[0-9a-f]{17}$/u);
  const run = required(io.env, "GITHUB_RUN_ID", /^\d+$/u);
  const attempt = required(io.env, "GITHUB_RUN_ATTEMPT", /^[1-9]\d*$/u);
  const output = required(io.env, "GITHUB_OUTPUT", /\S/u);
  const summary = required(io.env, "GITHUB_STEP_SUMMARY", /\S/u);
  for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]) required(io.env, name, /\S/u);

  const cleanup = io.env.CAIRN_MEMBER_RESTORE_PHASE === "cleanup";
  const started = io.now();
  io.log("Restoring the AWS Windows member root snapshot (0s elapsed)");
  const task = await io.ec2("create-replace-root-volume-task", "--instance-id", instance, "--snapshot-id", snapshot,
    "--delete-replaced-root-volume", "--client-token", `cairn-member-${run}-${attempt}${cleanup ? "-cleanup" : ""}`,
    "--query", "ReplaceRootVolumeTask.ReplaceRootVolumeTaskId", "--output", "text");
  if (!/^replacevol-[0-9a-f]+$/u.test(task)) throw new Error("AWS did not return a root volume replacement task ID");
  await io.appendFile(summary, `AWS Windows member restore started (${task}).\n`);
  await waitForRestore(io, task, started);
  await io.appendFile(summary, `AWS Windows member snapshot restored (${task}).\n`);
  await io.appendFile(output, `attempt=${attempt}\n`);
}

const isEntryPoint = isMainModule(process.argv[1], import.meta.url);
if (isEntryPoint) {
  const started = process.hrtime.bigint();
  try {
    await restore({
      env: process.env,
      ec2: async (...args) => (await exec("aws", ["ec2", ...args, "--region", "us-east-1", "--no-cli-pager", "--no-cli-auto-prompt"], {
        timeout: 30_000, windowsHide: true,
      })).stdout.trim(),
      appendFile,
      now: () => performance.now(),
      sleep: async (milliseconds) => { await setTimeout(milliseconds); },
      log: (line) => console.log(line),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    await emitHelperRun("restore-windows-member.mts", started, Number(process.exitCode ?? 0), process.env);
  }
}
