import { classifyRemoteFailure, createGitRunner, type GitRunner, type Scheduler } from "./backup/git.ts";
import { assertBootstrapFiles, type BootstrapFile, type BootstrapTemplate } from "@cairn/corpus-core";
import { isolatedGitEnvironment } from "./git-environment.ts";
export { corpusSshCommand } from "./git-environment.ts";

export function corpusGitEnvironment(environment: NodeJS.ProcessEnv, sshCommand?: string, platform = process.platform): Record<string, string> {
  return isolatedGitEnvironment(environment, sshCommand, platform, { name: "cairn-corpus-bootstrap", email: "cairn-corpus-bootstrap@localhost" }, true);
}

export function corpusGitRunner(environment: NodeJS.ProcessEnv, sshCommand?: string, cwd?: string): GitRunner {
  const scheduleAfter: Scheduler = (delay, callback) => { const timer = setTimeout(callback, delay); return () => clearTimeout(timer); };
  // URL reads must not inherit rewrites from the caller's repository or its parents.
  const run = createGitRunner({ ...(cwd === undefined ? {} : { cwd }), environment: { ...corpusGitEnvironment(environment, sshCommand), ...(cwd === undefined ? {} : { GIT_CEILING_DIRECTORIES: cwd }) }, scheduleAfter,
    onBudgetExpired: (_step, processId) => { if (processId !== undefined) { try { process.kill(processId, "SIGKILL"); } catch { /* The child may have exited as the timer fired. */ } } } });
  return (call) => run({ ...call, arguments: ["-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
    "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false", "-c", "credential.helper=", ...call.arguments] });
}

export async function gitOutput(run: GitRunner, args: readonly string[], step = args[0] ?? "git"): Promise<Buffer> {
  const result = await run({ step, arguments: args });
  if (result.exitCode !== 0) throw new Error(`CORPUS_GIT_FAILED: ${step}; exit=${String(result.exitCode)}`);
  return result.stdout;
}

export type AdvertisedRef = Readonly<{ oid: string; name: string }>;

/** stderr is reduced to a classified cause, never echoed, so key paths stay out of the refusal. */
export function parseCorpusAdvertisement(result: Readonly<{ exitCode: number; stdout: Buffer; stderr: string }>): readonly AdvertisedRef[] {
  if (result.exitCode !== 0) {
    const failure = classifyRemoteFailure(result.stderr);
    const cause = failure === "ssh-auth-failed" ? "GitHub denied the key or found no repository"
      : failure === "host-key-mismatch" ? "GitHub's host key did not match" : `git exited ${String(result.exitCode)}`;
    throw new Error(`CORPUS_REMOTE_UNREADABLE: ${cause}`);
  }
  if (result.stdout.length === 0) return [];
  const text = result.stdout.toString("utf8");
  if (!text.endsWith("\n")) throw new Error("CORPUS_REFS_MALFORMED");
  const names = new Set<string>();
  return text.slice(0, -1).split("\n").map((line) => {
    const match = /^([a-f0-9]{40}|[a-f0-9]{64})\t(HEAD|refs\/[^\s\0]+)$/u.exec(line);
    if (match?.[1] === undefined || match[2] === undefined || names.has(match[2])) throw new Error("CORPUS_REFS_MALFORMED");
    names.add(match[2]);
    return { oid: match[1], name: match[2] };
  });
}

export async function advertiseCorpus(run: GitRunner, remote: string): Promise<readonly AdvertisedRef[]> {
  return parseCorpusAdvertisement(await run({ step: "advertisement", arguments: ["ls-remote", remote] }));
}

export async function verifyGitTemplate(run: GitRunner, root: string, commit: string, template: BootstrapTemplate): Promise<string> {
  const tree = (await gitOutput(run, ["-C", root, "rev-parse", `${commit}^{tree}`], "tree")).toString("utf8").trim();
  const listing = (await gitOutput(run, ["-C", root, "ls-tree", "-rz", "--full-tree", tree], "tree-files")).toString("utf8");
  if (!listing.endsWith("\0")) throw new Error("CORPUS_TREE_MALFORMED");
  const rows = listing.slice(0, -1).split("\0");
  if (rows.length !== template.files.length) throw new Error("CORPUS_TEMPLATE_MISMATCH: file count");
  const files: BootstrapFile[] = [];
  for (const row of rows) {
    const match = /^(100644) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([^\0]+)$/u.exec(row);
    if (match?.[2] === undefined || match[3] === undefined) throw new Error("CORPUS_TEMPLATE_MISMATCH: mode or object");
    const bytes = await gitOutput(run, ["-C", root, "cat-file", "blob", match[2]], "blob-content");
    files.push({ path: match[3], mode: "100644", text: bytes.toString("utf8") });
  }
  assertBootstrapFiles(files, template);
  return tree;
}

export async function createCorpusCommit(run: GitRunner, root: string, remote: string, emptyConfig: string, template: BootstrapTemplate): Promise<Readonly<{ commit: string; tree: string }>> {
  await gitOutput(run, ["-c", `init.templateDir=${emptyConfig}`, "init", "--initial-branch=main", root]);
  const origin = await run({ step: "existing-origin", arguments: ["-C", root, "remote", "get-url", "origin"] });
  if (origin.exitCode !== 0) await gitOutput(run, ["-C", root, "remote", "add", "origin", remote]);
  else if (origin.stdout.toString("utf8").trim() !== remote) throw new Error("CORPUS_ORIGIN_CHANGED");
  const existing = await run({ step: "existing-head", arguments: ["-C", root, "rev-parse", "--verify", "HEAD"] });
  if (existing.exitCode === 0) {
    const commit = existing.stdout.toString("utf8").trim();
    return { commit, tree: await verifyGitTemplate(run, root, commit, template) };
  }
  await gitOutput(run, ["-C", root, "add", "--", ...template.files.map((file) => file.path)]);
  await gitOutput(run, ["-C", root, "update-index", "--chmod=-x", "--", ...template.files.map((file) => file.path)]);
  await gitOutput(run, ["-c", `core.hooksPath=${emptyConfig}`, "-c", "commit.gpgSign=false", "-C", root, "commit", "-m", "Initialize corpus layout and conventions"]);
  const commit = (await gitOutput(run, ["-C", root, "rev-parse", "HEAD"])).toString("utf8").trim();
  return { commit, tree: await verifyGitTemplate(run, root, commit, template) };
}

export async function pushCorpusCreateOnly(run: GitRunner, root: string, commit: string): Promise<void> {
  await gitOutput(run, ["-C", root, "push", "--force-with-lease=refs/heads/main:", "origin", `${commit}:refs/heads/main`], "create-only-push");
}
