import { watch } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { resolveRegistryReloadPaths } from "@cairn/contract/config";

export type RegistryReloadTrigger = Readonly<{ close(): void }>;

/** Calls `onEntry` with the name of each entry created, renamed or changed in `directory`. */
type DirectoryWatch = (directory: string, onEntry: (name: string | null) => void, onError: (error: unknown) => void) => Readonly<{ close(): void }>;

export type RegistryReloadTriggerOptions = Readonly<{
  platform?: NodeJS.Platform;
  watch?: DirectoryWatch;
  makeDirectory?: (path: string) => Promise<unknown>;
  /** Told about a reconcile that rejected and a watcher that failed; neither stops later requests. */
  onError?: (error: unknown) => void;
  /** Told when a failed watcher could not be recreated, so no later request will be seen. */
  onStopped?: (error: unknown) => void;
}>;

const ANY_ATTEMPT = "00000000-0000-0000-0000-000000000000";
/** A watcher that fails this many times in a row, with no event between, is given up on. */
const RECREATION_LIMIT = 3;

const watchDirectory: DirectoryWatch = (directory, onEntry, onError) => {
  const watcher = watch(directory, { persistent: true }, (_event, name) => onEntry(name));
  watcher.on("error", onError);
  return { close: () => watcher.close() };
};

/**
 * Windows delivers no SIGHUP, so there the reload request admit writes is itself the trigger, and
 * `reconcile` decides whether a request is present and owed an application. It runs once at start,
 * for a request written before the watcher existed; on each request event or event naming no entry;
 * and after a failed watcher is recreated, for requests it may have missed. Reconciles never
 * overlap: events during one run exactly one more after it. Elsewhere this starts nothing and the
 * signal stays the trigger.
 */
export async function startRegistryReloadTrigger(
  environment: NodeJS.ProcessEnv,
  reconcile: () => Promise<void>,
  options: RegistryReloadTriggerOptions = {},
): Promise<RegistryReloadTrigger | undefined> {
  if ((options.platform ?? process.platform) !== "win32") return undefined;
  const requestPath = resolveRegistryReloadPaths(environment, ANY_ATTEMPT).requestPath;
  const directory = dirname(requestPath);
  const makeDirectory = options.makeDirectory ?? ((path: string) => mkdir(path, { recursive: true, mode: 0o700 }));
  const watchFor = options.watch ?? watchDirectory;
  const onError = options.onError ?? (() => undefined);
  await makeDirectory(directory);
  let running = false;
  let requestedAgain = false;
  let closed = false;
  let failures = 0;
  const run = (): void => {
    if (running) {
      requestedAgain = true;
      return;
    }
    running = true;
    void reconcile().catch(onError).finally(() => {
      running = false;
      if (requestedAgain && !closed) {
        requestedAgain = false;
        run();
      }
    });
  };
  const onEntry = (name: string | null): void => {
    failures = 0;
    if (name === null || name === basename(requestPath)) run();
  };
  let current: ReturnType<DirectoryWatch> | undefined;
  const onWatchError = (error: unknown): void => {
    onError(error);
    current?.close();
    current = undefined;
    if (closed) return;
    failures += 1;
    try {
      if (failures > RECREATION_LIMIT) throw new Error(`the watcher failed ${String(RECREATION_LIMIT)} times in a row`, { cause: error });
      current = watchFor(directory, onEntry, onWatchError);
    } catch (recreation: unknown) {
      closed = true;
      (options.onStopped ?? onError)(recreation);
      return;
    }
    run();
  };
  current = watchFor(directory, onEntry, onWatchError);
  run();
  return {
    close: () => {
      closed = true;
      current?.close();
    },
  };
}
