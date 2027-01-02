import { settleWindowsHome } from "@cairn/contract/corpus-home-policy";

type PlaneJsonCommand = "director" | "ruling" | "lane parent" | "agent inbox" | "agent list" | "agent previous-conversation";
type PlaneJsonIo = Readonly<{
  stdin: NodeJS.ReadStream; environment: NodeJS.ProcessEnv;
  print(text: string): Promise<void>; warn(line: string): void;
}>;

async function loadCommand(command: PlaneJsonCommand): Promise<(args: readonly string[], io: PlaneJsonIo) => Promise<number>> {
  if (command === "agent inbox") return (await import("./agent-inbox.ts")).runAgentInboxCommand;
  if (command === "agent list") return (await import("./agent-inbox.ts")).runAgentListCommand;
  if (command === "agent previous-conversation") return (await import("./agent-inbox.ts")).runAgentPreviousConversationCommand;
  if (command === "director") return (await import("./director-command.ts")).runDirectorCommand;
  if (command === "ruling") return (await import("./ruling-command.ts")).runRulingCommand;
  const [{ runLaneParentCommand }, { connectLanePlane }] = await Promise.all([import("./lane-parent.ts"), import("./lane-set-parent.ts")]);
  return async (args, { environment, print, warn }) => {
    const written: Promise<void>[] = [];
    const exitCode = await runLaneParentCommand(args, {
      environment, warn, print: line => { written.push(print(`${line}\n`)); },
      connect: (signal, report) => connectLanePlane(environment, signal, report),
    });
    // The process exits on return, so a line still on its way to stdout would be lost.
    await Promise.all(written);
    return exitCode;
  };
}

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
