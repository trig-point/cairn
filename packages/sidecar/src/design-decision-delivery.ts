import { githubMergeShaSchema, normalizeRepositoryKey } from "@cairn/contract";
import { GITHUB_API_ORIGIN } from "@cairn/contract/config";
import { GITHUB_COMPARE_FILE_LIMIT } from "@cairn/contract/review-history-tools";
import type { RepositoryToken } from "./github-app.ts";

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Host GitHub App permission required for commit and compare reads; GitHub may add metadata: read. */
export const DELIVERY_APP_PERMISSIONS = { contents: "read" } as const;

const DIFF_BYTE_LIMIT = 512 * 1024, COMMIT_BYTE_LIMIT = 2 * 1024 * 1024, SUBMODULE_MODE = "160000";
const JSON_MEDIA = "application/vnd.github+json", DIFF_MEDIA = "application/vnd.github.diff";
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/u;
type Hunk = Readonly<{ oldStart: number; oldCount: number; newStart: number; newCount: number; lines: readonly string[] }>;
type FileChangeKind = "modified" | "added" | "deleted" | "renamed" | "copied";
type DiffSection = Readonly<{ oldPath: string; newPath: string; kind: FileChangeKind; oldMode: string | undefined; newMode: string | undefined; binary: boolean; hunks: readonly Hunk[] }>;
type AtomicEdit = Readonly<{ oldStart: number; delCount: number; addCount: number }>;
type CommitMeta = Readonly<{ status: "ok"; parent: string; parentCount: number; commitFiles: number }> | Readonly<{ status: "mismatch" | "unread" }>;
type HeaderFields = { oldMode?: string; newMode?: string; indexMode?: string; sawIndex: boolean; isNew: boolean; isDeleted: boolean; binary: boolean; renameFrom?: string; renameTo?: string; copyFrom?: string; copyTo?: string; minusPath?: string; plusPath?: string };
type HeaderFieldKey = "oldMode" | "newMode" | "renameFrom" | "renameTo" | "copyFrom" | "copyTo" | "minusPath" | "plusPath";

const stripHeaderPath = (raw: string): string => raw === "/dev/null" ? raw : (raw.endsWith("\t") ? raw.slice(2, -1) : raw.slice(2));
const HEADER_VALUE_PATTERNS: readonly (readonly [RegExp, HeaderFieldKey, ((raw: string) => string)?])[] = [
  [/^old mode (\d{6})$/u, "oldMode"], [/^new mode (\d{6})$/u, "newMode"],
  [/^rename from (.+)$/u, "renameFrom"], [/^rename to (.+)$/u, "renameTo"],
  [/^copy from (.+)$/u, "copyFrom"], [/^copy to (.+)$/u, "copyTo"],
  [/^--- (\/dev\/null|a\/.+)$/u, "minusPath", stripHeaderPath],
  [/^\+\+\+ (\/dev\/null|b\/.+)$/u, "plusPath", stripHeaderPath],
];

async function readBoundedText(response: Response, limit: number): Promise<string | undefined> {
  const declared = response.headers.get("content-length");
  if (declared !== null && (!Number.isSafeInteger(Number(declared)) || Number(declared) < 0 || Number(declared) > limit)) { await response.body?.cancel(); return undefined; }
  if (response.body === null) { const text = await response.text(); return Buffer.byteLength(text) <= limit ? text : undefined; }
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      total += next.value.byteLength;
      if (total > limit) { await reader.cancel(); return undefined; }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total));
}

function symmetricPaths(rest: string): readonly [string, string] | undefined {
  if (!rest.startsWith("a/")) return undefined;
  const midpoint = (rest.length - 1) / 2;
  if (!Number.isInteger(midpoint) || rest[midpoint] !== " ") return undefined;
  const path = rest.slice(2, midpoint);
  return path.length > 0 && rest.slice(midpoint + 1) === `b/${path}` ? [path, path] : undefined;
}

