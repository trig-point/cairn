// Long enough for a loaded machine to finish an ordinary teardown, short beside the 8-minute CI step.
export const EXIT_GRACE_MS = 5_000;

type Output = { write(text: string, written: () => void): unknown; readonly _handle?: object | null | undefined };

export type RunnerHost = {
  readonly stdin: { readonly isTTY?: boolean; readonly _handle?: object | null | undefined };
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
  const streams = [host.stdin, host.stdout, host.stderr].map((stream) => `${stream._handle?.constructor.name ?? ""}Wrap`);
  const open = [...host.activeResources()];
  for (const stream of streams) {
    const own = open.indexOf(stream);
    if (own >= 0) open.splice(own, 1);
  }
  const counts = new Map<string, number>();
  for (const kind of open) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return [...counts].map(([kind, count]) => `${kind}=${String(count)}`).join(" ") || "nothing listed, yet the runner had not ended";
}

/** Ends a runner that something still holds open: names what, waits for both outputs, then exits. */
export function endWebTestRunner(exitCode: number, host: RunnerHost = processHost): void {
  host.afterGrace(() => {
    let unwritten = 2;
    // A write calls back once it and everything queued before it has left the process.
    const written = (): void => {
      unwritten -= 1;
      if (unwritten === 0) host.exit(exitCode);
    };
    host.stderr.write(`WEB_TEST_RUNNER_STILL_OPEN ${leftOpen(host)}\n`, written);
    host.stdout.write("", written);
  });
}
