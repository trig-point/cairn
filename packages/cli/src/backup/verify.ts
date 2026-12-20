import type { BackupRole } from "@cairn/host-service";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  GENERATED_PATHS,
  GITATTRIBUTES_PATH,
  GITATTRIBUTES_TEXT,
  gitBlobId,
  INBOX_MEMBER_PREFIX,
  type ManifestMember,
  MANIFEST_PATH,
  parseManifest,
  RESTORE_PATH,
  restoreText,
  roleLayout,
  type RoleLayout,
  sha256Hex,
  storeMemberPath,
} from "./format.ts";
import { firstLine, type GitRunner } from "./git.ts";

export type VerifyRequest = Readonly<{
  /** A clone or bare repository on this machine holding the backup branch. */
  source: string;
  branch: string;
  /** Defaults to the branch tip; an older commit must be on the branch. */
  commit: string | undefined;
  /** Empty or absent; every listed member is written here, and a restore copies only from here. */
  extractDirectory: string;
}>;

export type VerifyResult = Readonly<{ commit: string | null; problems: readonly string[]; members: number }>;

type TreeEntry = Readonly<{ mode: string; type: string; blob: string; path: string }>;

/**
 * Reads the commit from the object database (never a checkout, so a modified working tree or a
 * transforming filter cannot change what is checked), writes each listed blob into the extract
 * directory, and checks the whole branch against the format: the role's required members, no path
 * outside them, every hash, the generated files byte for byte, and each store's integrity.
 */
