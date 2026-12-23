import { settleWindowsHome } from "@cairn/contract/corpus-home-policy";

type PlaneJsonCommand = "director" | "ruling";

const loadCommand = async (command: PlaneJsonCommand) => command === "director"
  ? (await import("./director-command.ts")).runDirectorCommand
  : (await import("./ruling-command.ts")).runRulingCommand;

/** Session hooks wait for these commands, so they start without the modules every other command shares (CAI-6612). */
export async function runPlaneJsonCommand(command: PlaneJsonCommand, args: readonly string[]): Promise<never> {
  let exitCode = 1;
  try {
    await settleWindowsHome(process.env, process.platform);
    const run = await loadCommand(command);
    exitCode = await run(args, {
      stdin: process.stdin, environment: process.env,
      print: (text: string) => new Promise<void>(resolve => { process.stdout.write(text, () => { resolve(); }); }),
      warn: (line: string) => { process.stderr.write(`${line}\n`); },
    });
  } catch (error: unknown) {
    process.stderr.write(`cairn: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  // A hook waits for exit, so a stalled stdin writer or pending DNS lookup must not outlive the output.
  await new Promise<void>(resolve => { process.stderr.write("", () => { resolve(); }); });
  return process.exit(exitCode);
}
