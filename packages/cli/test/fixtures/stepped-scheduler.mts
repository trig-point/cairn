import { appendFileSync, readFileSync } from "node:fs";
import type { Scheduler } from "../../src/backup/git.ts";
import { RUN_DEADLINE_MILLISECONDS, TERMINATION_GRACE_MILLISECONDS } from "../../src/backup/deadline-controller.ts";

/**
 * A scheduler whose callbacks run only when the test writes `fire <name>` into the control file,
 * so a deadline test never waits on the clock. Each `fire <name>` line runs one scheduling of that
 * name, so a callback scheduled again (a group re-poll) needs another line. Each scheduling and
 * cancellation is logged.
 */
export function fileSteppedScheduler(controlPath: string, logPath: string): Scheduler {
  const pending = new Map<string, () => void>();
  const fired = new Map<string, number>();
  setInterval(() => {
    let lines: string[] = [];
    try {
      lines = readFileSync(controlPath, "utf8").split("\n");
    } catch {
      return;
    }
    for (const [name, callback] of [...pending]) {
      const requested = lines.filter((line) => line === `fire ${name}`).length;
      const used = fired.get(name) ?? 0;
      if (requested <= used) continue;
      fired.set(name, used + 1);
      pending.delete(name);
      callback();
    }
  }, 20);
  return (delayMilliseconds, callback) => {
    const name = delayMilliseconds === RUN_DEADLINE_MILLISECONDS ? "deadline" : delayMilliseconds === TERMINATION_GRACE_MILLISECONDS ? "grace" : `after-${String(delayMilliseconds)}`;
    pending.set(name, callback);
    appendFileSync(logPath, `scheduled ${name}\n`);
    return () => {
      if (pending.delete(name)) appendFileSync(logPath, `cancelled ${name}\n`);
    };
  };
}
