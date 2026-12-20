#!/usr/bin/env node
import { loadConfig } from "@cairn/contract/config";
import { listenForWindowsStop, type WindowsStopListener } from "@cairn/host-service";
import { systemClock } from "./clock.ts";
import { MODEL_RELAY_STARTUP_FAILURES, modelRelayConfig } from "./config.ts";
import { RegistryFollower, type FollowerLogEntry } from "./follower.ts";
import { startModelRelay, type ModelRelay, type RelayLogEntry } from "./relay.ts";

function writeLog(entry: RelayLogEntry | FollowerLogEntry | Readonly<{ event: string; reason: string }>): void {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

/**
 * Every exit path stops the follower's polling timer and closes the relay, so nothing keeps the
 * process alive and the supervisor sees it exit and restarts it.
 */
async function main(): Promise<void> {
  let follower: RegistryFollower | undefined;
  let relay: ModelRelay | undefined;
  let stopping = false;
  let stopPipe: WindowsStopListener | undefined;
  const stop = async (exitCode: number): Promise<void> => {
    process.exitCode = exitCode;
    stopPipe?.close();
    follower?.stop();
    try {
      await relay?.close();
    } catch {
      process.exitCode = 1;
    }
  };
  const onSignal = (): void => {
    if (stopping) return;
    stopping = true;
    void stop(0);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  // A scheduled task cannot signal its program, so a Windows stop asks through this pipe instead.
  if (process.platform === "win32") stopPipe = listenForWindowsStop(onSignal);
  try {
    const { settings, statePath } = modelRelayConfig(await loadConfig());
    follower = new RegistryFollower({ statePath, clock: systemClock, log: writeLog });
    await follower.start();
    if (!stopping) relay = await startModelRelay({ settings, authority: follower, log: writeLog });
    // A signal that arrived mid-startup found nothing to close yet; close what started since.
    if (stopping) await stop(0);
  } catch (error: unknown) {
    const known: readonly string[] = MODEL_RELAY_STARTUP_FAILURES;
    const reason = error instanceof Error && known.includes(error.message) ? error.message : "model-relay-startup-unavailable";
    writeLog({ event: "startup-failed", reason });
    stopping = true;
    await stop(1);
  }
}

void main();
