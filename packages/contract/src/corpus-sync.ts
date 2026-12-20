import { z as schema } from "zod";

export const CORPUS_SYNC_RECORD_LIMIT_BYTES = 65_536;

const identifier = schema.uuid();
const nodeId = schema.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u);
const interval = schema.number().int().min(1).max(86_400);
const pathText = schema.string().min(1).max(4096).refine((value) => !value.includes("\0"));
const fileIdentity = schema.strictObject({ volume: schema.string().min(1).max(128), fileId: schema.string().min(1).max(128) });
const CORPUS_SYNC_FILE_IDENTITY_FIELDS = ["volume", "fileId"] as const;
export function equalCorpusSyncFileIdentity(
  left: { volume: string; fileId: string }, right: { volume: string; fileId: string },
): boolean {
  return CORPUS_SYNC_FILE_IDENTITY_FIELDS.every((field) => left[field] === right[field]);
}

const corpusSyncIdentitySchema = schema.strictObject({
  nodeId, jobId: identifier, host: nodeId, root: pathText,
  remote: schema.string().min(1).max(4096), metadata: pathText,
});

/** The job file an earlier release's sync setup wrote; the publication check still reads its SSH identity. */
export const corpusSyncJobSchema = schema.strictObject({
  version: schema.literal(1), identity: corpusSyncIdentitySchema,
  configPath: pathText, publisherConfigPath: pathText, home: pathText, stateDirectory: pathText,
  keyPath: pathText, knownHostsPath: pathText, nodeProgram: pathText, cliPath: pathText,
  gitProgram: pathText, sshProgram: pathText, pathEnvironment: pathText,
  scratchDirectory: pathText, rootIdentity: fileIdentity, metadataIdentity: fileIdentity,
  intervalSeconds: interval, deadlineMilliseconds: schema.number().int().min(1).max(900_000),
  readyCeilingMilliseconds: schema.number().int().min(1).max(900_000).optional(),
  service: schema.discriminatedUnion("kind", [
    schema.strictObject({ kind: schema.literal("launchd"), label: schema.string().min(1).max(128) }),
    schema.strictObject({ kind: schema.literal("windows-task"), taskName: schema.string().min(1).max(128) }),
  ]),
  scratch: schema.strictObject({ container: pathText, remote: pathText }).nullable(),
  normalization: schema.literal("git-text-eol-v1"),
  author: schema.literal("cairn-corpus-sync"), email: schema.literal("cairn-corpus-sync@localhost"),
});
export type CorpusSyncJob = schema.infer<typeof corpusSyncJobSchema>;

class CorpusSyncRecordError extends Error {
  public readonly code: "record-too-large" | "record-malformed" | "record-invalid";
  public constructor(code: "record-too-large" | "record-malformed" | "record-invalid") {
    super(code);
    this.name = "CorpusSyncRecordError";
    this.code = code;
  }
}

export function parseCorpusSyncRecord<RecordType>(text: string, validator: schema.ZodType<RecordType>): RecordType {
  if (new TextEncoder().encode(text).byteLength > CORPUS_SYNC_RECORD_LIMIT_BYTES) throw new CorpusSyncRecordError("record-too-large");
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new CorpusSyncRecordError("record-malformed"); }
  const result = validator.safeParse(value);
  if (!result.success) throw new CorpusSyncRecordError("record-invalid");
  return result.data;
}
