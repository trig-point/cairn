import { emitHostOutage } from "./command-telemetry.ts";

/** A planned restart is an outage only when the service was seen running; callers report only after a stop that worked. */
export function hostOutage(environment: Readonly<NodeJS.ProcessEnv>, emit: typeof emitHostOutage = emitHostOutage) {
  let startedAtMs: number | undefined;
  let endedAtMs: number | undefined;
  return {
    stopping(running: boolean): void { startedAtMs = running ? Date.now() : undefined; },
    answered(): void { endedAtMs ??= Date.now(); },
    async report(): Promise<void> {
      if (startedAtMs === undefined || endedAtMs === undefined) return;
      await emit(startedAtMs, endedAtMs - startedAtMs, environment);
    },
  };
}
export type HostOutage = ReturnType<typeof hostOutage>;
