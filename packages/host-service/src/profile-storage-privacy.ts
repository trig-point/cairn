import { mkdir, rmdir } from "node:fs/promises";
import { inspectNativeFiles, isPrivateNativeReading, nativeHandleIdentity, type NativeFileReading, type NativeFileRequest } from "./native-file.ts";
import { protectPrivateDirectory } from "./private-directory.ts";

type HandleIdentity = Readonly<{ dev: bigint; ino: bigint }>;
type PendingJudgment = { request: NativeFileRequest; identity: HandleIdentity | undefined; answer: (privateObject: boolean) => void };

export type ProfileStoragePrivacyDependencies = Readonly<{
  inspect?: (requests: readonly NativeFileRequest[]) => Promise<readonly NativeFileReading[]>;
  protect?: (path: string) => Promise<unknown>;
}>;

/** The Windows privacy check for the agent profile store, matching corpus-core's `ProfileStoragePrivacy` shape. */
export type ProfileStoragePrivacyCheck = Readonly<{
  judge(path: string, kind: NativeFileRequest["kind"], identity?: HandleIdentity): Promise<boolean>;
  createPrivateDirectory(path: string): Promise<void>;
}>;

/**
 * Judges profile store paths with `isPrivateNativeReading`. Judgments asked for in the same turn share one inspection
 * request, and an unreadable reading is never private. `createPrivateDirectory` creates and protects a missing
 * directory, removing it when protection fails; a path that already exists fails with EEXIST and is left unchanged.
 */
export function createProfileStoragePrivacy(dependencies: ProfileStoragePrivacyDependencies = {}): ProfileStoragePrivacyCheck {
  let pending: PendingJudgment[] = [];
  const inspectBatch = async (batch: readonly PendingJudgment[]): Promise<readonly NativeFileReading[]> => {
    const requests = batch.map((entry) => entry.request);
    return dependencies.inspect === undefined ? inspectNativeFiles(requests) : dependencies.inspect(requests);
  };
  const flush = async (): Promise<void> => {
    const batch = pending;
    pending = [];
    const readings = await inspectBatch(batch).catch((): readonly NativeFileReading[] => []);
    batch.forEach((entry, index) => {
      const reading = readings[index];
      const identity = entry.identity === undefined ? undefined : nativeHandleIdentity(entry.identity);
      entry.answer(reading !== undefined && isPrivateNativeReading(reading, entry.request.path, identity));
    });
  };
  return {
    judge: (path, kind, identity) => new Promise<boolean>((answer) => {
      if (pending.length === 0) queueMicrotask(() => { void flush(); });
      pending.push({ request: { path, kind }, identity, answer });
    }),
    createPrivateDirectory: async (path) => {
      await mkdir(path);
      try {
        await (dependencies.protect === undefined ? protectPrivateDirectory(path) : dependencies.protect(path));
      } catch (error) {
        // An unprotected leftover would make every later operation refuse until deleted by hand.
        await rmdir(path).catch(() => undefined);
        throw error;
      }
    },
  };
}
