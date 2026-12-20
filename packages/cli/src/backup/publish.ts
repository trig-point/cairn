import type { BackupRole } from "@cairn/host-service";
import { MANIFEST_PATH, parseManifest } from "./format.ts";
import { classifyRemoteFailure, firstLine, type GitRunner } from "./git.ts";

export type TreeFile = Readonly<{ path: string; stagedPath: string; blob: string }>;

export type PublishRequest = Readonly<{
  git: GitRunner;
  remoteUrl: string;
  branch: string;
  role: BackupRole;
  nodeId: string;
  /** A fresh bare repository path; created here, removed by the caller with the run directory. */
  repositoryPath: string;
  indexPath: string;
  files: readonly TreeFile[];
  commitMessage: string;
}>;

export type PublishResult =
  | Readonly<{ kind: "pushed"; commit: string }>
  | Readonly<{ kind: "unchanged"; commit: string }>
  | Readonly<{ kind: "missed"; misses: readonly string[] }>;

type RemoteTip = Readonly<{ commit: string; tree: string }> | null;

/**
 * Builds the commit with plumbing from explicit entries (no working tree, index filters, ignores or
 * hooks take part), checks the stored tree against the intended one before any push, pushes without
 * force to the role's own branch, and then requires the remote to report exactly that commit.
 */
export async function publishTree(request: PublishRequest): Promise<PublishResult> {
  const inRepository = repositoryRunner(request);
  const tip = await openRemoteTip(request, inRepository);
  if ("misses" in tip) return tip.result;

  for (const file of request.files) {
    const hashed = await inRepository("commit", ["hash-object", "-w", "--no-filters", file.stagedPath]);
    if (hashed.exitCode !== 0) return missed(`commit-failed hash-object ${file.path} ${firstLine(hashed.stderr)}`);
    if (hashed.stdout.toString("utf8").trim() !== file.blob) return missed(`tree-mismatch ${file.path} blob`);
  }
  const indexRecords = request.files.map((file) => `100644 blob ${file.blob}\t${file.path}\0`).join("");
  const indexEnvironment = { GIT_INDEX_FILE: request.indexPath };
  const indexed = await inRepository("commit", ["update-index", "-z", "--add", "--index-info"], { input: indexRecords, env: indexEnvironment });
  if (indexed.exitCode !== 0) return missed(`commit-failed update-index ${firstLine(indexed.stderr)}`);
  const written = await inRepository("commit", ["write-tree"], { env: indexEnvironment });
  if (written.exitCode !== 0) return missed(`commit-failed write-tree ${firstLine(written.stderr)}`);
  const tree = written.stdout.toString("utf8").trim();
  if (tip.value !== null && tip.value.tree === tree) return { kind: "unchanged", commit: tip.value.commit };

  const parent = tip.value === null ? [] : ["-p", tip.value.commit];
  const committed = await inRepository("commit", ["commit-tree", "--no-gpg-sign", tree, ...parent, "-F", "-"], { input: request.commitMessage });
  if (committed.exitCode !== 0) return missed(`commit-failed commit-tree ${firstLine(committed.stderr)}`);
  const commit = committed.stdout.toString("utf8").trim();
  const treeProblem = await checkStoredTree(request, inRepository, commit);
  if (treeProblem !== undefined) return missed(treeProblem);

  const pushed = await inRepository("push", ["push", "--quiet", "--no-verify", request.remoteUrl, `${commit}:refs/heads/${request.branch}`]);
  if (pushed.exitCode !== 0) {
    const remoteFailure = classifyRemoteFailure(pushed.stderr);
    if (remoteFailure !== undefined) return missed(`${remoteFailure} ${firstLine(pushed.stderr)}`);
    const rejected = /\[rejected\]|non-fast-forward|fetch first|stale info|\[remote rejected\]/u.test(pushed.stderr);
    return missed(`${rejected ? "push-rejected" : "push-failed"} ${firstLine(pushed.stderr)}`);
  }
  const confirmed = await listRemoteBranch(request, "verify-push");
  if ("miss" in confirmed) return missed(`push-unverified ${confirmed.miss}`);
  if (confirmed.commit !== commit) return missed(`push-unverified the remote reports ${confirmed.commit ?? "no branch"}`);
  return { kind: "pushed", commit };
}

type InRepository = (step: string, argumentList: readonly string[], extra?: Partial<{ input: string | Buffer; env: Record<string, string> }>) => ReturnType<GitRunner>;
type RemoteRequest = Pick<PublishRequest, "git" | "remoteUrl" | "branch" | "role" | "nodeId" | "repositoryPath">;
type TipReading = Readonly<{ value: RemoteTip }> | Readonly<{ misses: true; result: PublishResult }>;

export type RemoteInspection =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "backup"; commit: string }>
  | Readonly<{ kind: "missed"; misses: readonly string[] }>;

/**
 * What `init` checks before it writes a job: the role's branch is absent (the first run creates
 * it) or its tip carries this format, role and node. Other branches are never read.
 */
