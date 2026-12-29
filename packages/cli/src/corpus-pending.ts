import { lstat, readFile } from "node:fs/promises";
import { writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { assertBootstrapFiles, type BootstrapTemplate } from "@cairn/corpus-core";
import { requirePrivateFile } from "./corpus-files.ts";
import { readWindowsFileDescriptor } from "@cairn/host-service";
import { OlderCorpusRecordError, isOlderCorpusRecord, parsePendingRecordShape, type CorpusPending, type LocalCorpusPending } from "./corpus-older-install.ts";

export type { CorpusPhase, CorpusPending, LocalCorpusPending } from "./corpus-older-install.ts";

export function parseCorpusPending(text: string, template: BootstrapTemplate): CorpusPending {
  return parsePendingRecord(text, template, false) as CorpusPending;
}

export function parseLocalCorpusPending(text: string, template: BootstrapTemplate): LocalCorpusPending {
  return parsePendingRecord(text, template, true) as LocalCorpusPending;
}

function parsePendingRecord(text: string, template: BootstrapTemplate, local: boolean): CorpusPending | LocalCorpusPending {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("CORPUS_PENDING_INVALID");
  const record = value as Record<string, unknown>;
  if (local && isOlderCorpusRecord(record)) refuseOlderRecord(text, template);
  const parsed = parsePendingRecordShape(record, local);
  if (parsed.template.version !== template.version || parsed.template.digest !== template.digest) throw new Error("CORPUS_PENDING_INVALID: template");
  assertBootstrapFiles(parsed.template.files, template);
  return parsed;
}

function refuseOlderRecord(text: string, template: BootstrapTemplate): never {
  let record: CorpusPending;
  try { record = parseCorpusPending(text, template); }
  catch (error) { throw new Error("CORPUS_PENDING_INVALID: version", { cause: error }); }
  throw new OlderCorpusRecordError(record.root);
}

export async function readCorpusPending(path: string, template: BootstrapTemplate, platform = process.platform, readDescriptor = readWindowsFileDescriptor): Promise<CorpusPending | undefined> {
  const text = await readPendingText(path, platform, readDescriptor);
  return text === undefined ? undefined : parseCorpusPending(text, template);
}

export async function readLocalCorpusPending(path: string, template: BootstrapTemplate, platform = process.platform): Promise<LocalCorpusPending | undefined> {
  const text = await readPendingText(path, platform);
  return text === undefined ? undefined : parseLocalCorpusPending(text, template);
}

async function readPendingText(path: string, platform: NodeJS.Platform, readDescriptor = readWindowsFileDescriptor): Promise<string | undefined> {
  try { await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  await requirePrivateFile(path, "CORPUS_PENDING_UNSAFE", platform, readDescriptor);
  return readFile(path, "utf8");
}

export async function writeCorpusPending(path: string, record: CorpusPending | LocalCorpusPending, replacing: boolean, operations?: ConfigWriteOperations): Promise<void> {
  parsePendingRecord(JSON.stringify(record), record.template, record.version === 3);
  await writeConfigFileAtomically(path, `${JSON.stringify(record, null, 2)}\n`, { replaceExisting: replacing }, operations);
}
