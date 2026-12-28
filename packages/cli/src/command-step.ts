import { admissionClock } from "./admission-probe.ts";

/** Names the step and the elapsed time once a wait passes two seconds. */
export async function step<Value>(name: string, warn: (line: string) => void, work: () => Promise<Value>): Promise<Value> {
  const started = admissionClock.now();
  const cancel = admissionClock.schedule(() => {
    warn(`${name} (${Math.floor((admissionClock.now() - started) / 1_000)}s)`);
  }, 2_000);
  try { return await work(); }
  finally { cancel(); }
}
