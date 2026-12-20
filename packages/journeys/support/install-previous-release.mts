import { createHash } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const PREVIOUS_RELEASE = {
  tag: "build-0c9a276f4061347a9328e3af101a409932e71d92",
  digest: "7b765fb817e7d21557c15b582edacff9865765cf2df347fd1fa7cc6c4bb69fdc",
};
export const previousCommit = () => PREVIOUS_RELEASE.tag.slice("build-".length);
export function previousReleaseMode(env = process.env): boolean {
  const mode = env.CAIRN_INSTALL_MODE;
  if (mode && mode !== "current" && mode !== "previous-release") throw new Error(`Unknown install mode: ${mode}`);
  return mode === "previous-release";
}
type Runner = (program: string, args: string[]) => Promise<string>;
type Platform = "macos-guest" | "windows";
type RunRepository = { repository: string; runId: string; platform: Platform; id: number; deleted?: boolean };
type Key = { id: number; title: string; fingerprint: string; publicKey: string };
export type PreviousInstall = { repository: RunRepository; head: string; tasks?: string[]; keys?: Key[]; remainingKeys?: Key[]; remainingRunning?: string[] };
export const previousReceipt = "previous-release.json";

export function previousRepositoryOwner(env = process.env): string {
  const prefix = env.CAIRN_MACOS_TEST_REPOSITORY_PREFIX;
  if (!prefix || !/^[A-Za-z0-9][A-Za-z0-9-]*\/setup-test-$/u.test(prefix)) throw new Error("Previous-release repository prefix must be owner/setup-test-");
  return prefix.split("/")[0]!;
}

// The repository lifecycle is retained for compatibility installs only.
export function nightlyRepository(owner: string, runId: string, platform: Platform): string {
  if (!["windows", "macos-guest"].includes(platform) || !/^[A-Za-z0-9][A-Za-z0-9-]*$/u.test(owner) || !/^[1-9][0-9]*$/u.test(runId)) throw new Error("Invalid nightly repository owner or run ID");
  return `${owner}/setup-test-nightly-${runId}-${platform}`;
}

export async function createNightlyRepository(owner: string, runId: string, platform: Platform, request: Runner): Promise<RunRepository> {
  const repository = nightlyRepository(owner, runId, platform);
  try {
    const account = JSON.parse(await request("gh", ["api", "user"])) as { login?: unknown } | null;
    if (account?.login !== owner) throw new Error("GitHub account differs from the nightly owner");
    const created = JSON.parse(await request("gh", ["api", "--method", "POST", "user/repos", "-f", `name=setup-test-nightly-${runId}-${platform}`, "-F", "private=true", "-F", "auto_init=false"])) as { id?: unknown; full_name?: unknown; private?: unknown; size?: unknown } | null;
    if (!Number.isSafeInteger(created?.id) || Number(created?.id) <= 0 || created?.full_name !== repository || created.private !== true || created.size !== 0) throw new Error("GitHub did not confirm an empty private repository");
    return { repository, runId, platform, id: created.id as number };
  } catch (error) { throw new Error(`Create run repository failed: ${repository}`, { cause: error }); }
}

export async function githubKeys(repository: string, request: Runner, repositoryPrefix: string): Promise<Key[]> {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/setup-test-$/u.test(repositoryPrefix) || !repository.startsWith(repositoryPrefix) || !/^[A-Za-z0-9][A-Za-z0-9-]*\/setup-test-nightly-[1-9][0-9]*-(?:windows|macos-guest)$/u.test(repository)) throw new Error("Replica deploy-key cleanup requires an owned setup-test repository");
  const pages: unknown = JSON.parse(await request("gh", ["api", "--paginate", "--slurp", `repos/${repository}/keys?per_page=100`]));
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) throw new Error("Unreadable deploy-key inventory");
  return (pages as Record<string, unknown>[][]).flat().map(key => {
    if (!Number.isSafeInteger(key.id) || Number(key.id) <= 0 || typeof key.title !== "string" || typeof key.key !== "string") throw new Error("Malformed deploy-key inventory");
    const material = /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+) ([A-Za-z0-9+/]+={0,2})(?:\s|$)/u.exec(key.key)?.[1];
    if (material === undefined) throw new Error("Unreadable deploy-key public material");
    return { id: key.id as number, title: key.title, publicKey: key.key, fingerprint: `SHA256:${createHash("sha256").update(Buffer.from(material, "base64")).digest("base64").replace(/=+$/u, "")}` };
  });
}