export async function inspectRemoteBranch(request: RemoteRequest): Promise<RemoteInspection> {
  const tip = await openRemoteTip(request, repositoryRunner(request));
  if ("misses" in tip) return tip.result.kind === "missed" ? tip.result : { kind: "missed", misses: ["fetch-failed"] };
  return tip.value === null ? { kind: "absent" } : { kind: "backup", commit: tip.value.commit };
}

function repositoryRunner(request: Pick<PublishRequest, "git" | "repositoryPath">): InRepository {
  return (step, argumentList, extra) =>
    request.git({
      step,
      arguments: ["--git-dir", request.repositoryPath, ...argumentList],
      ...(extra?.input === undefined ? {} : { input: extra.input }),
      ...(extra?.env === undefined ? {} : { extraEnvironment: extra.env }),
    });
}

// Every run and every init uses a fresh throwaway repository, so no git lock is ever inherited.
async function openRemoteTip(request: RemoteRequest, inRepository: InRepository): Promise<TipReading> {
  const created = await request.git({ step: "fetch", arguments: ["init", "--bare", "--quiet", "--template=", request.repositoryPath] });
  if (created.exitCode !== 0) return { misses: true, result: missed(`staging-failed git init ${firstLine(created.stderr)}`) };
  return readRemoteTip(request, inRepository);
}

async function readRemoteTip(request: RemoteRequest, inRepository: InRepository): Promise<TipReading> {
  const listed = await listRemoteBranch(request, "fetch");
  if ("miss" in listed) return { misses: true, result: missed(listed.miss) };
  // A successful listing that omits the ref is an absent branch: the first run creates it parentless.
  if (listed.commit === null) return { value: null };
  const localRef = "refs/cairn-backup/tip";
  const fetched = await inRepository("fetch", ["fetch", "--quiet", "--depth=1", "--no-tags", request.remoteUrl, `+refs/heads/${request.branch}:${localRef}`]);
  if (fetched.exitCode !== 0) {
    const remoteFailure = classifyRemoteFailure(fetched.stderr);
    return { misses: true, result: missed(`${remoteFailure ?? "fetch-failed"} ${firstLine(fetched.stderr)}`) };
  }
  const commit = (await inRepository("fetch", ["rev-parse", "--verify", `${localRef}^{commit}`])).stdout.toString("utf8").trim();
  const tree = (await inRepository("fetch", ["rev-parse", "--verify", `${localRef}^{tree}`])).stdout.toString("utf8").trim();
  const manifestBlob = await inRepository("fetch", ["cat-file", "blob", `${localRef}:${MANIFEST_PATH}`]);
  if (manifestBlob.exitCode !== 0 || commit === "" || tree === "") {
    return { misses: true, result: missed(`remote-not-a-backup ${request.branch} has no manifest.json`) };
  }
  const reading = parseManifest(manifestBlob.stdout.toString("utf8"));
  if ("problem" in reading) return { misses: true, result: missed(`remote-not-a-backup ${reading.problem}`) };
  if (reading.manifest.role !== request.role || reading.manifest.nodeId !== request.nodeId) {
    return {
      misses: true,
      result: missed(`remote-not-a-backup ${request.branch} holds role ${reading.manifest.role} of node ${reading.manifest.nodeId}`),
    };
  }
  return { value: { commit, tree } };
}

type RemoteBranch = Readonly<{ commit: string | null }> | Readonly<{ miss: string }>;

async function listRemoteBranch(
  request: Pick<PublishRequest, "git" | "remoteUrl" | "branch">,
  step: string,
): Promise<RemoteBranch> {
  const ref = `refs/heads/${request.branch}`;
  const listed = await request.git({ step, arguments: ["ls-remote", "--refs", request.remoteUrl, ref] });
  if (listed.exitCode !== 0) {
    return { miss: `${classifyRemoteFailure(listed.stderr) ?? "fetch-failed"} ${firstLine(listed.stderr)}` };
  }
  const line = listed.stdout
    .toString("utf8")
    .split("\n")
    .map((row) => row.split("\t"))
    .find((columns) => columns[1] === ref);
  return { commit: line?.[0] ?? null };
}

async function checkStoredTree(request: PublishRequest, inRepository: InRepository, commit: string): Promise<string | undefined> {
  const listed = await inRepository("commit", ["ls-tree", "-r", "-z", "--full-tree", commit]);
  if (listed.exitCode !== 0) return `tree-mismatch ls-tree ${firstLine(listed.stderr)}`;
  const expected = new Map(request.files.map((file) => [file.path, file.blob]));
  const seen = new Set<string>();
  for (const record of listed.stdout.toString("utf8").split("\0").filter((row) => row !== "")) {
    const tab = record.indexOf("\t");
    const [mode, type, blob] = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    if (mode !== "100644" || type !== "blob") return `tree-mismatch ${path} mode ${mode ?? ""}`;
    if (expected.get(path) !== blob) return `tree-mismatch ${path} ${expected.has(path) ? "blob" : "unexpected path"}`;
    seen.add(path);
  }
  const absent = [...expected.keys()].filter((path) => !seen.has(path));
  return absent.length === 0 ? undefined : `tree-mismatch missing ${absent.join(", ")}`;
}

function missed(miss: string): PublishResult {
  return { kind: "missed", misses: [miss.trim()] };
}
