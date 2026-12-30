/**
 * File reader for Muse sessions at `<museHome>/sessions/YYYY/MM/DD/<id>/session.jsonl`. The date
 * folders are the local day the session began, so the ID is looked up under them, newest first.
 * Refuses any symlinked directory or file.
 */
import { join, relative, sep } from "node:path";
import * as fs from "node:fs/promises";
import { isRecord } from "../indexed-paging.ts";
import {
  checkSessionFolders, isMissingFileError, JsonlFileReaderError, missingJsonlFileError, openRegularJsonlFile,
  type JsonlFileReaderErrorCode, type JsonlFileSystem, type OpenedJsonlSessionFile,
} from "../jsonl-file-reader.ts";

export const MUSE_VENDOR_LABEL = "Muse";
const makeError = (code: JsonlFileReaderErrorCode, message: string): JsonlFileReaderError => new JsonlFileReaderError(code, message);

export async function museSessionLane(museHome: string, sessionId: string, folder: string): Promise<"main" | "side_lane"> {
  const opened = await openMuseSessionFile(museHome, sessionId, new Map([[sessionId, folder]]), fs, "not-found");
  try {
    const buffer = Buffer.alloc(Math.min(opened.size, 65_536));
    const { bytesRead } = await opened.fileHandle.read(buffer, 0, buffer.length, 0);
    const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
    // Muse writes the side header as sequence 2, before the main session's start event can appear.
    for (const line of lines.slice(0, -1)) {
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch (error: unknown) {
        if (!(error instanceof SyntaxError)) throw error;
        continue;
      }
      if (!isRecord(record) || !isRecord(record.stream) || typeof record.stream.id !== "string"
        || record.stream.id.toLowerCase() !== sessionId.toLowerCase()) continue;
      if (record.sequence === 2 && record.record_type === "session.side.started" && isRecord(record.payload)
        && isRecord(record.payload.side_lane) && record.payload.side_lane.kind === "side") return "side_lane";
      if (record.payload_type === "session.started") return "main";
    }
    throw new JsonlFileReaderError("reader-unavailable", "Muse session header could not be read");
  } finally {
    await opened.fileHandle.close();
  }
}

/** `found` keeps each session's folder: a session never moves. */
export async function openMuseSessionFile(
  museHome: string,
  sessionId: string,
  found: Map<string, string>,
  fileSystem: JsonlFileSystem,
  missingCode: "not-found" | "cursor-stale",
): Promise<OpenedJsonlSessionFile> {
  const folder = found.get(sessionId) ?? await findSessionFolder(join(museHome, "sessions"), sessionId, 3, fileSystem);
  if (folder === undefined) throw missingJsonlFileError(missingCode, MUSE_VENDOR_LABEL, makeError);
  found.set(sessionId, folder);
  // A kept folder, or one above it, may have become a link since it was found.
  await checkSessionFolders(museHome, relative(museHome, folder).split(sep), fileSystem, MUSE_VENDOR_LABEL, missingCode, makeError);
  const path = join(folder, "session.jsonl");
  let stats;
  try { stats = await fileSystem.lstat(path); } catch (error: unknown) {
    if (isMissingFileError(error)) throw missingJsonlFileError(missingCode, MUSE_VENDOR_LABEL, makeError);
    throw Object.assign(new JsonlFileReaderError("reader-unavailable", "Muse session file could not be inspected"), { cause: error });
  }
  if (!stats.isFile()) throw missingJsonlFileError("not-found", MUSE_VENDOR_LABEL, makeError);
  return await openRegularJsonlFile(path, fileSystem, MUSE_VENDOR_LABEL, makeError);
}

async function findSessionFolder(
  parent: string,
  sessionId: string,
  dateLevels: number,
  fileSystem: JsonlFileSystem,
): Promise<string | undefined> {
  let names: string[];
  try {
    if (!(await fileSystem.lstat(parent)).isDirectory()) return undefined;
    if (dateLevels === 0) {
      const folder = join(parent, sessionId);
      return (await fileSystem.lstat(folder)).isDirectory() ? folder : undefined;
    }
    names = (await fileSystem.readdir(parent)).filter((name) => /^\d+$/u.test(name)).sort().reverse();
  } catch (error: unknown) {
    if (isMissingFileError(error)) return undefined;
    throw Object.assign(new JsonlFileReaderError("reader-unavailable", "Muse session directory could not be inspected"), { cause: error });
  }
  for (const name of names) {
    const match = await findSessionFolder(join(parent, name), sessionId, dateLevels - 1, fileSystem);
    if (match !== undefined) return match;
  }
  return undefined;
}