function parseHunk(lines: readonly string[], startIndex: number, endIndex: number): Readonly<{ hunk: Hunk; nextIndex: number }> | undefined {
  const match = HUNK_HEADER.exec(lines[startIndex]!);
  if (match === null) return undefined;
  const oldStart = Number(match[1]), oldCount = match[2] === undefined ? 1 : Number(match[2]);
  const newStart = Number(match[3]), newCount = match[4] === undefined ? 1 : Number(match[4]);
  if (![oldStart, oldCount, newStart, newCount].every(Number.isSafeInteger)) return undefined;
  const body: string[] = [];
  let seenOld = 0, seenNew = 0, hasChange = false, cursor = startIndex + 1;
  while (cursor < endIndex && !lines[cursor]!.startsWith("@@ ")) {
    const line = lines[cursor]!;
    if (line.startsWith(" ")) { seenOld++; seenNew++; }
    else if (line.startsWith("-")) { seenOld++; hasChange = true; }
    else if (line.startsWith("+")) { seenNew++; hasChange = true; }
    else if (line !== "\\ No newline at end of file" || body.length === 0 || body.at(-1)!.startsWith("\\")) return undefined;
    body.push(line);
    cursor++;
  }
  return seenOld === oldCount && seenNew === newCount && hasChange
    ? { hunk: { oldStart, oldCount, newStart, newCount, lines: body }, nextIndex: cursor } : undefined;
}

const setOnce = (fields: HeaderFields, key: HeaderFieldKey, value: string): boolean =>
  fields[key] === undefined ? ((fields[key] = value), true) : false;

function applyHeaderLine(fields: HeaderFields, line: string): boolean {
  for (const [pattern, key, transform] of HEADER_VALUE_PATTERNS) {
    const match = pattern.exec(line);
    if (match !== null) return setOnce(fields, key, transform ? transform(match[1]!) : match[1]!);
  }
  const added = /^new file mode (\d{6})$/u.exec(line);
  if (added !== null) { if (fields.isNew) return false; fields.isNew = true; return setOnce(fields, "newMode", added[1]!); }
  const deleted = /^deleted file mode (\d{6})$/u.exec(line);
  if (deleted !== null) { if (fields.isDeleted) return false; fields.isDeleted = true; return setOnce(fields, "oldMode", deleted[1]!); }
  const indexed = /^index [\da-f]+\.\.[\da-f]+(?: (\d{6}))?$/u.exec(line);
  if (indexed !== null) {
    if (fields.sawIndex) return false;
    fields.sawIndex = true;
    if (indexed[1] !== undefined) fields.indexMode = indexed[1];
    return true;
  }
  if (/^(?:similarity|dissimilarity) index \d+%$/u.test(line)) return true;
  if (/^(?:Binary files .+ differ|GIT binary patch)$/u.test(line)) { fields.binary = true; return true; }
  return false;
}

function resolveSectionPaths(rest: string, fields: HeaderFields): readonly [string, string] | undefined {
  if (fields.renameFrom !== undefined && fields.renameTo !== undefined) return [fields.renameFrom, fields.renameTo];
  if (fields.copyFrom !== undefined && fields.copyTo !== undefined) return [fields.copyFrom, fields.copyTo];
  const { minusPath, plusPath } = fields;
  if (minusPath === undefined || plusPath === undefined) return symmetricPaths(rest);
  if (fields.isNew) return minusPath === "/dev/null" && plusPath !== "/dev/null" ? [plusPath, plusPath] : undefined;
  if (fields.isDeleted) return plusPath === "/dev/null" && minusPath !== "/dev/null" ? [minusPath, minusPath] : undefined;
  return minusPath !== "/dev/null" && minusPath === plusPath ? [minusPath, plusPath] : undefined;
}

const hasValidHeaderPaths = (fields: HeaderFields, oldPath: string, newPath: string): boolean =>
  (fields.minusPath === undefined || fields.minusPath === (fields.isNew ? "/dev/null" : oldPath)) &&
  (fields.plusPath === undefined || fields.plusPath === (fields.isDeleted ? "/dev/null" : newPath));

function resolveHeaderKind(fields: HeaderFields): FileChangeKind | undefined {
  const renamed = fields.renameFrom !== undefined || fields.renameTo !== undefined, copied = fields.copyFrom !== undefined || fields.copyTo !== undefined;
  if ((fields.renameFrom !== undefined) !== (fields.renameTo !== undefined) || (fields.copyFrom !== undefined) !== (fields.copyTo !== undefined)) return undefined;
  if ([fields.isNew, fields.isDeleted, renamed, copied].filter(Boolean).length > 1) return undefined;
  return fields.isNew ? "added" : fields.isDeleted ? "deleted" : renamed ? "renamed" : copied ? "copied" : "modified";
}

