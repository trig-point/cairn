import type { ChangedFile } from "./diff-facts.ts";

const FILES_PER_PAGE = 100;
// GitHub lists at most this many files of a pull request, and of a comparison.
const PULL_FILES_CAP = 3000;
const COMPARE_FILES_CAP = 300;

export type GitHubRequest = (endpoint: string) => Promise<unknown>;
export type PullTarget = Readonly<{ repository: string; pr: number; headSha: string }>;
export type PullMissing = "target" | "pull-request" | "files-page" | "page-limit" | "head" | "changed" | "comparison";
export type PullReading =
  | Readonly<{ read: true; headSha: string; files: readonly ChangedFile[] }>
  | Readonly<{ read: false; missing: PullMissing }>;

class Unread extends Error {
  readonly missing: PullMissing;
  constructor(missing: PullMissing, options?: ErrorOptions) {
    super(missing, options);
    this.missing = missing;
  }
}

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => (value !== null && typeof value === "object" ? value as Fields : {});
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function need(condition: boolean, missing: PullMissing): asserts condition {
  if (!condition) throw new Unread(missing);
}

async function ask(request: GitHubRequest, endpoint: string, missing: PullMissing): Promise<unknown> {
  try {
    return await request(endpoint);
  } catch (error) {
    throw new Unread(missing, { cause: error });
  }
}

async function readPull(request: GitHubRequest, route: string) {
  const pull = fields(await ask(request, route, "pull-request"));
  const head = fields(pull.head).sha;
  const base = fields(pull.base).sha;
  const count = pull.changed_files;
  need(typeof head === "string" && typeof base === "string" && isCount(count), "pull-request");
  return { head: head.toLowerCase(), base, count };
}

function changedFile(row: unknown, missing: PullMissing): ChangedFile {
  const { filename, previous_filename: previous, status, additions, deletions } = fields(row);
  need(typeof filename === "string" && filename !== "" && typeof status === "string" && isCount(additions) && isCount(deletions), missing);
  need(status !== "renamed" || typeof previous === "string", missing);
  return { filename, status, additions, deletions, ...(typeof previous === "string" ? { previousFilename: previous } : {}) };
}

// A removed file's URL names the base, so only the other rows show which head a page belongs to.
function belongsTo(row: unknown, headSha: string): boolean {
  const { status, contents_url: url } = fields(row);
  return status === "removed" || (typeof url === "string" && URL.canParse(url) && new URL(url).searchParams.get("ref") === headSha);
}

async function readFiles(request: GitHubRequest, route: string, headSha: string, count: number) {
  const files = new Map<string, ChangedFile>();
  let unproven = false;
  for (let page = 1; page <= Math.max(1, Math.ceil(count / FILES_PER_PAGE)); page += 1) {
    const rows = await ask(request, `${route}/files?per_page=${FILES_PER_PAGE}&page=${page}`, "files-page");
    need(Array.isArray(rows), "files-page");
    need(rows.length === Math.min(FILES_PER_PAGE, count - files.size), "changed");
    need(rows.every((row) => belongsTo(row, headSha)), "head");
    unproven ||= rows.length > 0 && rows.every((row) => fields(row).status === "removed");
    for (const file of rows.map((row) => changedFile(row, "files-page"))) {
      need(!files.has(file.filename), "changed");
      files.set(file.filename, file);
    }
  }
  return { files, unproven };
}

// The three-dot comparison starts at the merge base, so a branch behind its base still matches.
async function confirmByComparison(request: GitHubRequest, endpoint: string, files: ReadonlyMap<string, ChangedFile>) {
  const rows = fields(await ask(request, endpoint, "comparison")).files;
  need(Array.isArray(rows) && rows.length === files.size && rows.length < COMPARE_FILES_CAP, "comparison");
  const compared = rows.map((row) => changedFile(row, "comparison"));
  need(new Set(compared.map((file) => file.filename)).size === files.size && compared.every((exact) => {
    const file = files.get(exact.filename);
    return file?.status === exact.status && file.additions === exact.additions && file.deletions === exact.deletions;
  }), "comparison");
}

/** The pull request's files at exactly `headSha`, or what could not be read. Never a partial list. */
export async function readPullFiles(target: PullTarget, request: GitHubRequest): Promise<PullReading> {
  const headSha = target.headSha.toLowerCase();
  if (!/^[\w-]+\/(?!\.\.?$)[\w.-]+$/.test(target.repository) || !/^[0-9a-f]{40}$/.test(headSha) ||
      !Number.isSafeInteger(target.pr) || target.pr < 1) return { read: false, missing: "target" };
  const repository = `repos/${target.repository}`;
  const route = `${repository}/pulls/${target.pr}`;
  try {
    const before = await readPull(request, route);
    need(before.head === headSha, "head");
    need(before.count < PULL_FILES_CAP, "page-limit");
    const { files, unproven } = await readFiles(request, route, headSha, before.count);
    const after = await readPull(request, route);
    need(after.head === headSha, "head");
    need(after.base === before.base && after.count === before.count, "changed");
    if (unproven) await confirmByComparison(request, `${repository}/compare/${before.base}...${headSha}`, files);
    return { read: true, headSha, files: [...files.values()] };
  } catch (error) {
    if (error instanceof Unread) return { read: false, missing: error.missing };
    throw error;
  }
}
