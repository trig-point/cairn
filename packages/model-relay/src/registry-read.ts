import { constants, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { parseRevocationDocument, qualifyDirectoryPath, readRegistrySnapshot, type RegistrySnapshotRead } from "@cairn/contract/fleet-revocation";
import { inspectNativeFile, isPrivateNativeReading, nativeHandleIdentity, type NativeFileIdentity } from "@cairn/host-service";
import { withWindowsScriptSignal } from "@cairn/host-service/windows-powershell";
import { systemClock, type RelayClock } from "./clock.ts";

const SLOW_INSPECTION_MS = 10_000;
const COMMIT_CHECK_MS = 2_000;
const MAX_INSPECTIONS = 2;

export type RegistryReadHost = Readonly<{
  platform?: NodeJS.Platform;
  /** The default's 120 s ceiling starts when a call reaches the helper, queued time extra. An injected inspector states its own bound. */
  inspect?: typeof inspectNativeFile;
  stat?: (path: string) => Promise<BigIntStats>;
  open?: typeof open;
  clock?: RelayClock;
  log?: (entry: InspectionLogEntry) => void;
}>;

const keyFields = ["fileIdentity", "directoryIdentity", "size", "mtime", "ctime"] as const;
type KeyField = typeof keyFields[number];
type RegistryKey = Readonly<{ fileIdentity: string; directoryIdentity: string; size: bigint; mtime: bigint; ctime: bigint }>;
type Failure = "rejected" | "superseded" | "unavailable" | "cancelled" | "identity-mismatch";
type InspectionResult = Readonly<{ outcome: "passed" | Failure; error?: unknown }>;
export type RegistryReadMismatch = "cache-hit" | "joined-read";
type RegistryRead = (
  path: string,
  onAclCacheMiss?: () => void,
  onError?: (error: unknown) => void,
  run?: AbortSignal,
  deadline?: number,
  onMismatch?: (source: RegistryReadMismatch) => void,
) => Promise<RegistrySnapshotRead>;

export type InspectionLogEntry = Readonly<{
  event: "registry-inspection";
  registry: string;
  outcome: InspectionResult["outcome"] | "slow";
  phase: "queued" | "running";
  durationMs: number;
  attempt: "initial" | "retry";
  ordinal: number;
  moved: readonly KeyField[];
  inFlight: number;
  waiting: number;
}>;

type Attempt = {
  key: RegistryKey;
  run: AbortSignal | undefined;
  controller: AbortController;
  result: PromiseWithResolvers<InspectionResult>;
  startedAt: number;
  ordinal: number;
  moved: readonly KeyField[];
  phase: InspectionLogEntry["phase"];
  slowTimer?: unknown;
  commitTimer?: unknown;
  cancel: () => void;
};

function identityKey(identity: NativeFileIdentity): string {
  return `${identity.volume}:${identity.fileId}`;
}

function nativeIdentityKey(identity: NativeFileIdentity): string | undefined {
  if (!/^[a-f0-9]{8}$/iu.test(identity.volume) || !/^[a-f0-9]{16}$/iu.test(identity.fileId)) return undefined;
  return identityKey(nativeHandleIdentity({ dev: BigInt(`0x${identity.volume}`), ino: BigInt(`0x${identity.fileId}`) }));
}

function fileKey(file: BigIntStats): Omit<RegistryKey, "directoryIdentity"> {
  return { fileIdentity: identityKey(nativeHandleIdentity(file)), size: file.size, mtime: file.mtimeNs, ctime: file.ctimeNs };
}

// Directory times move on sibling writes. An in-place ACL or owner change is checked at the next publish.
// Until then the relay renews freshness, even if an untrusted local user could block the fixed .next file.
// Cairn assumes one trusted local user. CAI-4912 adds a timed directory check.
function registryKey(file: BigIntStats, directory: BigIntStats): RegistryKey | undefined {
  if (BigInt.asUintN(64, file.ino) === 0n || BigInt.asUintN(64, directory.ino) === 0n) return undefined;
  return { ...fileKey(file), directoryIdentity: identityKey(nativeHandleIdentity(directory)) };
}

function sameKey(first: RegistryKey | undefined, second: RegistryKey | undefined): boolean {
  return first !== undefined && second !== undefined && keyFields.every(field => first[field] === second[field]);
}

function sameFile(file: BigIntStats, key: RegistryKey): boolean {
  const current = fileKey(file);
  return file.isFile() && !file.isSymbolicLink() && file.nlink === 1n
    && current.fileIdentity === key.fileIdentity && current.size === key.size && current.mtime === key.mtime && current.ctime === key.ctime;
}

/** Shares Windows ACL inspections across polls while each poll reads its own verified bytes. */
export function createRegistryRead(host: RegistryReadHost = {}): RegistryRead {
  const platform = host.platform ?? process.platform;
  if (platform !== "win32") return (path, _onAclCacheMiss, onError) => readRegistrySnapshot(path, platform, onError);
  const readers = new Map<string, RegistryRead>();
  return (path, ...args) => {
    if (!isAbsolute(path) || resolve(path) !== path) return Promise.resolve({ kind: "unreadable" });
    let read = readers.get(path);
    if (read === undefined) {
      read = windowsRegistryRead(path, host);
      readers.set(path, read);
    }
    return read(path, ...args);
  };
}

type FileCheck = Readonly<{ outcome: "passed"; text?: string }> | Readonly<{ outcome: "identity-mismatch" | "unavailable"; error?: unknown }>;
const windowsStat = (target: string) => lstat(target, { bigint: true });

function parseCheckedFile(checked: FileCheck): RegistrySnapshotRead {
  if (checked.outcome !== "passed" || checked.text === undefined) return { kind: "unreadable" };
  try {
    return { kind: "present", snapshot: parseRevocationDocument(checked.text) };
  } catch {
    return { kind: "malformed" };
  }
}

async function observeKey(path: string, directory: string, stat: typeof windowsStat): Promise<RegistryKey | undefined> {
  const file = await stat(path);
  if (!file.isFile() || file.isSymbolicLink()) return undefined;
  const parent = await stat(directory);
  return parent.isDirectory() && !parent.isSymbolicLink() ? registryKey(file, parent) : undefined;
}

function windowsRegistryRead(path: string, host: RegistryReadHost): RegistryRead {
  const directory = dirname(path);
  const clock = host.clock ?? systemClock;
  const { inspect = inspectNativeFile, stat = windowsStat, open: openFile = open } = host;
  let readNumber = 0;
  let newestRead = 0;
  let currentKey: RegistryKey | undefined;
  let passedKey: RegistryKey | undefined;
  let current: Attempt | undefined;
  let inFlight = 0;
  let lastAttemptedKey: RegistryKey | undefined;
  const ordinals = new Map<string, number>();

  async function checkFile(key: RegistryKey, readBytes: boolean): Promise<FileCheck> {
    try {
      const handle = await openFile(path, constants.O_RDONLY);
      try {
        if (!sameFile(await handle.stat({ bigint: true }), key)) return { outcome: "identity-mismatch" };
        const text = readBytes ? await handle.readFile("utf8") : undefined;
        const after = await handle.stat({ bigint: true });
        const qualification = await qualifyDirectoryPath(directory, stat);
        if (qualification.kind === "unavailable") return { outcome: "unavailable", error: qualification.error };
        if (qualification.kind === "unsafe" || !sameFile(after, key)
          || !sameFile(await stat(path), key) || identityKey(nativeHandleIdentity(qualification.directory)) !== key.directoryIdentity) {
          return { outcome: "identity-mismatch" };
        }
        return { outcome: "passed", ...(text === undefined ? {} : { text }) };
      } finally {
        await handle.close();
      }
    } catch (error: unknown) {
      return { outcome: "unavailable", error };
    }
  }

  function log(attempt: Attempt, outcome: InspectionLogEntry["outcome"]): void {
    host.log?.({
      event: "registry-inspection", registry: basename(path), outcome, phase: attempt.phase,
      durationMs: clock.now() - attempt.startedAt, attempt: attempt.ordinal === 1 ? "initial" : "retry",
      ordinal: attempt.ordinal, moved: attempt.moved, inFlight, waiting: Number(current?.phase === "queued"),
    });
  }

  function settle(attempt: Attempt, result: InspectionResult, abort = false): void {
    if (current !== attempt) return;
    if (result.outcome === "passed") passedKey = attempt.key;
    current = undefined;
    clock.clearTimeout(attempt.slowTimer);
    clock.clearTimeout(attempt.commitTimer);
    attempt.run?.removeEventListener("abort", attempt.cancel);
    attempt.result.resolve(result);
    try {
      log(attempt, result.outcome);
    } finally {
      if (abort) attempt.controller.abort();
    }
  }

  // Pass the inspector explicitly so the PowerShell guard can trace it from the reader factory.
  async function inspectOne(inspectFile: typeof inspectNativeFile, attempt: Attempt, target: string, kind: "file" | "directory", identity: string): Promise<void> {
    if (attempt.controller.signal.aborted) return;
    try {
      const reading = await inspectFile(target, kind, { platform: "win32" });
      if (reading.kind === "unreadable") settle(attempt, { outcome: "unavailable" }, true);
      else if (!isPrivateNativeReading(reading, target)) settle(attempt, { outcome: "rejected" }, true);
      else if (nativeIdentityKey(reading.identity) !== identity) settle(attempt, { outcome: "identity-mismatch" }, true);
    } catch (error: unknown) {
      settle(attempt, { outcome: "unavailable", error }, true);
    }
  }

  async function launch(attempt: Attempt): Promise<void> {
    attempt.phase = "running";
    inFlight += 1;
    await withWindowsScriptSignal(attempt.controller.signal, () => Promise.allSettled([
      Promise.resolve().then(() => inspectOne(inspect, attempt, directory, "directory", attempt.key.directoryIdentity)),
      Promise.resolve().then(() => inspectOne(inspect, attempt, path, "file", attempt.key.fileIdentity)),
    ]));
    inFlight -= 1;
    startWaiting();
    if (current !== attempt) return;
    const deadline = clock.now() + COMMIT_CHECK_MS;
    attempt.commitTimer = clock.setTimeout(() => settle(attempt, { outcome: "unavailable" }), COMMIT_CHECK_MS);
    const checked = await checkFile(attempt.key, false);
    if (attempt.run?.aborted || !sameKey(currentKey, attempt.key)) return;
    settle(attempt, clock.now() < deadline ? checked : { outcome: "unavailable" });
  }

  function startWaiting(): void {
    if (current?.phase === "queued" && !current.run?.aborted && sameKey(currentKey, current.key) && inFlight < MAX_INSPECTIONS) {
      void launch(current);
    }
  }

  function begin(key: RegistryKey, run: AbortSignal | undefined): Attempt {
    const serialized = keyFields.map(field => key[field]).join(":");
    const ordinal = (ordinals.get(serialized) ?? 0) + 1;
    ordinals.set(serialized, ordinal);
    const attempt: Attempt = {
      key, run, controller: new AbortController(), result: Promise.withResolvers(), startedAt: clock.now(),
      ordinal, moved: keyFields.filter(field => lastAttemptedKey !== undefined && lastAttemptedKey[field] !== key[field]),
      phase: "queued", cancel: () => settle(attempt, { outcome: "cancelled" }, true),
    };
    lastAttemptedKey = key;
    current = attempt;
    run?.addEventListener("abort", attempt.cancel, { once: true });
    attempt.slowTimer = clock.setTimeout(() => { if (current === attempt) log(attempt, "slow"); }, SLOW_INSPECTION_MS);
    startWaiting();
    return attempt;
  }

  function changeKey(key: RegistryKey | undefined): void {
    currentKey = key;
    passedKey = undefined;
    if (current !== undefined) settle(current, { outcome: "superseded" }, true);
  }

  return async (_path, onAclCacheMiss, onError, run, deadline = Infinity, onMismatch) => {
    const pollIsOpen = () => !run?.aborted && clock.now() < deadline;
    if (!pollIsOpen()) return { kind: "unreadable" };
    const number = ++readNumber;
    let error: unknown;
    const key = await observeKey(path, directory, stat).catch((caught: unknown) => {
      error = caught;
      return undefined;
    });
    if (!pollIsOpen() || number < newestRead) return { kind: "unreadable" };
    newestRead = number;
    const missing = (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
    if (key === undefined) {
      if (error === undefined || missing) changeKey(undefined);
      if (pollIsOpen() && error !== undefined) onError?.(error);
      return { kind: missing && pollIsOpen() ? "missing" : "unreadable" };
    }
    if (!sameKey(currentKey, key)) changeKey(key);
    const observedKey = currentKey;
    const pollIsCurrent = () => pollIsOpen() && currentKey === observedKey;
    const acceptsResult = (result: InspectionResult, source: RegistryReadMismatch): boolean => {
      if (pollIsOpen() && (result.outcome === "identity-mismatch" || currentKey !== observedKey)) onMismatch?.(source);
      if (result.outcome !== "passed" && pollIsCurrent() && result.error !== undefined) onError?.(result.error);
      return result.outcome === "passed" && pollIsCurrent();
    };
    if (!pollIsCurrent()) return { kind: "unreadable" };
    const cacheHit = sameKey(key, passedKey);
    if (!cacheHit) {
      onAclCacheMiss?.();
      if (!pollIsCurrent()) return { kind: "unreadable" };
      const result = await (current ?? begin(key, run)).result.promise;
      if (!acceptsResult(result, "joined-read")) return { kind: "unreadable" };
    }
    const checked = await checkFile(key, true);
    if (!acceptsResult(checked, cacheHit ? "cache-hit" : "joined-read")) return { kind: "unreadable" };
    return parseCheckedFile(checked);
  };
}