function resolveHeaderModes(fields: HeaderFields): readonly [string | undefined, string | undefined] | undefined {
  if ((fields.isNew && fields.oldMode !== undefined) || (fields.isDeleted && fields.newMode !== undefined)) return undefined;
  if (!fields.isNew && !fields.isDeleted && (fields.oldMode !== undefined) !== (fields.newMode !== undefined)) return undefined;
  if (fields.indexMode !== undefined && (fields.oldMode !== undefined || fields.newMode !== undefined)) return undefined;
  const oldMode = fields.isNew ? undefined : (fields.oldMode ?? fields.indexMode);
  const newMode = fields.isDeleted ? undefined : (fields.newMode ?? fields.indexMode);
  return oldMode === SUBMODULE_MODE || newMode === SUBMODULE_MODE ? undefined : [oldMode, newMode];
}

function parseSectionHeader(lines: readonly string[], startIndex: number, endIndex: number) {
  const header = lines[startIndex]!, rest = header.slice("diff --git ".length);
  if (rest.includes('"')) return undefined;
  const fields: HeaderFields = { sawIndex: false, isNew: false, isDeleted: false, binary: false };
  let cursor = startIndex + 1;
  while (cursor < endIndex && !lines[cursor]!.startsWith("@@ ")) {
    if (!applyHeaderLine(fields, lines[cursor]!)) return undefined;
    cursor++;
    if (fields.binary) break;
  }
  const paths = resolveSectionPaths(rest, fields);
  if (paths === undefined) return undefined;
  const [oldPath, newPath] = paths;
  if (header !== `diff --git a/${oldPath} b/${newPath}`) return undefined;
  if (fields.binary) return { section: { oldPath, newPath, kind: "modified" as const, oldMode: fields.oldMode, newMode: fields.newMode, binary: true, hunks: [] }, hunkStart: endIndex };
  const kind = hasValidHeaderPaths(fields, oldPath, newPath) ? resolveHeaderKind(fields) : undefined;
  const modes = kind === undefined ? undefined : resolveHeaderModes(fields);
  return kind === undefined || modes === undefined ? undefined : { section: { oldPath, newPath, kind, oldMode: modes[0], newMode: modes[1], binary: false, hunks: [] as Hunk[] }, hunkStart: cursor };
}

const hunkBounds = (hunk: Hunk): readonly [number, number] =>
  hunk.oldCount === 0 ? [hunk.oldStart + 1, hunk.oldStart] : [hunk.oldStart, hunk.oldStart + hunk.oldCount - 1];
