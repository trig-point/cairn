#!/usr/bin/env node
import { writeSync } from "node:fs";
import { dirname } from "node:path";
import { withSharedPowerShell, type WindowsStopListener } from "@cairn/host-service";
import { fileURLToPath } from "node:url";
import type { FleetReloadOutcome } from "./connector-uplink/registry-reload.ts";
import type { RequestedReloadResult } from "./connector-uplink/registry-reload-report.ts";
import { armShutdownDeadline } from "./shutdown.ts";

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One line per reload, and an apply phase that could not finish says so rather than reading as a success. */
function describeReloadOutcome(outcome: FleetReloadOutcome): string {
  if (outcome.kind === "refused") {
    return `fleet registry reload refused: ${outcome.reason}`;
  }
  const counts = `added ${outcome.added.length}, removed ${outcome.removed.length}, rotated ${outcome.rotated.length}`;
  if (outcome.kind === "applied") {
    return `fleet registry generation ${outcome.generation} applied (${counts})`;
  }
  return `fleet registry generation ${outcome.generation} applied with ${outcome.failures.length} failed effect(s) (${counts}): ${outcome.failures.join("; ")}`;
}

/** A line for each request that changed something or was refused; quiet when there was nothing to do. */
function describeRequestedReload(result: RequestedReloadResult): string | undefined {
  if (result.kind === "no-request" || result.kind === "already-handled") return undefined;
  if (result.kind === "refused") return `fleet registry reload request refused: ${result.cause}`;
  return describeReloadOutcome(result.outcome);
}

/** Undefined when the release's files cannot be read; the server runs without it. */
async function readRuntimeDigest(releaseRoot: string): Promise<string | undefined> {
  try {
    const { readSidecarRuntimeDigest, readSidecarRuntimeDigestParallel } = await import("@cairn/contract/config");
    return process.platform === "win32" ? await readSidecarRuntimeDigestParallel(releaseRoot) : readSidecarRuntimeDigest(releaseRoot);
  } catch {
    process.stdout.write("cairn-sidecar: fleet reload reporting degraded: runtime-unavailable\n");
    return undefined;
  }
}

