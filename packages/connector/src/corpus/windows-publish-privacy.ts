import { lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { RIGHTS_CHECK_MILLISECONDS, type PublishPrivacy } from "@cairn/corpus-core";
import {
  inspectNativeFiles, isPrivateNativeReading, isSafeAncestorNativeReading, nativeHandleIdentity,
  type NativeFileReading, type NativeFileRequest,
} from "@cairn/host-service/native-file";
import { withWindowsScriptSignal } from "@cairn/host-service/windows-powershell";


/** Owner and mode bits say nothing on Windows, so the rights are read from each access list, in one batch. */
export function windowsPublishPrivacy(limit = () => AbortSignal.timeout(RIGHTS_CHECK_MILLISECONDS),
  // Exact numbers: Windows file numbers do not fit a number, and rounding makes two folders look like one.
  readEntry = (path: string) => lstat(path, { bigint: true })): PublishPrivacy {
  return {
    async assertDirectory(directory, corpus) {
      for (let ancestor = directory; ; ancestor = dirname(ancestor)) {
        const access = await readEntry(ancestor);
        if (!access.isDirectory() || (access.dev === corpus.dev && access.ino === corpus.ino)) {
          throw new Error(`The policy directory is unsafe: ${ancestor}`);
        }
        if (ancestor === dirname(ancestor)) return;
      }
    },

    assertFile(path, info) {
      return info.nlink === 1n ? Promise.resolve() : Promise.reject(new Error(`The policy file has an unexpected hard link: ${path}`));
    },

    async assertApprovalOff(directory, file) {
      const above: string[] = [];
      for (let current = directory; current !== dirname(current);) above.push(current = dirname(current));
      const requests: NativeFileRequest[] = [directory, ...above].map((path) => ({ path, kind: "directory" }));
      if (file !== undefined) requests.push({ path: file.path, kind: "file" });
      const signal = limit();
      const readings = await withWindowsScriptSignal(signal, () => inspectNativeFiles(requests));
      if (signal.aborted) throw new Error("The rights check did not finish in time");
      // A junction at a folder or above it fails the same reading as wrong rights do.
      for (const [index, { path, kind }] of requests.entries()) {
        const reading: NativeFileReading = readings[index] ?? { kind: "unreadable", reason: "missing reading" };
        if (reading.kind !== "read") throw new Error(`The rights of ${path} could not be read: ${reading.reason}`);
        if (kind === "file") {
          if (file === undefined || !isPrivateNativeReading(reading, path, nativeHandleIdentity(file.info))) throw new Error(`The policy file is not private: ${path}`);
        } else if (index === 0) {
          if (!isPrivateNativeReading(reading, path)) throw new Error(`The policy directory is not private: ${path}`);
        } else if (!isSafeAncestorNativeReading(reading, path)) {
          throw new Error(`Another account can change a folder above the policy: ${path}`);
        }
      }
    },
  };
}
