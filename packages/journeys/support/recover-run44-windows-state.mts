#!/usr/bin/env node
import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { archiveWindowsCorpusState, windowsAttemptDirectory, windowsHarnessDirectory } from "./install-windows-attempt.mts";

const attempt = "44960925542-1";

async function readRecord(path: string): Promise<unknown> {
  const entry = await lstat(path);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > 1_048_576 || relative(path, await realpath(path)) !== "") {
    throw new Error("Unverified recovery record");
  }
  return JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/u, "")) as unknown;
}

type ReleasedRecord = {
  run?: string; runner?: string; started?: boolean; productStateInitiallyAbsent?: boolean;
  uninstallCode?: number; previous?: unknown;
  inputs?: { runnerId?: number; computer?: string; answersFile?: string };
  outcomes?: Record<string, string>;
  stageTimes?: { verify?: { cause?: string } };
};

function matchesReleasedAttempt(state: ReleasedRecord, runner: string, computer: string, answers: string): boolean {
  const recordedAnswers = state.inputs?.answersFile;
  return state.run === attempt && state.runner === runner && state.started === true && state.productStateInitiallyAbsent === true
    && state.inputs?.runnerId === 41710 && state.inputs.computer?.toLowerCase() === computer.toLowerCase()
    && typeof recordedAnswers === "string" && isAbsolute(recordedAnswers) && relative(recordedAnswers, answers) === ""
    && state.previous === undefined && state.uninstallCode === 0 && state.outcomes?.uninstall === "success"
    && state.outcomes.verify === "failure" && state.outcomes.restore === "success"
    && state.stageTimes?.verify?.cause === "Unrecognized Windows product state after uninstall";
}

export async function recoverRun44State(profile: string, runner: string, computer: string, report: (message: string) => void): Promise<void> {
  let check = "released-attempt";
  try {
    const harness = windowsHarnessDirectory(profile, attempt);
    const active = await lstat(join(harness, "state.json")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    const state = await readRecord(join(harness, `failed-${attempt}.json`)) as ReleasedRecord;
    const answersPath = join(windowsAttemptDirectory(profile, attempt), "access", "answers.json");
    if (active || !matchesReleasedAttempt(state, runner, computer, answersPath)) throw new Error("Unverified released attempt");
    report(`attempt=${attempt} ${check}=pass`);
    check = "corpus-identity";
    const answers = await readRecord(answersPath) as { answers?: { nodeId?: string } };
    const node = answers.answers?.nodeId;
    if (typeof node !== "string" || !/^[\w.-]+$/u.test(node)) throw new Error("Unverified setup answers");
    const archive = await archiveWindowsCorpusState(profile, attempt, node, true, {
      releasedAttempt: { corpusVerified: () => {
        report(`attempt=${attempt} ${check}=pass`);
        check = "archive";
      } },
    });
    if (!archive) {
      check = "archive";
      throw new Error("No retained state was archived");
    }
    report(`attempt=${attempt} archive=pass unrecordedEntries=${archive.unrecordedEntries}`);
  } catch {
    report(`attempt=${attempt} ${check}=fail`);
    throw new Error("Run 44 recovery failed");
  }
}

export async function readRun44RunnerId(workspace: string): Promise<unknown> {
  const record = await readRecord(join(dirname(dirname(workspace)), ".runner")) as { agentId?: unknown };
  return record.agentId;
}

async function main(): Promise<void> {
  const { COMPUTERNAME: computer, RUNNER_NAME: runner, RUNNER_WORKSPACE: workspace } = process.env;
  let profile: string;
  try {
    if (process.platform !== "win32" || runner !== "cairn-cloud-person" || !computer || !workspace) throw new Error("Wrong recovery runner");
    if (await readRun44RunnerId(workspace) !== 41710) throw new Error("Wrong recovery runner");
    profile = await realpath(homedir());
  } catch {
    console.error(`attempt=${attempt} runner=fail`);
    throw new Error("Unverified recovery runner");
  }
  console.log(`attempt=${attempt} runner=pass`);
  await recoverRun44State(profile, runner, computer, line => console.log(line));
}

const entry = process.argv[1] ? await realpath(process.argv[1]).catch(() => undefined) : undefined;
if (entry !== undefined && relative(entry, await realpath(fileURLToPath(import.meta.url))) === "") {
  await main().catch(() => { process.exitCode = 1; });
}