function parseSection(lines: readonly string[], startIndex: number, endIndex: number): DiffSection | undefined {
  const parsed = parseSectionHeader(lines, startIndex, endIndex);
  if (parsed === undefined || parsed.section.binary) return parsed?.section;
  const hunks: Hunk[] = [];
  let cursor = parsed.hunkStart;
  while (cursor < endIndex) {
    const next = parseHunk(lines, cursor, endIndex);
    if (next === undefined) return undefined;
    const previous = hunks.at(-1);
    if (previous !== undefined && hunkBounds(previous)[1] >= hunkBounds(next.hunk)[0]) return undefined;
    hunks.push(next.hunk);
    cursor = next.nextIndex;
  }
  const { kind, oldMode, newMode } = parsed.section;
  if (hunks.length === 0) {
    // Pure renames/copies carry no binary marker or mode in git diffs, so leave them unread.
    const modeOnly = kind === "modified" && oldMode !== undefined && newMode !== undefined && oldMode !== newMode;
    if (kind !== "added" && kind !== "deleted" && !modeOnly) return undefined;
  } else if (oldMode === undefined && newMode === undefined) return undefined;
  return { ...parsed.section, hunks };
}
function headerTouchesReviewed(header: string, reviewedPaths: ReadonlySet<string>): boolean {
  const rest = header.slice("diff --git ".length), same = symmetricPaths(rest);
  if (same !== undefined) return reviewedPaths.has(same[0]);
  return [...reviewedPaths].some(path =>
    rest.startsWith(`a/${path} b/`) || rest.startsWith(`a/${path} "b/`) || rest.startsWith(`"a/${path}" `) ||
    rest.endsWith(` b/${path}`) || rest.endsWith(` "b/${path}"`));
}
function parseDiff(diff: string, allowEmpty: boolean, reviewedPaths?: ReadonlySet<string>): readonly DiffSection[] | undefined {
  if (diff === "") return allowEmpty ? [] : undefined;
  if (!diff.endsWith("\n")) return undefined;
  const lines = diff.slice(0, -1).split("\n"), sections: DiffSection[] = [], seen = new Set<string>();
  if (!lines[0]!.startsWith("diff --git ")) return undefined;
  let sectionCount = 0;
  for (let startIndex = 0; startIndex < lines.length;) {
    let endIndex = startIndex + 1;
    while (endIndex < lines.length && !lines[endIndex]!.startsWith("diff --git ")) endIndex++;
    sectionCount++;
    if (reviewedPaths !== undefined && !headerTouchesReviewed(lines[startIndex]!, reviewedPaths)) { startIndex = endIndex; continue; }
    const section = parseSection(lines, startIndex, endIndex);
    if (section === undefined) return undefined;
    const key = `${section.oldPath}\0${section.newPath}`;
    if (seen.has(key)) return undefined;
    seen.add(key); sections.push(section); startIndex = endIndex;
  }
  return sectionCount < GITHUB_COMPARE_FILE_LIMIT ? sections : undefined;
}
function extractAtomicEdits(hunks: readonly Hunk[]): readonly AtomicEdit[] {
  const edits: AtomicEdit[] = [];
  for (const hunk of hunks) {
    let oldLine = hunk.oldCount === 0 ? hunk.oldStart + 1 : hunk.oldStart, runStart: number | undefined, delCount = 0, addCount = 0;
    const flush = () => { if (runStart === undefined) return; edits.push({ oldStart: runStart, delCount, addCount }); runStart = undefined; delCount = 0; addCount = 0; };
    for (const line of hunk.lines) {
      if (line.startsWith(" ")) { flush(); oldLine++; }
      else if (line.startsWith("-")) { runStart ??= oldLine; delCount++; oldLine++; }
      else if (line.startsWith("+")) { runStart ??= oldLine; addCount++; }
    }
    flush();
  }
  return edits;
}

function editShiftForHunk(edit: AtomicEdit, rangeStart: number, rangeEnd: number, zeroContext: boolean): number | undefined {
  if (edit.delCount === 0) {
    if (edit.oldStart < rangeStart) return edit.addCount;
    return edit.oldStart <= (zeroContext ? rangeStart : rangeEnd + 1) ? undefined : 0;
  }
  const editEnd = edit.oldStart + edit.delCount - 1;
  if (editEnd < (zeroContext ? rangeStart - 1 : rangeStart)) return edit.addCount - edit.delCount;
  return edit.oldStart <= (zeroContext ? rangeStart : rangeEnd) ? undefined : 0;
}

function mapHunk(hunk: Hunk, edits: readonly AtomicEdit[]): Hunk | undefined {
  let shift = 0;
  const [rangeStart, rangeEnd] = hunkBounds(hunk), zeroContext = hunk.oldCount === 0;
  for (const edit of edits) {
    const delta = editShiftForHunk(edit, rangeStart, rangeEnd, zeroContext);
    if (delta === undefined) return undefined;
    shift += delta;
  }
  return { ...hunk, oldStart: hunk.oldStart + shift, newStart: hunk.newStart + shift };
}

function mapSectionHunks(expected: DiffSection, intervening: readonly DiffSection[]): readonly Hunk[] | undefined {
  if (intervening.length === 0) return expected.hunks;
  if (intervening.length !== 1) return undefined;
  const between = intervening[0]!;
  if (between.binary || expected.kind !== "modified" || between.kind !== "modified" || between.oldMode !== between.newMode) return undefined;
  if (between.oldMode !== undefined && expected.oldMode !== undefined && between.oldMode !== expected.oldMode) return undefined;
  const edits = extractAtomicEdits(between.hunks), mapped: Hunk[] = [];
  for (const hunk of expected.hunks) {
    const shifted = mapHunk(hunk, edits);
    if (shifted === undefined) return undefined;
    const previous = mapped.at(-1);
    // Base deletions that pull two reviewed hunks adjacent let git coalesce them into one hunk.
    if (previous !== undefined && hunkBounds(previous)[1] + 1 >= hunkBounds(shifted)[0]) return undefined;
    mapped.push(shifted);
  }
  return mapped;
}