export async function verifyBackup(request: VerifyRequest, git: GitRunner, sqlite: typeof import("node:sqlite")): Promise<VerifyResult> {
  const extractProblem = await prepareExtractDirectory(request.extractDirectory);
  if (extractProblem !== undefined) return { commit: null, problems: [extractProblem], members: 0 };
  const scratch = await mkdtemp(join(tmpdir(), "cairn-backup-verify-"));
  try {
    const repository = join(scratch, "repository.git");
    const inRepository = (argumentList: readonly string[]) => git({ step: "verify", arguments: ["--git-dir", repository, ...argumentList] });
    const created = await git({ step: "verify", arguments: ["init", "--bare", "--quiet", "--template=", repository] });
    if (created.exitCode !== 0) return fail(null, `cannot create a scratch repository: ${firstLine(created.stderr)}`);
    const localRef = "refs/cairn-backup/verify";
    const fetched = await inRepository(["fetch", "--quiet", "--no-tags", request.source, `+refs/heads/${request.branch}:${localRef}`]);
    if (fetched.exitCode !== 0) return fail(null, `cannot fetch ${request.branch} from ${request.source}: ${firstLine(fetched.stderr)}`);
    const tip = (await inRepository(["rev-parse", "--verify", `${localRef}^{commit}`])).stdout.toString("utf8").trim();
    const commit = request.commit ?? tip;
    if (request.commit !== undefined) {
      const onBranch = await inRepository(["merge-base", "--is-ancestor", request.commit, tip]);
      if (onBranch.exitCode !== 0) return fail(null, `${request.commit} is not a commit on ${request.branch}`);
    }
    const listed = await inRepository(["ls-tree", "-r", "-z", "--full-tree", commit]);
    if (listed.exitCode !== 0) return fail(commit, `cannot list ${commit}: ${firstLine(listed.stderr)}`);
    const entries = parseTree(listed.stdout.toString("utf8"));
    const readBlob = async (blob: string): Promise<Buffer | undefined> => {
      const read = await inRepository(["cat-file", "blob", blob]);
      return read.exitCode === 0 ? read.stdout : undefined;
    };
    const problems = await checkTree(entries, readBlob, request.extractDirectory, sqlite);
    return { commit, problems, members: entries.length - GENERATED_PATHS.length };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

type ReadBlob = (blob: string) => Promise<Buffer | undefined>;

async function checkTree(
  entries: readonly TreeEntry[],
  readBlob: ReadBlob,
  extractDirectory: string,
  sqlite: typeof import("node:sqlite"),
): Promise<string[]> {
  const problems: string[] = entries.flatMap(entryShapeProblems);
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const manifestEntry = byPath.get(MANIFEST_PATH);
  const manifestBytes = manifestEntry === undefined ? undefined : await readBlob(manifestEntry.blob);
  if (manifestBytes === undefined) return [...problems, "manifest.json is missing"];
  const reading = parseManifest(manifestBytes.toString("utf8"));
  if ("problem" in reading) return [...problems, reading.problem];
  const manifest = reading.manifest;
  const layout = roleLayout(manifest.role);

  problems.push(...(await generatedFileProblems(manifest.role, byPath, readBlob)));
  const listed = new Set<string>();
  for (const member of manifest.members) {
    if (listed.has(member.path)) problems.push(`${member.path} is listed twice`);
    listed.add(member.path);
    problems.push(...(await checkMember(member, { role: manifest.role, layout, byPath, readBlob, extractDirectory })));
  }
  for (const entry of entries) {
    if (!GENERATED_PATHS.includes(entry.path) && !listed.has(entry.path)) problems.push(`${entry.path} is in the tree but not in the manifest`);
  }
  const storeNames = manifest.stores.map((store) => store.name).sort();
  if (storeNames.join("\n") !== [...layout.stores].sort().join("\n")) problems.push(`the manifest's stores are not the ${manifest.role} role's`);
  for (const name of layout.stores) {
    const path = storeMemberPath(name);
    if (!listed.has(path)) {
      problems.push(`required member ${path} is missing`);
      continue;
    }
    problems.push(...checkIntegrity(sqlite, join(extractDirectory, ...path.split("/")), path));
  }
  await writeFile(join(extractDirectory, MANIFEST_PATH), manifestBytes, { flag: "wx", mode: 0o600 });
  return problems;
}

function entryShapeProblems(entry: TreeEntry): string[] {
  const problems: string[] = [];
  if (entry.mode !== "100644" || entry.type !== "blob") problems.push(`${entry.path} has mode ${entry.mode} ${entry.type}, not 100644 blob`);
  if (!isSafeRelativePath(entry.path)) problems.push(`${entry.path} is not a safe relative path`);
  return problems;
}

async function generatedFileProblems(role: BackupRole, byPath: ReadonlyMap<string, TreeEntry>, readBlob: ReadBlob): Promise<string[]> {
  const problems: string[] = [];
  for (const [path, text] of [[GITATTRIBUTES_PATH, GITATTRIBUTES_TEXT], [RESTORE_PATH, restoreText(role)]] as const) {
    const entry = byPath.get(path);
    const bytes = entry === undefined ? undefined : await readBlob(entry.blob);
    if (bytes === undefined || !bytes.equals(Buffer.from(text, "utf8"))) problems.push(`${path} is missing or differs from what this format generates for the ${role} role`);
  }
  return problems;
}

type MemberContext = Readonly<{
  role: BackupRole;
  layout: RoleLayout;
  byPath: ReadonlyMap<string, TreeEntry>;
  readBlob: ReadBlob;
  extractDirectory: string;
}>;

/** Checks one manifest member against the tree and, when it can be read, extracts it. */
async function checkMember(member: ManifestMember, context: MemberContext): Promise<string[]> {
  if (!isSafeRelativePath(member.path) || !isAllowedMember(member.path, context.layout)) {
    return [`${member.path} is not a member the ${context.role} role may hold`];
  }
  const problems: string[] = [];
  if (!/^[0-9a-f]{64}$/u.test(member.sha256)) problems.push(`${member.path} has a malformed sha256`);
  const entry = context.byPath.get(member.path);
  if (entry === undefined) return [...problems, `${member.path} is listed but not in the tree`];
  const bytes = await context.readBlob(entry.blob);
  if (bytes === undefined) return [...problems, `${member.path} cannot be read`];
  if (bytes.byteLength !== member.size || sha256Hex(bytes) !== member.sha256 || gitBlobId(bytes) !== member.blob || entry.blob !== member.blob) {
    problems.push(`${member.path} does not match its manifest entry`);
  }
  const target = join(context.extractDirectory, ...member.path.split("/"));
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
  return problems;
}

function checkIntegrity(sqlite: typeof import("node:sqlite"), path: string, label: string): string[] {
  try {
    const database = new sqlite.DatabaseSync(path, { readOnly: true });
    try {
      const rows = database.prepare("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
      const verdict = rows.map((row) => String(Object.values(row)[0]));
      return verdict.length === 1 && verdict[0] === "ok" ? [] : [`${label} fails integrity_check`];
    } finally {
      database.close();
    }
  } catch (error) {
    return [`${label} cannot be opened: ${firstLine(error instanceof Error ? error.message : String(error))}`];
  }
}

function isAllowedMember(path: string, layout: RoleLayout): boolean {
  if (layout.stores.some((name) => storeMemberPath(name) === path)) return true;
  return layout.inbox && path.startsWith(INBOX_MEMBER_PREFIX) && path.length > INBOX_MEMBER_PREFIX.length;
}

function isSafeRelativePath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function parseTree(text: string): TreeEntry[] {
  return text
    .split("\0")
    .filter((record) => record !== "")
    .map((record) => {
      const tab = record.indexOf("\t");
      const [mode = "", type = "", blob = ""] = record.slice(0, tab).split(" ");
      return { mode, type, blob, path: record.slice(tab + 1) };
    });
}

async function prepareExtractDirectory(path: string): Promise<string | undefined> {
  try {
    const names = await readdir(path);
    return names.length === 0 ? undefined : `the extract directory ${path} is not empty`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return `the extract directory ${path} cannot be read`;
  }
  await mkdir(path, { recursive: true, mode: 0o700 });
  return undefined;
}

function fail(commit: string | null, problem: string): VerifyResult {
  return { commit, problems: [problem], members: 0 };
}
