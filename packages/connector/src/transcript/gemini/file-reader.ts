/**
 * File reader for Antigravity CLI (`agy`) transcripts under
 * `<geminiHome>/brain/<sessionId>/.system_generated/logs/`.
 * Refuses any symlinked directory component or transcript file.
 */
import { join } from "node:path";
import {
  isMissingFileError, JsonlFileReaderError, missingJsonlFileError, openRegularJsonlFile,
  readJsonlAfter, readJsonlBackwards,
  type JsonlBackwardCursor, type JsonlFileReaderErrorCode, type JsonlFileSystem,
  type JsonlFollowCursor, type JsonlRawRecord, type OpenedJsonlSessionFile,
  type ReadJsonlAfterResult, type ReadJsonlBackwardsResult,
} from "../jsonl-file-reader.ts";

export class GeminiFileReaderError extends JsonlFileReaderError {
  public constructor(code: JsonlFileReaderErrorCode, message: string) {
    super(code, message);
    this.name = "GeminiFileReaderError";
  }
}

export type GeminiFileSystem = JsonlFileSystem;
export type GeminiRawRecord = JsonlRawRecord;
export type ReadGeminiSessionAfterResult = ReadJsonlAfterResult;

export const GEMINI_VENDOR_LABEL = "Gemini";
const TRANSCRIPT_CANDIDATES = ["transcript_full.jsonl", "transcript.jsonl"] as const;
const makeError = (code: JsonlFileReaderErrorCode, message: string): GeminiFileReaderError =>
  new GeminiFileReaderError(code, message);

export async function readGeminiSessionBackwards(options: Readonly<{
  geminiHome: string; sessionId: string; cursor?: JsonlBackwardCursor;
  limit?: number; blockSize?: number; fileSystem?: GeminiFileSystem;
}>): Promise<ReadJsonlBackwardsResult> {
  return await readJsonlBackwards({
    label: GEMINI_VENDOR_LABEL,
    homePath: options.geminiHome,
    sessionId: options.sessionId,
    ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
    ...(options.blockSize === undefined ? {} : { blockSize: options.blockSize }),
    ...(options.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
    openSessionFile: (fs, missingCode) => openGeminiSessionFile(options.geminiHome, options.sessionId, fs, missingCode),
    makeError,
  });
}

export async function readGeminiSessionAfter(options: Readonly<{
  geminiHome: string; sessionId: string; cursor: JsonlFollowCursor;
  blockSize?: number; fileSystem?: GeminiFileSystem;
}>): Promise<ReadJsonlAfterResult> {
  return await readJsonlAfter({
    label: GEMINI_VENDOR_LABEL,
    homePath: options.geminiHome,
    sessionId: options.sessionId,
    cursor: options.cursor,
    ...(options.blockSize === undefined ? {} : { blockSize: options.blockSize }),
    ...(options.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
    openSessionFile: (fs, missingCode) => openGeminiSessionFile(options.geminiHome, options.sessionId, fs, missingCode),
    makeError,
  });
}

async function openGeminiSessionFile(
  geminiHome: string,
  sessionId: string,
  fileSystem: GeminiFileSystem,
  missingCode: "not-found" | "cursor-stale",
): Promise<OpenedJsonlSessionFile> {
  let current = geminiHome;
  for (const segment of ["brain", sessionId, ".system_generated", "logs"]) {
    current = join(current, segment);
    let stats;
    try { stats = await fileSystem.lstat(current); } catch (error: unknown) {
      if (isMissingFileError(error)) throw missingJsonlFileError(missingCode, GEMINI_VENDOR_LABEL, makeError);
      throw makeError("reader-unavailable", "Gemini session directory could not be inspected");
    }
    if (!stats.isDirectory()) throw missingJsonlFileError("not-found", GEMINI_VENDOR_LABEL, makeError);
  }
  for (const filename of TRANSCRIPT_CANDIDATES) {
    const candidatePath = join(current, filename);
    let stats;
    try { stats = await fileSystem.lstat(candidatePath); } catch (error: unknown) {
      if (isMissingFileError(error)) continue;
      throw makeError("reader-unavailable", "Gemini session file could not be inspected");
    }
    if (!stats.isFile()) throw missingJsonlFileError("not-found", GEMINI_VENDOR_LABEL, makeError);
    return await openRegularJsonlFile(candidatePath, fileSystem, GEMINI_VENDOR_LABEL, makeError);
  }
  throw missingJsonlFileError(missingCode, GEMINI_VENDOR_LABEL, makeError);
}