const hunksEqual = (expected: readonly Hunk[], actual: readonly Hunk[]): boolean =>
  expected.length === actual.length && expected.every((left, hunkIndex) => {
    const right = actual[hunkIndex]!;
    return left.oldStart === right.oldStart && left.oldCount === right.oldCount &&
      left.newStart === right.newStart && left.newCount === right.newCount &&
      left.lines.length === right.lines.length && left.lines.every((line, lineIndex) => line === right.lines[lineIndex]);
  });

function isSplitRename(expected: DiffSection, delivered: readonly DiffSection[], deliveredByKey: ReadonlyMap<string, DiffSection>): boolean {
  if (expected.kind === "renamed" || expected.kind === "copied") {
    const removed = expected.kind === "copied" || deliveredByKey.get(`${expected.oldPath}\0${expected.oldPath}`)?.kind === "deleted";
    return removed && deliveredByKey.get(`${expected.newPath}\0${expected.newPath}`)?.kind === "added";
  }
  return expected.kind === "deleted" && delivered.some(section => section.kind === "renamed" && section.oldPath === expected.oldPath);
}

function compareSections(reviewed: readonly DiffSection[], baseToParent: readonly DiffSection[], delivered: readonly DiffSection[]): boolean | undefined {
  if (reviewed.some(section => section.binary) || delivered.some(section => section.binary)) return undefined;
  const deliveredByKey = new Map(delivered.map(section => [`${section.oldPath}\0${section.newPath}`, section]));
  const betweenByPath = new Map<string, DiffSection[]>();
  const addPath = (path: string, section: DiffSection) => {
    const entries = betweenByPath.get(path) ?? [];
    if (!entries.includes(section)) entries.push(section);
    betweenByPath.set(path, entries);
  };
  for (const section of baseToParent) { addPath(section.oldPath, section); addPath(section.newPath, section); }
  let mismatch = reviewed.length !== delivered.length;
  for (const expected of reviewed) {
    const intervening = [...new Set([...(betweenByPath.get(expected.oldPath) ?? []), ...(betweenByPath.get(expected.newPath) ?? [])])];
    const mapped = mapSectionHunks(expected, intervening);
    if (mapped === undefined) return undefined;
    const actual = deliveredByKey.get(`${expected.oldPath}\0${expected.newPath}`);
    if (actual === undefined && isSplitRename(expected, delivered, deliveredByKey)) return undefined;
    if (actual === undefined || actual.kind !== expected.kind || actual.oldMode !== expected.oldMode ||
      actual.newMode !== expected.newMode || !hunksEqual(mapped, actual.hunks)) mismatch = true;
  }
  return !mismatch;
}

async function readCommitMeta(commit: Response, pull: { head: string; merge: string }): Promise<CommitMeta> {
  if (!commit.ok || commit.headers.has("link")) { await commit.body?.cancel(); return { status: "unread" }; }
  const commitText = await readBoundedText(commit, COMMIT_BYTE_LIMIT);
  if (commitText === undefined) return { status: "unread" };
  const body = asRecord(JSON.parse(commitText) as unknown);
  const parents: unknown[] = Array.isArray(body?.parents) ? body.parents : [];
  const firstParent = githubMergeShaSchema.safeParse(asRecord(parents[0])?.sha);
  if (body?.sha !== pull.merge || !firstParent.success || parents.length === 0 || parents.length > 2 || !Array.isArray(body.files)) return { status: "unread" };
  if (parents.length === 2) {
    const secondParent = githubMergeShaSchema.safeParse(asRecord(parents[1])?.sha);
    if (!secondParent.success) return { status: "unread" };
    if (secondParent.data !== pull.head) return { status: "mismatch" };
  }
  if (body.files.length >= GITHUB_COMPARE_FILE_LIMIT) return { status: "unread" };
  return { status: "ok", parent: firstParent.data, parentCount: parents.length, commitFiles: body.files.length };
}

