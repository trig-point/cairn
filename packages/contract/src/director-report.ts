import { z } from "zod";
import { parseDirectoryRelativePath } from "./directory-path.ts";
import { askLabelField, utcMillisecondTimestampField } from "./wire-fields.ts";

export const DIRECTOR_REPORT_RULE =
  "Report a decision that is not the sender's to make, a block lasting at least 30 minutes, or a result the operator asked for by name.";

const ticket = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,15}-[0-9]{1,9}$/u, "Use a tracker ticket key");
const timestamp = z.string().regex(new RegExp(utcMillisecondTimestampField.pattern, "u"))
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value,
    "Use a UTC timestamp with milliseconds");
const singleLine = /^[^\p{Cc}\p{Zl}\p{Zp}]*$/u;
const nonBlankText = z.string().refine((value) => value.trim().length > 0, "Use nonblank text");
const summary = nonBlankText.min(1).max(200).regex(singleLine);

const evidence = nonBlankText.min(1).max(512).regex(singleLine).refine((value) => {
  if (/^(?:\/|~|[A-Za-z]:)/u.test(value)) return false;
  if (/^[a-z][a-z\d+.-]*:\/\//iu.test(value)) {
    return /^https:\/\//iu.test(value) && !/\s/u.test(value) && URL.canParse(value);
  }
  if (/^(?:PR |[A-Za-z\d-]+\/[\w.-]+)?#\d+$/u.test(value) || /^(?:commit )?[a-f\d]{7,64}$/iu.test(value)) {
    return true;
  }
  return !/\s/u.test(value)
    && (value.includes("/") || /^.+\.[^.]+$/u.test(value))
    && (parseDirectoryRelativePath(value)?.length ?? 0) > 0;
}, "Use an HTTPS URL, a repo-relative path, or a PR or commit reference");

const askedAs = nonBlankText.min(1).max(120).regex(/^(?:[^\p{Cc}]|\n)*$/u);
const reportFields = { ticket, need: summary, evidence, deadline: timestamp.optional() };
const report = z.discriminatedUnion("kind", [
  z.strictObject({
    ...reportFields,
    kind: z.literal("decision"),
    operatorBound: z.boolean().optional(),
    options: z.array(z.string().regex(new RegExp(askLabelField.pattern, "u"))).max(12).optional(),
  }),
  z.strictObject({ ...reportFields, kind: z.literal("blocked"), blockedSince: timestamp }),
  z.strictObject({ ...reportFields, kind: z.literal("named-result"), askedAs }),
]);
const status = z.strictObject({ ticket, whatChanged: summary, timestamp });

export type DirectorReport = z.infer<typeof report>;
export type DirectorStatus = z.infer<typeof status>;
type Validation<TEntry> =
  | { ok: true; entry: TEntry }
  | { ok: false; field: string; reason: string };

function refuse(field: string, message: string): Validation<never> {
  return { ok: false, field, reason: `${field}: ${message}. "${DIRECTOR_REPORT_RULE}"` };
}

function parse<TSchema extends z.ZodType>(schema: TSchema, value: unknown): Validation<z.output<TSchema>> {
  const result = schema.safeParse(value);
  if (result.success) return { ok: true, entry: result.data };
  const issue = result.error.issues[0]!;
  const path = issue.code === "unrecognized_keys" ? [...issue.path, issue.keys[0]] : issue.path;
  const field = path.join(".") || "entry";
  return refuse(field, field === "kind" && issue.code !== "unrecognized_keys" ? "Use decision, blocked, or named-result" : issue.message);
}

export function validateDirectorReport(value: unknown, postedAt: Date | "wire"): Validation<DirectorReport> {
  const result = parse(report, value);
  if (!result.ok) return result;
  const { entry } = result;
  if (entry.kind === "blocked" && postedAt !== "wire") {
    const postTime = postedAt.getTime();
    if (!Number.isFinite(postTime)) return refuse("postedAt", "Supply a valid post time");
    if (postTime - Date.parse(entry.blockedSince) < 30 * 60_000) {
      return refuse("blockedSince", "The block must have lasted at least 30 minutes at posting");
    }
  }
  if (new TextEncoder().encode(JSON.stringify(entry)).byteLength > 2_048) {
    return refuse("entry", "The JSON entry must fit in 2048 UTF-8 bytes");
  }
  return result;
}

export function validateDirectorStatus(value: unknown): Validation<DirectorStatus> {
  return parse(status, value);
}
