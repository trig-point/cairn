import { writeSync } from "node:fs";

import { STOP_MILLISECONDS, STOP_TIMEOUT, type createReviewAdapter } from "./adapter.ts";
import { GATEWAY_UNAVAILABLE, type Clock } from "./request-policy.ts";

type ServiceAdapter = Pick<ReturnType<typeof createReviewAdapter>, "start" | "stop">;

const stopClock: Clock = {
  after(milliseconds, run) {
    const timer = setTimeout(run, milliseconds);
    return () => clearTimeout(timer);
  },
};

function tryWrite(fd: number, line: string): boolean {
  try { return writeSync(fd, line) === Buffer.byteLength(line); }
  catch { return false; }
}

function writeStatus(status: string): boolean {
  const line = `review-adapter: ${status}\n`;
  return tryWrite(1, line) || tryWrite(2, line);
}

export async function serve(loadAdapter: () => ServiceAdapter, { clock = stopClock } = {}) {
  let adapter: ServiceAdapter;
  let stopping = false;

  async function stop() {
    if (stopping) return;
    stopping = true;
    const cancel = clock.after(STOP_MILLISECONDS, () => {
      writeStatus(STOP_TIMEOUT.message);
      process.exit(1);
    });
    let status = "stopped";
    let exitCode = 0;
    try {
      await adapter.stop();
    } catch (error) {
      status = error === STOP_TIMEOUT ? STOP_TIMEOUT.message : "adapter-stop-failed";
      exitCode = 1;
    }
    cancel();
    writeStatus(status);
    process.exit(exitCode);
  }

  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
  try {
    adapter = loadAdapter();
    await adapter.start();
  } catch (error) {
    if (stopping) return;
    stopping = true;
    const unavailable = error === GATEWAY_UNAVAILABLE;
    writeStatus(unavailable ? GATEWAY_UNAVAILABLE.message : "startup-failed");
    process.exit(unavailable ? 69 : 1);
  }
  if (!stopping) writeStatus("listening");
}