async function readCompareMeta(reply: Response, mergeBase: string, requireCommits: boolean): Promise<number | undefined> {
  if (!reply.ok) { await reply.body?.cancel(); return undefined; }
  const text = await readBoundedText(reply, COMMIT_BYTE_LIMIT);
  const body = text === undefined ? undefined : asRecord(JSON.parse(text) as unknown);
  if (asRecord(body?.base_commit)?.sha !== mergeBase || asRecord(body?.merge_base_commit)?.sha !== mergeBase) return undefined;
  const totalCommits = body?.total_commits;
  return !requireCommits ? 0 : typeof totalCommits === "number" && Number.isSafeInteger(totalCommits) && totalCommits >= 1 ? totalCommits : undefined;
}
async function fetchDiffs(
  get: (path: string, accept: string) => Promise<Response>,
  mergeBase: string, parent: string, pull: { head: string; merge: string }, files: number, commitFiles: number,
): Promise<Readonly<{ reviewed: readonly DiffSection[]; between: readonly DiffSection[]; delivered: readonly DiffSection[] }> | undefined> {
  const responses = await Promise.all([
    get(`compare/${mergeBase}...${pull.head}`, DIFF_MEDIA), get(`compare/${parent}...${pull.merge}`, DIFF_MEDIA),
    mergeBase === parent ? Promise.resolve(undefined) : get(`compare/${mergeBase}...${parent}`, DIFF_MEDIA),
  ]);
  if (responses.some(reply => reply !== undefined && (!reply.ok || reply.headers.has("link")))) {
    await Promise.all(responses.map(async reply => { await reply?.body?.cancel(); }));
    return undefined;
  }
  const [reviewedText, deliveredText, betweenText] = await Promise.all(responses.map(reply => reply === undefined ? Promise.resolve(undefined) : readBoundedText(reply, DIFF_BYTE_LIMIT)));
  if (reviewedText === undefined || deliveredText === undefined || (mergeBase !== parent && betweenText === undefined)) return undefined;
  const reviewed = parseDiff(reviewedText, false), delivered = parseDiff(deliveredText, false);
  if (reviewed === undefined || delivered === undefined || reviewed.length !== files || delivered.length !== commitFiles) return undefined;
  const reviewedPaths = new Set(reviewed.flatMap(section => [section.oldPath, section.newPath]));
  const between = betweenText === undefined ? [] : parseDiff(betweenText, true, reviewedPaths);
  return between === undefined ? undefined : { reviewed, between, delivered };
}
function validDeliveryInputs(repository: string, pull: { head: string; merge: string }, mergeBase: string, files: number): string | undefined {
  const repo = normalizeRepositoryKey(repository);
  if (repo === undefined || !Number.isSafeInteger(files) || files <= 0 || files >= GITHUB_COMPARE_FILE_LIMIT) return undefined;
  return [pull.head, pull.merge, mergeBase].every(sha => githubMergeShaSchema.safeParse(sha).success) ? repo : undefined;
}
/**
 * Verifies that a merged commit delivered the reviewed PR changes at the exact mapped hunk locations,
 * content, and file modes, using a host GitHub App token scoped to `DELIVERY_APP_PERMISSIONS` (`contents: read`).
 *
 * GitHub API request cost per call (excluding App token minting in `createRepositoryToken`):
 * - 4 GETs when `mergeBase === parent`: `commits/{merge}`, `compare/{mergeBase}...{head}` (JSON + diff), `compare/{parent}...{merge}` (diff)
 * - 6 GETs when `mergeBase !== parent`: adds `compare/{mergeBase}...{parent}` (JSON + diff) to pin merge base and map hunk shifts
 *
 * Returns `true` when verified, `false` only on proven mismatch, or `undefined` when unread or ambiguous.
 */
export type DeliveryVerdict = "verified" | "mismatch" | "temporary" | "unreadable";
const deliveryErrorKind = (error: unknown, signal: AbortSignal): "temporary" | "unreadable" =>
  !signal.aborted && (error instanceof SyntaxError || (error instanceof TypeError && (error as NodeJS.ErrnoException).code === "ERR_ENCODING_INVALID_ENCODED_DATA")) ? "unreadable" : "temporary";
