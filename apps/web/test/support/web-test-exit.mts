// Long enough for a loaded machine to finish an ordinary teardown, short beside the 8-minute CI step.
export const EXIT_GRACE_MS = 5_000;

type Handle = { readonly constructor?: { readonly name: string } } | null | undefined;
type Output = { write(text: string, written: () => void): unknown; on(event: "error", listener: () => void): unknown; readonly _handle?: Handle };

export type RunnerHost = {
  readonly stdin: { readonly isTTY?: boolean; readonly _handle?: Handle };
  readonly stdout: Output;
  readonly stderr: Output;
  activeResources(): readonly string[];
  afterGrace(run: () => void): void;
  exit(code: number): void;
};

const processHost: RunnerHost = {
  get stdin() { return process.stdin; },
  stdout: process.stdout,
  stderr: process.stderr,
  activeResources: () => process.getActiveResourcesInfo(),
  // Unreferenced, so a runner with nothing left open ends by itself and prints nothing.
  afterGrace: (run) => { setTimeout(run, EXIT_GRACE_MS).unref(); },
  exit: (code) => { process.exit(code); },
};

/** The kinds of resources still listed, without the runner's own piped or terminal streams. */
function leftOpen(host: RunnerHost): string {
  // Read the streams before the list: opening stdin adds a listed pipe that holds nothing open.
  const streams = [host.stdin, host.stdout, host.stderr].map((stream) => `${stream._handle?.constructor?.name ?? ""}Wrap`);
  const open = [...host.activeResources()];
  for (const stream of streams) {
    const own = open.indexOf(stream);
    if (own >= 0) open.splice(own, 1);
  }
  const counts = new Map<string, number>();
  for (const kind of open) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return [...counts].map(([kind, count]) => `${kind}=${String(count)}`).join(" ") || "nothing listed, yet the runner had not ended";
}

/** For cleanup after a test batch: a line written to a lost reader must not fail the run. */
export function tolerateLostReader(host: RunnerHost = processHost): void {
  for (const output of [host.stdout, host.stderr]) output.on("error", () => {});
}

/** Ends a runner that something still holds open: names what, waits for both outputs, then exits. */
export function endWebTestRunner(exitCode: number, host: RunnerHost = processHost): void {
  let unfinished = 2;
  // A write calls back once it has left the process. A lost reader also counts, and must not change the result.
  const finisher = (output: Output): (() => void) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      unfinished -= 1;
      if (unfinished === 0) host.exit(exitCode);
    };
    output.on("error", finish);
    return finish;
  };
  const stdoutDone = finisher(host.stdout);
  const stderrDone = finisher(host.stderr);
  host.afterGrace(() => {
    host.stderr.write(`WEB_TEST_RUNNER_STILL_OPEN ${leftOpen(host)}\n`, stderrDone);
    host.stdout.write("", stdoutDone);
  });
}