async function main(): Promise<void> {
  const { listenForWindowsStop } = await import("@cairn/host-service");
  const { readHostUpdateHold } = await import("@cairn/contract/host-state-list");
  const { loadConfig, readBootstrapUrl, readCommitCount, readReleaseBuild, resolveLaneTemplatesPath, resolveFleetStatePath } = await import("@cairn/contract/config");
  const { ExactReloadConfigError, captureRegistryReloadReporter, createRequestedReload, readExactReloadConfig, reportRegistryReload } = await import("./connector-uplink/registry-reload-report.ts");
  const { startRegistryReloadTrigger } = await import("./connector-uplink/registry-reload-trigger.ts");
  const { NotHostError, requireHostStart } = await import("./host-start.ts");
  const { startHostMoveRecovery, waitForHostMoveRecovery } = await import("./move-record-route.ts");
  let announceStopped!: () => void;
  const stopped = new Promise<void>((resolve) => { announceStopped = resolve; });
  let closePromise: Promise<void> | undefined;
  let closeSidecar: (() => Promise<void>) | undefined;
  let shutdownRequested = false;
  let shutdownMessageSent = false;
  let stopPipe: WindowsStopListener | undefined;
  const shutdown = new AbortController();
  const close = (): void => {
    stopPipe?.close();
    shutdown.abort();
    if (!shutdownRequested) {
      // Written synchronously: process.exit would drop a line still queued for a piped stderr.
      armShutdownDeadline((code) => process.exit(code), (line) => { writeSync(2, line); });
    }
    shutdownRequested = true;
    if (closeSidecar === undefined) {
      return;
    }
    closePromise ??= closeSidecar().catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
    announceStopped();
    if (!shutdownMessageSent && process.send !== undefined) {
      shutdownMessageSent = true;
      setImmediate(() => {
        process.send?.("cairn-sidecar-shutdown-requested");
      });
    }
  };
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
  // A scheduled task cannot signal its program, so a Windows stop asks through this pipe instead.
  if (process.platform === "win32") stopPipe = listenForWindowsStop(close);
  let reloadFleet: (() => Promise<void>) | undefined;
  // Caught here as well as inside: an unexpected rejection at this boundary has nobody left to
  // report it, and the process would take the trigger's failure as its own (F4).
  const runReload = async (): Promise<void> => {
    await reloadFleet?.().catch((error: unknown) => {
      process.stdout.write(
        `cairn-sidecar: fleet registry reload failed unexpectedly: ${describeError(error)}\n`,
      );
    });
  };
  // A signal handler, so the registry is re-read without a restart: a machine the change does not
  // touch keeps its legs, while a removed or rotated credential loses its own. A reload arriving
  // before the sidecar is composed has nothing to re-read yet. Windows has no SIGHUP; see below.
  process.on("SIGHUP", () => {
    void runReload();
  });

  {
    const config = await loadConfig();
    if (Object.hasOwn(config.feed, "reconnectAttempts")) {
      process.stderr.write(
        'cairn-sidecar: warning: config key "feed.reconnectAttempts" has no effect; remove it because the herdr feed retries for the process lifetime with capped exponential backoff\n',
      );
    }
    // Before the import that opens stores: a machine that is not the host opens none.
    const report = (line: string) => { process.stderr.write(`cairn-sidecar: ${line}\n`); };
    const startup = { nodeId: config.daemon.nodeId, uplinkHostname: config.tunnel.uplinkHostname, environment: process.env,
      signal: shutdown.signal, report };
    let hostStart = await requireHostStart(startup).catch(error => { if (!(error instanceof NotHostError)) throw error; return error; });
    if (hostStart instanceof NotHostError) {
      const recovery = await hostStart.recover(() => startHostMoveRecovery(config, process.env, report));
      closeSidecar = () => recovery.close();
      report("Answering the host move while the host is switching.");
      try {
        await waitForHostMoveRecovery(startup.nodeId, startup.environment, shutdown.signal, report);
      } finally { await recovery.close(); }
      if (shutdownRequested) { await closePromise; return; }
      closeSidecar = undefined;
      hostStart = await requireHostStart(startup);
    }
    const { composeSidecar } = await import("./compose.ts");
    const warnOfRelease = (message: string) => { process.stderr.write(`cairn-sidecar: warning: ${message}\n`); };
    const releaseBuild = readReleaseBuild(dirname(fileURLToPath(import.meta.url)), warnOfRelease);
    const hold = await readHostUpdateHold(dirname(resolveFleetStatePath(undefined)), releaseBuild, config.daemon.nodeId,
      error => warnOfRelease(String(error)));
    const releaseRoot = fileURLToPath(new URL("../../../", import.meta.url));
    // Only reload reports use it, so the server listens without waiting for a slow disk.
    const readingDigest = readRuntimeDigest(releaseRoot);
    const sidecar = await composeSidecar(config, {
      hostNumber: hostStart.number,
      hostSince: hostStart.since,
      releaseBuild,
      ...(hold.kind === "hold" ? { updateHold: hold } : {}),
      bootstrapUrl: readBootstrapUrl(releaseRoot, releaseBuild, warnOfRelease),
      commitCount: readCommitCount(releaseRoot, releaseBuild, warnOfRelease) ?? undefined,
      laneTemplatesPath: resolveLaneTemplatesPath(),
    });
    let reloadTrigger: Awaited<ReturnType<typeof startRegistryReloadTrigger>> | undefined;
    // Set before the wait for the digest, so a stop during a slow read closes the sidecar at once.
    closeSidecar = async () => {
      reloadTrigger?.close();
      await sidecar.close();
    };
    if (shutdownRequested) close();
    if (!shutdownRequested && process.connected) {
      process.send?.({ type: "cairn-sidecar-listening", browserPort: sidecar.address.port, uplinkPort: sidecar.connectorUplink?.address().port }, (error) => {
        if (error) process.stderr.write(`cairn-sidecar: could not report listening ports: ${error.message}\n`);
      });
    }
    reloadFleet = async (): Promise<void> => {
      if (sidecar.updateHeld()) { warnOfRelease("The host is still starting"); return; }
      // Re-read from disk, because a registry row edited in the file is the whole point of the
      // signal; a load that fails keeps the registry that is live.
      let next: Awaited<ReturnType<typeof readExactReloadConfig>>;
      try {
        next = await readExactReloadConfig(process.env);
      } catch (error: unknown) {
        sidecar.invalidateLaneAdmissionConfig();
        const failure = error instanceof ExactReloadConfigError ? error : new ExactReloadConfigError("unavailable");
        const status = await reportRegistryReload(process.env, failure.configDigest, await readingDigest, {
          kind: "refused", reason: failure.message, cause: failure.cause,
        });
        process.stdout.write(`cairn-sidecar: fleet registry reload refused: ${failure.message}\n`);
        if (status.kind === "degraded") {
          process.stdout.write(`cairn-sidecar: fleet reload reporting degraded: ${status.cause}\n`);
        }
        return;
      }
      const reporter = await captureRegistryReloadReporter(process.env, next.configDigest, await readingDigest);
      const outcome = await sidecar.reloadFleet(next.config, next.configDigest);
      const status = await reporter(outcome);
      process.stdout.write(`cairn-sidecar: ${describeReloadOutcome(outcome)}\n`);
      if (status.kind === "degraded") {
        process.stdout.write(`cairn-sidecar: fleet reload reporting degraded: ${status.cause}\n`);
      }
    };
    await sidecar.opened;
    if (shutdownRequested) { await closePromise; return; }
    // Windows: the request is the trigger, so the registry is applied only for a checked, matching request.
    const requestedReload = createRequestedReload({ environment: process.env, releaseDigest: await readingDigest,
      onConfigUnavailable: sidecar.invalidateLaneAdmissionConfig, apply: (next, digest) => sidecar.reloadFleet(next, digest) });
    try {
      reloadTrigger = await startRegistryReloadTrigger(process.env, async () => {
        const result = await requestedReload();
        const line = describeRequestedReload(result);
        if (line !== undefined) process.stdout.write(`cairn-sidecar: ${line}\n`);
        const status = result.kind === "applied" || result.kind === "refused" ? result.status : undefined;
        if (status?.kind === "degraded") process.stdout.write(`cairn-sidecar: fleet reload reporting degraded: ${status.cause}\n`);
      }, {
        onError: (error) => {
          process.stdout.write(`cairn-sidecar: fleet reload trigger: ${describeError(error)}\n`);
        },
        onStopped: (error) => {
          process.stderr.write(`cairn-sidecar: fleet reload trigger stopped; restart the sidecar to admit members: ${describeError(error)}\n`);
        },
      });
    } catch (error: unknown) {
      process.stdout.write(`cairn-sidecar: fleet reload trigger unavailable: ${describeError(error)}\n`);
    }
    // A stop that came while the trigger started found none to close.
    if (shutdownRequested) reloadTrigger?.close();
    const stopAsFault = (error: unknown): void => {
      process.stderr.write(`${describeError(error)}\n`);
      process.exitCode = 1;
      close();
    };
    void hostStart.untilAnswered().then((fault) => { if (fault !== undefined) stopAsFault(fault); }, stopAsFault);
  }
  await stopped;
  await closePromise;
}

const starting = process.argv[2] === "--rehearsal"
  ? import("./rehearsal.ts").then(({ rehearse }) => rehearse(process.env.CAIRN_REHEARSAL_ROOT, Number(process.argv[3])))
  : withSharedPowerShell(main);

void starting.catch((error: unknown) => {
  // Failed composition can leave handles open; exit after the shared helper closes so supervision restarts us.
  process.stderr.write(`${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}\n`, () => {
    process.exit(1);
  });
});