function trackReply(reply: Response, path: string, state: { temporary: boolean; permanent: boolean }): Response {
  if (!reply.ok) { if (reply.status === 429 || reply.status >= 500) state.temporary = true; else state.permanent = true; }
  else if (!path.endsWith("per_page=1") && reply.headers.has("link")) state.permanent = true;
  return reply;
}
const finalizeVerdict = (verdict: boolean | undefined, couldBeRebase: boolean, unread: () => DeliveryVerdict): DeliveryVerdict =>
  verdict === true ? "verified" : verdict === false && !couldBeRebase ? "mismatch" : unread();
const tokenFailure = (token: RepositoryToken, signal: AbortSignal): DeliveryVerdict | undefined =>
  signal.aborted || token.kind === "unverified" ? "temporary" : token.kind === "token" ? undefined : "unreadable";
export function readDeliveredDecisionVerdict(
  tokenFor: (repository: string) => Promise<RepositoryToken>,
  fetchRequest: typeof fetch = fetch,
  diagnostics: (message: string) => void = () => undefined,
) {
  return async (repository: string, pull: { head: string; merge: string }, mergeBase: string, files: number, signal: AbortSignal): Promise<DeliveryVerdict> => {
    if (signal.aborted) return "temporary";
    const repo = validDeliveryInputs(repository, pull, mergeBase, files);
    if (repo === undefined) return "unreadable";
    const state = { temporary: false, permanent: false }, unread = (): DeliveryVerdict => state.temporary && !state.permanent ? "temporary" : "unreadable";
    try {
      const token = await tokenFor(repository), denied = tokenFailure(token, signal);
      if (denied !== undefined || token.kind !== "token") return denied ?? "unreadable";
      const get = async (path: string, accept: string) => trackReply(await fetchRequest(new URL(`/repos/${repo}/${path}`, GITHUB_API_ORIGIN),
        { headers: { accept, authorization: `Bearer ${token.token}` }, signal, redirect: "error" }), path, state);
      const meta = await readCommitMeta(await get(`commits/${pull.merge}?per_page=100`, JSON_MEDIA), pull);
      if (meta.status !== "ok") return meta.status === "mismatch" ? "mismatch" : unread();
      const [reviewedCommits, betweenOk] = await Promise.all([
        get(`compare/${mergeBase}...${pull.head}?per_page=1`, JSON_MEDIA).then(reply => readCompareMeta(reply, mergeBase, true)),
        mergeBase === meta.parent ? Promise.resolve(0) : get(`compare/${mergeBase}...${meta.parent}?per_page=1`, JSON_MEDIA).then(reply => readCompareMeta(reply, mergeBase, false)),
      ]);
      if (reviewedCommits === undefined || betweenOk === undefined) return unread();
      const couldBeMultiCommitRebase = meta.parentCount === 1 && reviewedCommits > 1 && meta.parent !== mergeBase;
      if (meta.commitFiles === 0) return couldBeMultiCommitRebase ? "unreadable" : "mismatch";
      if (couldBeMultiCommitRebase && meta.commitFiles !== files) return "unreadable";
      const diffs = await fetchDiffs(get, mergeBase, meta.parent, pull, files, meta.commitFiles);
      const verdict = diffs === undefined ? undefined : compareSections(diffs.reviewed, diffs.between, diffs.delivered);
      return finalizeVerdict(verdict, couldBeMultiCommitRebase, unread);
    } catch (error: unknown) {
      // Name only: a fetch or parse error message can quote token or response data.
      diagnostics(`Design decision delivery read failed: ${error instanceof Error ? error.name : "unknown"}`);
      return deliveryErrorKind(error, signal);
    }
  };
}
export function readDeliveredDecision(tokenFor: (repository: string) => Promise<RepositoryToken>, fetchRequest: typeof fetch = fetch, diagnostics: (message: string) => void = () => undefined) {
  const read = readDeliveredDecisionVerdict(tokenFor, fetchRequest, diagnostics);
  return async (repository: string, pull: { head: string; merge: string }, mergeBase: string, files: number, signal: AbortSignal): Promise<boolean | undefined> => {
    const verdict = await read(repository, pull, mergeBase, files, signal);
    return verdict === "verified" ? true : verdict === "mismatch" ? false : undefined;
  };
}
