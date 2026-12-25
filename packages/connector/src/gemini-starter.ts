import { spawn } from "node:child_process";
import { link, readFile, rename, truncate } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { childEnvironment } from "./child-environment.ts";
import { writeFileDurably } from "./durable-write.ts";
import type { GeminiStarterRecord } from "./gemini-agent-proof.ts";
import { argvDigest } from "./managed-pane-launch.ts";

/** What the connector leaves for the starter in `<id>.args.json`. It holds values, so no error may quote it. */
export type GeminiStarterArguments = Readonly<{
  executable: string;
  args: readonly string[];
  set: Readonly<Record<string, string>>;
  unset: readonly string[];
}>;

const ARGUMENTS_SUFFIX = ".args.json";

/**
 * Whoever links the arguments file to its one `.taken` name owns it: the starter or a cancel. A rename
 * can't decide this, because Windows lets two renames of one file to two names both succeed.
 */
export async function takeGeminiArguments(argumentsFile: string): Promise<boolean> {
  try {
    await link(argumentsFile, `${argumentsFile.slice(0, -ARGUMENTS_SUFFIX.length)}.taken`);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "EEXIST" || code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Runs in the pane as agy's parent. It takes its arguments file first, so a cancelled or used file
 * can't run again, and resolves with agy's exit code.
 */
export async function runGeminiStarter(argumentsFile: string, environment: NodeJS.ProcessEnv = process.env,
  report: (message: string) => void = message => { process.stderr.write(`${message}\n`); }): Promise<number> {
  const refuse = (message: string, error?: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    report(code === undefined ? message : `${message} (${code})`);
    return 1;
  };
  if (!argumentsFile.endsWith(ARGUMENTS_SUFFIX)) return refuse("Cairn: this is not a Gemini arguments file.");
  const stem = argumentsFile.slice(0, -ARGUMENTS_SUFFIX.length);
  const claim = `${stem}.claim-${process.pid}`;
  try {
    if (!await takeGeminiArguments(argumentsFile)) return refuse("Cairn: this Gemini launch was already used or cancelled.");
    await rename(argumentsFile, claim);
    // Whoever gave up on this launch holds this name already.
    await link(claim, `${stem}.go`);
  } catch (error) { return refuse("Cairn: the Gemini arguments file could not be taken.", error); }
  let request: GeminiStarterArguments;
  try {
    const text = await readFile(claim, "utf8");
    // Emptied, not removed: the values leave both of the file's names while agy runs.
    await truncate(claim).catch((error: unknown) => { refuse("Cairn: the Gemini arguments file could not be emptied.", error); });
    request = JSON.parse(text) as GeminiStarterArguments;
  }
  // A parse error quotes the text it failed on, so only its code is reported.
  catch (error) { return refuse("Cairn: the Gemini arguments file could not be read.", error); }
  const clockBeforeStartMs = Date.now();
  // Ctrl+C and Ctrl+Break reach every process of the console: agy answers them, and this parent stays.
  const stay = () => {};
  process.on("SIGINT", stay).on("SIGBREAK", stay);
  try {
    return await new Promise<number>(resolve => {
      const child = spawn(request.executable, request.args, {
        env: childEnvironment(environment, request.set, request.unset), stdio: "inherit", windowsHide: true,
      });
      child.once("spawn", () => {
        const record: GeminiStarterRecord = { processId: child.pid!, clockBeforeStartMs, clockAfterStartMs: Date.now(),
          argvDigest: argvDigest([request.executable, ...request.args]) };
        const written = writeFileDurably(`${stem}.record.json`, JSON.stringify(record), 0o600);
        // agy runs on; without a record the connector never counts it as proven.
        if (!written.written) report("Cairn: the record of this Gemini launch could not be written.");
      });
      child.once("error", error => { resolve(refuse("Cairn: agy could not be run.", error)); });
      child.once("exit", code => { resolve(code ?? 1); });
    });
  } catch (error) { return refuse("Cairn: agy could not be run.", error); }
  finally { process.off("SIGINT", stay).off("SIGBREAK", stay); }
}

if (process.argv[1] !== undefined && realpathSync.native(fileURLToPath(import.meta.url)) === realpathSync.native(process.argv[1])) {
  process.exitCode = await runGeminiStarter(process.argv[2] ?? "");
}