export async function deleteNightlyRepository(created: RunRepository, owner: string, runId: string, platform: Platform, request: Runner, summary: string): Promise<void> {
  const repository = nightlyRepository(owner, runId, platform);
  if (created.repository !== repository || created.runId !== runId || created.platform !== platform || !Number.isSafeInteger(created.id) || created.id <= 0) throw new Error(`Run repository deletion refused: ${repository}`);
  if (created.deleted) return;
  try {
    const current = JSON.parse(await request("gh", ["api", `repos/${repository}`])) as { id?: unknown; full_name?: unknown; private?: unknown } | null;
    if (current?.id !== created.id || current.full_name !== repository || current.private !== true) throw new Error("Repository identity changed");
    for (const key of await githubKeys(repository, request, `${owner}/setup-test-`)) await request("gh", ["api", "--method", "DELETE", `repos/${repository}/keys/${key.id}`]);
    await request("gh", ["api", "--method", "DELETE", `repos/${repository}`]);
    created.deleted = true;
    await appendFile(summary, `Deleted run-created repository: ${repository} (id ${created.id})\n`);
  } catch (error) {
    await appendFile(summary, `Run repository not deleted: ${repository}\n`);
    throw new Error(`Delete run repository failed: ${repository}`, { cause: error });
  }
}

type Release = { tag_name?: string; assets?: { name: string; digest?: string; state?: string }[] };
export function requirePreviousArchive(release: Release, checksum: string): void {
  const archive = `cairn-${previousCommit()}.tar.gz`;
  if (release.tag_name !== PREVIOUS_RELEASE.tag || !release.assets?.some(asset => asset.name === archive && asset.state === "uploaded" && asset.digest === `sha256:${PREVIOUS_RELEASE.digest}`)
    || !release.assets.some(asset => asset.name === `${archive}.sha256` && asset.state === "uploaded") || checksum !== `${PREVIOUS_RELEASE.digest}  ${archive}\n`) throw new Error(`previous-release-archive: pinned asset or digest differs for ${PREVIOUS_RELEASE.tag}`);
}

export async function validatePreviousArchive(request: Runner): Promise<void> {
  try {
    const release = JSON.parse(await request("gh", ["api", `repos/trig-point/cairn/releases/tags/${PREVIOUS_RELEASE.tag}`])) as Release;
    const checksum = await request("gh", ["release", "download", PREVIOUS_RELEASE.tag, "--repo", "trig-point/cairn", "--pattern", `cairn-${previousCommit()}.tar.gz.sha256`, "--output", "-"]);
    requirePreviousArchive(release, `${checksum.trim()}\n`);
  } catch (error) { throw new Error(`previous-release-archive: cannot verify ${PREVIOUS_RELEASE.tag}`, { cause: error }); }
}

export async function previousAnswers(source: string, directory: string, destination: string, installed: PreviousInstall): Promise<string> {
  const { BACKUP_GITHUB_SSH_HOST } = await import("@cairn/contract/config");
  const document = JSON.parse(await readFile(source, "utf8")) as { answers: { destination: { corpusRepository?: string }; corpus?: { authoringRoot: string; databasePath: string } } };
  document.answers.destination.corpusRepository = `git@${BACKUP_GITHUB_SSH_HOST}:${installed.repository.repository}.git`;
  document.answers.corpus = { authoringRoot: join(directory, "authoring"), databasePath: join(directory, "corpus.db") };
  await writeFile(destination, JSON.stringify(document), { flag: "wx", mode: 0o600 });
  return destination;
}

export function requireLegacyTasks(tasks: string[], platform: Platform): void {
  const sync = platform === "windows" ? /(?:^|\\)cairn-corpus-sync-/u : /^cairn\.corpus-sync\./u;
  const snapshot = platform === "windows" ? /(?:^|\\)cairn\.corpus-snapshot$/u : /^cairn\.corpus-snapshot$/u;
  if (!tasks.some(task => sync.test(task)) || !tasks.some(task => snapshot.test(task))) throw new Error(`previous-release-tasks: old sync and snapshot tasks were not both registered: ${tasks.join(", ")}`);
}

export async function savePreviousReceipt(directory: string, installed: PreviousInstall, outcomes?: Record<string, string>): Promise<void> {
  await writeFile(join(directory, previousReceipt), `${JSON.stringify({ release: PREVIOUS_RELEASE, installHead: previousCommit(), uninstallHead: installed.head, ...installed, outcomes }, null, 2)}\n`, { mode: 0o600 });
}

export async function previousKeysRemoved(installed: PreviousInstall, request: Runner, output: string): Promise<string[]> {
  if (installed.keys === undefined || installed.keys.length === 0) return ["previous-release-keys: no recorded deploy keys"];
  const remaining = await githubKeys(installed.repository.repository, request, `${previousRepositoryOwner()}/setup-test-`);
  installed.remainingKeys = remaining;
  return installed.keys.filter(key => remaining.some(left => left.id === key.id) && !output.split(/\r?\n/u).some(line => line.includes(key.title) && line.includes(installed.repository.repository)
    && (line.includes(`(id ${key.id})`) || line.includes(key.publicKey) || line.includes(key.fingerprint))))
    .map(key => `Recorded deploy key neither removed nor named: ${key.title} (id ${key.id})`);
}
