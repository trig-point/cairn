#!/usr/bin/env node
// Packs a built checkout into the release archive the installer downloads (CAI-3815).
// Publishes each archive at a public URL and keeps the download page current (CAI-3921).
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SETUP_CLOUDFLARE_API, SOURCE_REVISION_FILE_NAME, SOURCE_REVISION_INPUT_FILE_NAME } from "../packages/contract/src/config.ts";
import { BOOTSTRAP_URL_FILE_NAME, BUILD_CAPABILITIES_FILE } from "../packages/contract/src/config-values.ts";
import { HOST_INSTALL_BUILT_FILES } from "../packages/contract/src/install-config.ts";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { TAG_PREFIX, archiveName, bootstrapName, bootstrapKeys, bootstrapDownloads, bootstrapUrl, checksumLine, publicKeys } from "./archive-names.mts";
import { stageBootstrap } from "./archive-bootstrap.mts";
import { confirmedPageReleases, type PublicRelease } from "./deploy-release.mts";
import { isMainModule } from "./main-module.mts";
import { COMPARISONS, pageStep, type Comparison, type PageStep } from "./build-release-rules.mts";
import { provenCommits, type GitHub } from "./release-builds.mts";
import { RUNNER_FILENAME, runnerBundleHash, runnerFiles, runnerSelfTestLine } from "./host-deploy-runner.mts";

const CORPUS_ONNX = "node_modules/@cairn/corpus-core/node_modules/onnxruntime-node/bin/napi-v6";
const RUNNER_DIRECTORY = "scripts/host-deploy";
const WEB_REVISION_PATH = `apps/web/dist/${SOURCE_REVISION_FILE_NAME}`;
/** Files required by bootstrap verification and the installed commands. */
export const REQUIRED_FILES = [
  ".nvmrc", "pnpm-lock.yaml", "pnpm-workspace.yaml", SOURCE_REVISION_INPUT_FILE_NAME, BOOTSTRAP_URL_FILE_NAME, BUILD_CAPABILITIES_FILE, "node_modules/.modules.yaml", WEB_REVISION_PATH,
  ...HOST_INSTALL_BUILT_FILES, "packages/notify/dist/bin.js", "packages/critic-harness/dist/credential-owner.mjs",
  "packages/connector/dist/stand-in-model.mjs", "packages/connector/dist/stand-in-model.NOTICES.txt",
  ...runnerFiles().map(({ name }) => `${RUNNER_DIRECTORY}/${name}`),
  `${CORPUS_ONNX}/darwin/arm64/onnxruntime_binding.node`, `${CORPUS_ONNX}/win32/x64/onnxruntime_binding.node`,
  "node_modules/@anush008/tokenizers-darwin-universal/tokenizers.darwin-universal.node",
  "node_modules/@anush008/tokenizers-win32-x64-msvc/tokenizers.win32-x64-msvc.node",
] as const;
/** One archive carries every platform's native modules; pnpm installs only the host's unless told otherwise. */
const PLATFORMS = ["--os", "darwin", "--os", "win32", "--os", "linux", "--cpu", "x64", "--cpu", "arm64"];
export const KEEP_NEWEST = 20;
/** Install runs download their build long after it is published, so busy days outrun the count alone (CAI-6462). */
export const KEEP_HOURS = 24;

/** Required files missing from an archive listing under `root/`. */
export function missingFiles(entries: readonly string[], root: string): string[] {
  const present = new Set(entries.map(entry => entry.replace(/^\.\//u, "")));
  return REQUIRED_FILES.filter(file => !present.has(`${root}/${file}`));
}

export function verifyWebRevision(stage: string): void {
  const rootRevision = readFileSync(join(stage, SOURCE_REVISION_INPUT_FILE_NAME), "utf8");
  const webRevision = readFileSync(join(stage, WEB_REVISION_PATH), "utf8");
  if (webRevision !== rootRevision) throw new Error(`Web revision does not match ${SOURCE_REVISION_INPUT_FILE_NAME}: ${WEB_REVISION_PATH}`);
}

export function checksumMatches(bytes: Uint8Array, name: string, line: string): boolean {
  return line === checksumLine(bytes, name);
}

export type Build = Readonly<{ commit: string; createdAt: string }>;

/** Commits to delete: not pinned, not among the newest `keep`, and at least KEEP_HOURS old. A build with an unreadable date is kept. */
function buildsToDelete(builds: readonly Build[], pinned: ReadonlySet<string>, keep: number, now: number): string[] {
  return builds.map(({ commit, createdAt }) => ({ commit, created: Date.parse(createdAt) }))
    .filter(build => !Number.isNaN(build.created)).toSorted((left, right) => right.created - left.created)
    .slice(keep).filter(build => now - build.created >= KEEP_HOURS * 3_600_000 && !pinned.has(build.commit)).map(build => build.commit);
}

const BUCKET = "cairn-downloads";
const WRANGLER = join(dirname(fileURLToPath(import.meta.url)), "..", "site", "page-deploy", "node_modules", "wrangler", "bin", "wrangler.js");
const PUBLIC_KEY = /^build-([0-9a-f]{40})\/cairn-(bootstrap-)?\1\.tar\.gz(\.sha256)?$/u;

/** Builds this publisher owns in the bucket, dated by their archive; other keys are never retention candidates. */
export function publicBuilds(objects: readonly Readonly<{ key: string; modified: string }>[]): Build[] {
  const dates = new Map<string, { createdAt: string; priority: number }>();
  for (const { key, modified } of objects) {
    const match = PUBLIC_KEY.exec(key);
    if (match === null) continue;
    const priority = match[3] !== undefined ? 0 : match[2] === undefined ? 2 : 1;
    if (!dates.has(match[1]!) || dates.get(match[1]!)!.priority < priority) dates.set(match[1]!, { createdAt: modified, priority });
  }
  return [...dates].map(([commit, { createdAt }]) => ({ commit, createdAt }));
}

export function publicBuildKeys(commit: string): string[] {
  const runtime = publicKeys(commit);
  const bootstrap = bootstrapKeys(commit);
  return [runtime.checksum, bootstrap.checksum, runtime.archive, bootstrap.archive];
}

export type PublishStep = "upload both" | "upload checksum" | "verify" | "archive differs" | "incomplete";

/** What to do given which public files exist; an existing archive is never overwritten. */
export function publishStep(archive: boolean, checksum: boolean, archiveMatchesLocal: boolean): PublishStep {
  if (!archive) return checksum ? "incomplete" : "upload both";
  if (checksum) return "verify";
  return archiveMatchesLocal ? "upload checksum" : "archive differs";
}

/** Public builds to delete under the shared rule; no build the page shows or records, and no kept proven build, is ever one of them. */
export function publicBuildsToDelete(builds: readonly Build[], held: readonly string[], keep = KEEP_NEWEST, now = Date.now()): string[] {
  return buildsToDelete(builds, new Set(held), keep, now);
}

/** Main's commits, newest first, read page by page until `build` appears or history ends. */
export function mainCommitsDownTo(build: string, readPage: (page: number) => readonly string[]): string[] {
  const commits: string[] = [];
  for (let page = 1; ; page += 1) {
    const batch = readPage(page);
    commits.push(...batch);
    if (batch.includes(build) || batch.length < 100) return commits;
  }
}

/** The build a rendered page carries in its cairn-build marker. */
export function pageBuildMarker(html: string): string | undefined {
  return /<meta name="cairn-build" content="([0-9a-f]{40})">/u.exec(html)?.[1];
}

/** The newest commit, walking main from its tip down to `build`, whose public files exist; a queued older run deploys it instead. */
export async function newestPublicBuild(mainCommits: readonly string[], build: string, isPublic: (commit: string) => Promise<boolean>): Promise<string> {
  for (const commit of mainCommits) {
    if (commit === build || await isPublic(commit)) return commit;
  }
  return build;
}

/** Why a local archive pair cannot be published, or undefined when it can. */
export function localPairProblem(bytes: Uint8Array, name: string, line: string): string | undefined {
  if (bytes.length === 0) return `Missing archive or checksum: ${name} is empty`;
  return checksumMatches(bytes, name, line) ? undefined : `Local checksum mismatch: ${name} does not match ${name}.sha256`;
}

export function renderPage(template: string, commit: string, builtAt: string, host: string): string {
  const { archive, checksum } = publicKeys(commit);
  const bootstrap = bootstrapKeys(commit);
  const values = new Map([["commit", commit], ["short", commit.slice(0, 9)], ["builtAt", builtAt], ["archive", `https://${host}/${archive}`], ["checksum", `https://${host}/${checksum}`],
    ["bootstrap", `https://${host}/${bootstrap.archive}`], ["bootstrapChecksum", `https://${host}/${bootstrap.checksum}`]]);
  const page = template.replace(/\{\{(\w+)\}\}/gu, (whole, name: string) => values.get(name) ?? whole);
  if (/\{\{\w+\}\}/u.test(page)) throw new Error(`Page template has an unknown field: ${/\{\{\w+\}\}/u.exec(page)![0]}`);
  return page;
}

export function latestRedirects(commit: string, host: string): string {
  const keys = bootstrapKeys(commit);
  return `/latest/cairn-bootstrap.tar.gz https://${host}/${keys.archive} 302\n/latest/cairn-bootstrap.tar.gz.sha256 https://${host}/${keys.checksum} 302\n`;
}

function run(program: string, argumentList: readonly string[], cwd: string, environment: NodeJS.ProcessEnv = process.env): string {
  return execFileSync(program, argumentList, { cwd, env: environment, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
}

function symlinksUnder(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) found.push(path);
    else if (entry.isDirectory()) found.push(...symlinksUnder(path));
  }
  return found;
}

/** `git rev-list --count` as a full clone gives it. Undefined off main: the fleet page compares counts, which order only main's commits. */
export function commitCount(checkout: string, commit: string, runGit = (args: readonly string[]) => run("git", args, checkout)): number | undefined {
  const git = (...args: string[]) => runGit(args).trim();
  const shallow = () => git("rev-parse", "--is-shallow-repository") !== "false";
  try {
    // The archive job's clone is shallow and counts 1. With --filter=tree:0, git 2.56 crashes here once main has moved past the commit.
    if (shallow()) git("fetch", "--quiet", "--unshallow", "--filter=blob:none", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main");
    if (git("rev-list", "--count", `origin/main..${commit}`, "--") !== "0") {
      process.stderr.write(`${commit} is not on main, so the archive carries no commit count\n`);
      return undefined;
    }
    const count = Number(git("rev-list", "--count", commit, "--"));
    if (!shallow() && Number.isSafeInteger(count) && count > 0) return count;
  } catch (error) {
    throw new Error(`Cannot count the commits of ${commit}: full history is unavailable`, { cause: error });
  }
  throw new Error(`Cannot count the commits of ${commit}: the clone is still shallow or the count is empty`);
}

/** The build and the address of its installer bundle, which a host puts into the update command of its machines. */
export function stampRelease(stage: string, commit: string, downloads: string): void {
  writeFileSync(join(stage, SOURCE_REVISION_INPUT_FILE_NAME), `${commit}\n`);
  writeFileSync(join(stage, BOOTSTRAP_URL_FILE_NAME), `${bootstrapUrl(downloads, commit)}\n`);
}

export function stampBuildCapabilities(stage: string, commit: string, count: number | undefined): void {
  const manifest = run(process.execPath, ["--input-type=module", "-e", `
    import { supportsRevocationStateVersion } from "@cairn/contract/fleet-revocation";
    import { PROTOCOL_VERSION_MIN, PROTOCOL_VERSION_MAX } from "@cairn/contract/protocol";
    import { CONNECTOR_PROTOCOL_VERSION_MIN, CONNECTOR_PROTOCOL_VERSION } from "@cairn/contract/fleet";
    import { readFileSync } from "node:fs";
    import { MANAGED_HERDR_RELEASE } from "./packages/host-service/dist/windows-path.js";
    import { REVIEW_HISTORY_REVISION } from "./packages/review-store/dist/schema.js";
    import { SCHEMA_VERSION } from "./packages/sidecar/dist/tracked-work-store.js";
    import { sidecarReadsRevocationStateVersion } from "./packages/sidecar/dist/connector-uplink/revocation-store.js";
    process.stdout.write(JSON.stringify({
      build: process.argv[1],
      relay: supportsRevocationStateVersion(2) ? ["registry-v2"] : [],
      sidecar: sidecarReadsRevocationStateVersion(2) ? ["registry-v2"] : [],
      browserProtocol: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      connectorProtocol: { min: CONNECTOR_PROTOCOL_VERSION_MIN, max: CONNECTOR_PROTOCOL_VERSION },
      trackedWorkStoreVersion: SCHEMA_VERSION,
      node: readFileSync(".nvmrc", "utf8").trim(),
      herdr: MANAGED_HERDR_RELEASE,
      reviewHistorySchema: Number(REVIEW_HISTORY_REVISION),
      commitCount: process.argv[2] === undefined ? undefined : Number(process.argv[2]),
    }));
  `, commit, ...(count === undefined ? [] : [String(count)])], stage);
  if (manifest.length === 0) throw new Error("Archive build capabilities could not be verified");
  writeFileSync(join(stage, BUILD_CAPABILITIES_FILE), manifest);
}

function stageRunner(stage: string): void {
  mkdirSync(join(stage, RUNNER_DIRECTORY), { recursive: true });
  for (const { name, source } of runnerFiles()) cpSync(source, join(stage, RUNNER_DIRECTORY, name));
}

export function verifyRunnerSelfTest(output: string, expected: string): void {
  if (output !== `${runnerSelfTestLine(expected)}\n`) throw new Error("Archive runner self-test did not confirm its hash");
}

function verifyRunnerArchive(archive: string, root: string, out: string): void {
  const runnerCheck = mkdtempSync(join(tmpdir(), "cairn-archive-runner-"));
  try {
    run("tar", ["-xzf", archive, "-C", runnerCheck, ...runnerFiles().map(({ name }) => `${root}/${RUNNER_DIRECTORY}/${name}`)], out);
    const runnerPath = join(runnerCheck, root, RUNNER_DIRECTORY, RUNNER_FILENAME);
    const expected = runnerBundleHash();
    const output = run(process.execPath, [runnerPath, "self-test", expected], runnerCheck, { PATH: dirname(process.execPath) });
    verifyRunnerSelfTest(output, expected);
    process.stdout.write(output);
  } finally {
    rmSync(runnerCheck, { recursive: true, force: true });
  }
}

/** Stages `checkout` (already installed and built) as `out/cairn-<commit>/`, then writes the archive and its checksum. */
export function buildArchive(checkout: string, commit: string, out: string, downloads: string): { archive: string; checksum: string } {
  const name = archiveName(commit);
  const root = name.replace(/\.tar\.gz$/u, "");
  const stage = join(out, root);
  const count = commitCount(checkout, commit);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  // A hoisted, injected deploy installs from the lockfile and copies workspace packages as real folders,
  // so the tree unpacks on Windows without symlink rights. (`--legacy` re-resolves versions instead.)
  const deployed = join(out, `${root}.deploy`);
  rmSync(deployed, { recursive: true, force: true });
  // Deploy records its production, hoisted settings in the checkout's state file; left there, the next pnpm command reinstalls.
  const statePath = join(checkout, "node_modules", ".pnpm-workspace-state-v1.json");
  const state = existsSync(statePath) ? readFileSync(statePath) : undefined;
  try {
    run("pnpm", ["--filter", "@cairn/cli", "deploy", "--prod", "--ignore-scripts", "--config.inject-workspace-packages=true", "--config.node-linker=hoisted", ...PLATFORMS, deployed], checkout);
  } finally {
    if (state === undefined) rmSync(statePath, { force: true });
    else writeFileSync(statePath, state);
  }
  mkdirSync(stage);
  renameSync(join(deployed, "node_modules"), join(stage, "node_modules"));
  rmSync(deployed, { recursive: true, force: true });
  // pnpm writes .bin entries as symlinks, and nothing in the archive runs through them.
  rmSync(join(stage, "node_modules", ".bin"), { recursive: true, force: true });
  for (const file of [".nvmrc", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) cpSync(join(checkout, file), join(stage, file));
  stageRunner(stage);
  for (const group of ["packages", "apps"]) {
    for (const entry of readdirSync(join(checkout, group))) {
      const source = join(checkout, group, entry);
      if (entry === "journeys" || !existsSync(join(source, "package.json"))) continue;
      const target = join(stage, group, entry);
      mkdirSync(target, { recursive: true });
      cpSync(join(source, "package.json"), join(target, "package.json"));
      if (!existsSync(join(source, "dist"))) continue;
      cpSync(join(source, "dist"), join(target, "dist"), { recursive: true });
      // MCP's dist/server.mjs links to its stamped bundle, and its staleness check compares their inodes,
      // so the archive holds a hard link to the staged bundle, as the Windows build does.
      for (const link of symlinksUnder(join(target, "dist"))) {
        rmSync(link);
        linkSync(join(target, relative(source, realpathSync(join(source, relative(target, link))))), link);
      }
    }
  }
  stampRelease(stage, commit, downloads);
  const links = symlinksUnder(stage);
  if (links.length > 0) throw new Error(`Archive tree holds symlinks: ${links.slice(0, 5).join(", ")}`);
  // Verify the tree runs with only node on PATH (no pnpm, no checkout tools).
  const version = run(process.execPath, [join(stage, "packages", "cli", "dist", "bin.js"), "--version"], stage, { PATH: dirname(process.execPath) }).trim();
  if (version !== `cairn ${commit}`) throw new Error(`Archive CLI reported "${version}", expected "cairn ${commit}"`);
  stampBuildCapabilities(stage, commit, count);
  run(process.execPath, ["--input-type=module", "-e", 'import { inspectAgentEnvironment } from "@cairn/agent-environment"; const { node } = inspectAgentEnvironment({ environment: process.env, repositoryRoot: process.cwd(), runningNodeVersion: process.versions.node }); if (node.status !== "matches") throw new Error(JSON.stringify(node));'], stage, { PATH: dirname(process.execPath) });
  const archive = join(out, name);
  run("tar", ["-czf", archive, "-C", out, root], out);
  const missing = missingFiles(run("tar", ["-tzf", archive], out).split("\n").filter(Boolean), root);
  if (missing.length > 0) throw new Error(`Archive lacks: ${missing.join(", ")}`);
  verifyRunnerArchive(archive, root, out);
  verifyWebRevision(stage);
  const checksum = `${archive}.sha256`;
  const bytes = readFileSync(archive);
  writeFileSync(checksum, checksumLine(bytes, name));
  if (!checksumMatches(bytes, name, readFileSync(checksum, "utf8"))) throw new Error(`Checksum file does not match ${name}`);
  rmSync(stage, { recursive: true, force: true });
  return { archive, checksum };
}

function gh(argumentList: readonly string[]): string { return run("gh", argumentList, process.cwd()); }

export function buildBootstrap(checkout: string, commit: string, out: string, downloads: string): { archive: string; checksum: string } {
  out = resolve(out);
  const { stage, files } = stageBootstrap(checkout, commit, out, downloads);
  try {
    const name = bootstrapName(commit);
    const archive = join(out, name);
    const root = name.replace(/\.tar\.gz$/u, "");
    run("tar", ["-czf", archive, "-C", out, root], out);
    const entries = run("tar", ["-tzf", archive], out).split("\n").filter(entry => entry !== "" && !entry.endsWith("/")).map(entry => entry.replace(/^\.\//u, ""));
    const expected = files.map(file => `${root}/${file}`).sort();
    if (JSON.stringify(entries.sort()) !== JSON.stringify(expected)) throw new Error("Bootstrap archive does not match its import manifest");
    const checksum = `${archive}.sha256`;
    writeFileSync(checksum, checksumLine(readFileSync(archive), name));
    process.stdout.write(`Bootstrap files:\n${files.join("\n")}\n`);
    return { archive, checksum };
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
}

const httpStatus = (error: unknown) => (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;

async function bucketClient() {
  const s3 = await import("@aws-sdk/client-s3");
  const client = new s3.S3Client({
    region: "auto", endpoint: requiredEnvironment("CAIRN_R2_ENDPOINT"),
    credentials: { accessKeyId: requiredEnvironment("CAIRN_R2_ACCESS_KEY_ID"), secretAccessKey: requiredEnvironment("CAIRN_R2_SECRET_ACCESS_KEY") },
    // R2 rejects the SDK's default upload checksum headers.
    requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
  });
  const exists = async (key: string): Promise<boolean> => {
    try {
      await client.send(new s3.HeadObjectCommand({ Bucket: BUCKET, Key: key }));
      return true;
    } catch (error) {
      if (httpStatus(error) === 404) return false;
      throw new Error(`Cannot read ${key} in the bucket: ${(error as Error).message}`, { cause: error });
    }
  };
  return { s3, client, exists };
}

type ReadResponse = (url: string, options: RequestInit) => Promise<Response>;

/** Fetches a public file with no credentials; the nonce makes each readback a distinct request. */
async function fetchPublic(host: string, key: string, nonce: string, read: ReadResponse = fetch): Promise<Buffer> {
  const url = `https://${host}/${key}?verify=${nonce}`;
  const response = await read(url, { redirect: "error" }).catch((error: unknown) => {
    throw new Error(`Public readback failed: ${url}: ${(error as Error).message}`, { cause: error });
  });
  if (!response.ok) throw new Error(`Public readback failed: ${url} returned HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function publishPair(name: string, keys: { archive: string; checksum: string }, directory: string, host: string, nonce: string): Promise<"published" | "verified existing"> {
  const [archivePath, checksumPath] = [join(directory, name), join(directory, `${name}.sha256`)];
  if (!existsSync(archivePath) || !existsSync(checksumPath)) throw new Error(`Missing archive or checksum: ${name} and ${name}.sha256 must both be in ${directory}`);
  const [bytes, line] = [readFileSync(archivePath), readFileSync(checksumPath, "utf8")];
  const problem = localPairProblem(bytes, name, line);
  if (problem !== undefined) throw new Error(problem);
  const { s3, client, exists } = await bucketClient();
  const put = async (key: string, body: Buffer | string, contentType: string): Promise<boolean> => {
    try {
      await client.send(new s3.PutObjectCommand({ Bucket: BUCKET, Key: key, Body: body, ContentType: contentType, ContentDisposition: `attachment; filename="${key.split("/").at(-1)!}"`, CacheControl: "public, max-age=31536000, immutable", IfNoneMatch: "*" }));
      return true;
    } catch (error) {
      if (httpStatus(error) === 412) return false;
      throw new Error(`Upload failed: ${key}: HTTP ${httpStatus(error) ?? "none"}: ${(error as Error).message}`, { cause: error });
    }
  };
  let [uploaded, complete] = [false, false];
  for (let attempt = 0; !complete; attempt += 1) {
    const [archive, checksum] = await Promise.all([exists(keys.archive), exists(keys.checksum)]);
    const matches = archive && !checksum && checksumMatches(await fetchPublic(host, keys.archive, nonce), name, line);
    const step = publishStep(archive, checksum, matches);
    if (step === "archive differs") throw new Error(`Published archive differs: ${keys.archive} does not match the release checksum; the public copy is kept`);
    if (step === "incomplete") throw new Error(`Incomplete publication: ${keys.checksum} exists without ${keys.archive}`);
    if (step === "verify") break;
    const archiveWritten = step === "upload checksum" || await put(keys.archive, bytes, "application/gzip");
    uploaded ||= archiveWritten && step === "upload both";
    complete = archiveWritten && await put(keys.checksum, line, "text/plain; charset=utf-8");
    uploaded ||= complete;
    // A 412 means another run wrote first; read the state once more, then give up.
    if (!complete && attempt > 0) throw new Error(`Upload failed: ${keys.archive} kept changing under another writer`);
  }
  const [publicArchive, publicChecksum] = await Promise.all([fetchPublic(host, keys.archive, nonce), fetchPublic(host, keys.checksum, nonce)]);
  if (publicChecksum.toString("utf8") !== line) throw new Error(`Public readback failed: ${keys.checksum} differs from the release's checksum file`);
  if (!checksumMatches(publicArchive, name, line)) throw new Error(`Public readback failed: expected ${line.trim()}, got ${checksumLine(publicArchive, name).trim()}`);
  return uploaded ? "published" : "verified existing";
}

/** Both pairs must be present locally before any upload; the page advances only after all four read back. */
export async function publishPublic(commit: string, directory: string, host: string, nonce: string): Promise<"published" | "verified existing"> {
  const pairs = [{ name: archiveName(commit), keys: publicKeys(commit) }, { name: bootstrapName(commit), keys: bootstrapKeys(commit) }];
  for (const { name } of pairs) {
    const problem = localPairProblem(readFileSync(join(directory, name)), name, readFileSync(join(directory, `${name}.sha256`), "utf8"));
    if (problem !== undefined) throw new Error(problem);
  }
  const results: string[] = [];
  for (const { name, keys } of pairs) results.push(await publishPair(name, keys, directory, host, nonce));
  return results.includes("published") ? "published" : "verified existing";
}

/** Deletes this publisher's public builds outside the retention rule, checksum first so a half-pruned build reads as unpublished. */
export async function prunePublic(held: readonly string[], keep = KEEP_NEWEST, now = Date.now()): Promise<string[]> {
  const { s3, client } = await bucketClient();
  const objects: { key: string; modified: string }[] = [];
  let token: string | undefined;
  do {
    const page = await client.send(new s3.ListObjectsV2Command({ Bucket: BUCKET, Prefix: TAG_PREFIX, ContinuationToken: token }));
    for (const object of page.Contents ?? []) {
      if (object.Key === undefined || object.LastModified === undefined) throw new Error(`Bucket listing returned an object without a key or date: ${object.Key ?? "(no key)"}`);
      objects.push({ key: object.Key, modified: object.LastModified.toISOString() });
    }
    if (page.IsTruncated === true && page.NextContinuationToken === undefined) throw new Error("Bucket listing was truncated without a continuation token");
    token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
  } while (token !== undefined);
  const builds = publicBuilds(objects);
  const doomed = publicBuildsToDelete(builds, held, keep, now);
  for (const commit of doomed) {
    for (const key of publicBuildKeys(commit)) {
      await client.send(new s3.DeleteObjectCommand({ Bucket: BUCKET, Key: key })).catch((error: unknown) => {
        throw new Error(`Prune failed: cannot delete ${key}: ${(error as Error).message}`, { cause: error });
      });
    }
    process.stdout.write(`deleted public build ${commit}\n`);
  }
  process.stdout.write(`kept ${builds.length - doomed.length} public builds, deleted ${doomed.length}\n`);
  return doomed;
}

async function pagesApi(read: ReadResponse, account: string, path: string, init: RequestInit = {}): Promise<{ status: number; result: unknown }> {
  const call = `Pages API ${init.method ?? "GET"} ${path || "/"}`;
  try {
    const response = await read(`${SETUP_CLOUDFLARE_API}/accounts/${account}/pages/projects${path}`, {
      ...init, headers: { authorization: `Bearer ${requiredEnvironment("CAIRN_PAGES_DEPLOY_TOKEN")}`, "content-type": "application/json" },
    });
    const text = await response.text();
    const notFound = response.status === 404 && init.method === undefined;
    if (!response.ok && !notFound) throw new Error(`HTTP ${response.status} ${text.slice(0, 500)}`);
    return { status: response.status, result: (JSON.parse(text) as { result: unknown }).result };
  } catch (error) {
    throw new Error(`${call} failed: ${(error as Error).message}`, { cause: error });
  }
}

const PAGE_READBACK_ATTEMPTS = 10;
const PAGE_READBACK_INTERVAL_MS = 3_000;
const waitForPagePropagation = () => new Promise<void>(resolve => setTimeout(resolve, PAGE_READBACK_INTERVAL_MS));

/** Reads the build the live page carries, retrying while a fresh deploy propagates; `expected` waits for that build. */
async function readPageBuild(read: ReadResponse, wait: typeof waitForPagePropagation, pageHost: string, nonce: string, expected?: string): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    let seen: string;
    try {
      const response = await read(`https://${pageHost}/?verify=${nonce}-${attempt}`, { redirect: "error" });
      const shown = response.ok ? pageBuildMarker(await response.text()) : undefined;
      if (shown !== undefined && (expected === undefined || shown === expected)) return shown;
      seen = response.ok ? `the page shows ${shown ?? "no build marker"}` : `HTTP ${response.status}`;
    } catch (error) {
      seen = (error as Error).message;
    }
    if (attempt === PAGE_READBACK_ATTEMPTS) throw new Error(`Page readback failed: https://${pageHost}/ does not show ${expected === undefined ? "a build" : `build ${expected}`} after ${attempt} tries; last: ${seen}`);
    await wait();
  }
}

/** All four public files must exist before a newer build can be considered for the page. */
async function isPublic(read: ReadResponse, host: string, commit: string, nonce: string): Promise<boolean> {
  for (const key of publicBuildKeys(commit)) {
    const url = `https://${host}/${key}?verify=${nonce}`;
    const response = await read(url, { method: "HEAD", redirect: "error" }).catch((error: unknown) => {
      throw new Error(`Cannot check ${url}: ${(error as Error).message}`, { cause: error });
    });
    if (response.status !== 200 && response.status !== 404) throw new Error(`Cannot check ${url}: HTTP ${response.status}`);
    if (response.status === 404) return false;
  }
  return true;
}

export async function verifyPublicBuild(host: string, commit: string, nonce: string, read = fetchPublic): Promise<void> {
  for (const keys of [publicKeys(commit), bootstrapKeys(commit)]) {
    const [bytes, checksum] = await Promise.all([read(host, keys.archive, nonce), read(host, keys.checksum, nonce)]);
    const name = keys.archive.split("/").at(-1)!;
    const problem = localPairProblem(bytes, name, checksum.toString("utf8"));
    if (problem !== undefined) throw new Error(`Public readback failed: ${problem}`);
  }
}

function compareStatus(repository: string, base: string, commit: string, command: typeof gh): Comparison {
  const status = command(["api", `repos/${repository}/compare/${base}...${commit}`, "--jq", ".status"]).trim();
  if (!(COMPARISONS as readonly string[]).includes(status)) throw new Error(`GitHub compare ${base}...${commit} returned an unknown status: ${status}`);
  return status as Comparison;
}

export async function verifyLatestRedirects(
  host: string, pageHost: string, commit: string, nonce: string,
  read: ReadResponse = fetch,
  wait = waitForPagePropagation,
): Promise<void> {
  const keys = bootstrapKeys(commit);
  const redirects = [["/latest/cairn-bootstrap.tar.gz", keys.archive], ["/latest/cairn-bootstrap.tar.gz.sha256", keys.checksum]] as const;
  // Pages can serve the new page before both redirects have propagated.
  for (let attempt = 1; ; attempt += 1) {
    const observations = await Promise.all(redirects.map(async ([path, key]) => {
      const expected = `https://${host}/${key}`;
      let observed: string;
      try {
        const response = await read(`https://${pageHost}${path}?verify=${nonce}-${attempt}`, {
          redirect: "manual", signal: AbortSignal.timeout(PAGE_READBACK_INTERVAL_MS),
        });
        const location = response.headers.get("location");
        observed = `HTTP ${response.status}, Location ${location ?? "missing"}`;
        const target = location === null ? null : URL.parse(location);
        if (response.status === 302 && target !== null) {
          target.search = "";
          if (target.href === expected) return undefined;
          observed = target.href;
        }
      } catch (error) {
        observed = (error as Error).message;
      }
      return `${path} expected ${expected}, observed ${observed}`;
    }));
    const problems = observations.filter(problem => problem !== undefined);
    if (problems.length === 0) return;
    if (attempt === PAGE_READBACK_ATTEMPTS) throw new Error(`Latest bootstrap redirect failed readback after ${attempt} tries: ${problems.join("; ")}`);
    await wait();
  }
}

async function checkReleasePage(read: ReadResponse, wait: typeof waitForPagePropagation, pageHost: string, nonce: string, tags: readonly string[], required: boolean): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    let seen: string;
    try {
      const response = await read(`https://${pageHost}/releases/?verify=${nonce}-${attempt}`, { redirect: "error", signal: AbortSignal.timeout(PAGE_READBACK_INTERVAL_MS) });
      if (!required && response.status === 404) return false;
      if (response.ok) {
        const html = await response.text();
        const missing = tags.filter(tag => !html.includes(`<article id="${tag}">`));
        if (missing.length === 0 || !required) return missing.length === 0;
        seen = `missing articles for ${missing.join(", ")}`;
      } else seen = `HTTP ${response.status}`;
    } catch (error) {
      seen = (error as Error).message;
    }
    if (attempt === PAGE_READBACK_ATTEMPTS) throw new Error(`Release page readback for ${tags.join(", ")} failed after ${attempt} tries; last: ${seen}`);
    await wait();
  }
}

function requestedReleaseNotes(command: typeof gh, repository: string, tag: string): { notes: PublicRelease[]; tags: string[]; requested: string } {
  const notes = confirmedPageReleases(command, repository, tag);
  return { notes, tags: [...new Set([tag, notes[0]!.tag_name])], requested: tag };
}

async function releasePageStep(step: PageStep, releaseTag: string, checkCurrent: () => Promise<boolean>): Promise<PageStep> {
  if (step !== "deploy" && step !== "already current") throw new Error(`Cannot publish ${releaseTag}: build is ${step}`);
  return step === "already current" && !await checkCurrent() ? "deploy" : step;
}

async function recordedPageBuild(read: ReadResponse, account: string, projectName: string): Promise<string | undefined> {
  let project = await pagesApi(read, account, `/${projectName}`);
  if (project.status === 404) project = await pagesApi(read, account, "", { method: "POST", body: JSON.stringify({ name: projectName, production_branch: "main" }) });
  const deployment = (project.result as { canonical_deployment?: { deployment_trigger?: { metadata?: { commit_hash?: unknown } } } | null }).canonical_deployment;
  if (deployment == null) return undefined;
  const recorded = deployment.deployment_trigger?.metadata?.commit_hash;
  if (typeof recorded !== "string" || recorded === "") throw new Error(`Pages project ${projectName} has a deployment with no commit hash; cannot tell which build it shows`);
  return recorded;
}

/** Redeploys the download page for a main build newer than the one it shows, reads it back anonymously, and returns every build the page shows or records. */
export async function deployPage(
  build: string, repository: string, host: string, pageHost: string, nonce: string,
  { command = gh, read = fetch, wait = waitForPagePropagation, releaseTag, upload }: {
    command?: typeof gh; read?: ReadResponse; wait?: typeof waitForPagePropagation;
    releaseTag?: string; upload?: (directory: string, commit: string) => void;
  } = {},
): Promise<{ step: PageStep; shown: string[] }> {
  const account = requiredEnvironment("CAIRN_CLOUDFLARE_ACCOUNT_ID");
  const projectName = pageHost.split(".")[0]!;
  const release = releaseTag === undefined ? undefined : requestedReleaseNotes(command, repository, releaseTag);
  const current = await recordedPageBuild(read, account, projectName);
  const floor = releaseTag === undefined ? build : current ?? build;
  const mainCommits = mainCommitsDownTo(floor, page => command(["api", `repos/${repository}/commits?sha=main&per_page=100&page=${page}`, "--jq", ".[].sha"]).split("\n").filter(Boolean));
  const commit = await newestPublicBuild(mainCommits, floor, candidate => isPublic(read, host, candidate, nonce));
  let step = pageStep(compareStatus(repository, "main", commit, command), current === undefined ? undefined : compareStatus(repository, current, commit, command));
  if (release !== undefined) step = await releasePageStep(step, release.requested, () => checkReleasePage(read, wait, pageHost, `${nonce}-before`, release.tags, false));
  if (step !== "deploy") {
    // The live page may still show an older build than Pages records after a failed readback, so keep both.
    const shown = current === undefined ? [] : [current, await readPageBuild(read, wait, pageHost, nonce)];
    if (step === "already current") await verifyLatestRedirects(host, pageHost, commit, nonce, read, wait);
    return { step, shown };
  }
  await verifyPublicBuild(host, commit, nonce, (publicHost, key, token) => fetchPublic(publicHost, key, token, read));
  const site = mkdtempSync(join(tmpdir(), "cairn-page-"));
  try {
    const notes = release?.notes ?? confirmedPageReleases(command, repository);
    (await import("../site/page-deploy/render-guide.mts")).stageDownloadPage(site, commit, repository, host, command, renderPage, latestRedirects, notes);
    // Wrangler comes from site/page-deploy's own lockfile, installed with scripts off; it gets only what the deploy needs.
    if (upload !== undefined) upload(site, commit);
    else run(process.execPath, [WRANGLER, "pages", "deploy", site, "--project-name", projectName, "--branch", "main", "--commit-hash", commit, "--commit-message", `Build ${commit}`, "--commit-dirty=true"], site,
      { PATH: process.env.PATH, HOME: process.env.HOME, CI: "true", CLOUDFLARE_API_TOKEN: requiredEnvironment("CAIRN_PAGES_DEPLOY_TOKEN"), CLOUDFLARE_ACCOUNT_ID: account });
  } catch (error) {
    throw new Error(`Page deploy failed: ${(error as Error).message}`, { cause: error });
  } finally {
    rmSync(site, { recursive: true, force: true });
  }
  const shown = await readPageBuild(read, wait, pageHost, nonce, commit);
  await verifyLatestRedirects(host, pageHost, commit, nonce, read, wait);
  if (release !== undefined) await checkReleasePage(read, wait, pageHost, `${nonce}-after`, release.tags, true);
  return { step, shown: [shown] };
}

const USAGE = "Usage: build-archive.mts pack | pack-bootstrap --commit <sha> --out <dir> | publish-public --commit <sha> --dir <dir> | deploy-page --commit <sha> --repo <owner/name>";

const readbackNonce = () => `${process.env.GITHUB_RUN_ID ?? Date.now()}-${process.env.GITHUB_RUN_ATTEMPT ?? 1}`;

export async function deployPageCommand(options: ReadonlyMap<string, string>,
  { deploy = deployPage, prune = prunePublic, request }: { deploy?: typeof deployPage; prune?: (held: string[]) => Promise<unknown>; request?: GitHub["request"] } = {}): Promise<void> {
  const [host, pageHost] = [requiredEnvironment("CAIRN_DOWNLOADS_HOST"), requiredEnvironment("CAIRN_DOWNLOADS_PAGE_HOST")];
  // Pruning runs only once the page's builds are read, so a failed deploy or read deletes nothing.
  const releaseTag = options.get("release-tag");
  const { step, shown } = await deploy(options.get("commit")!, options.get("repo")!, host, pageHost, readbackNonce(), releaseTag === undefined ? {} : { releaseTag });
  process.stdout.write(step === "deploy" ? `page deployed: https://${pageHost}/\n` : `page not deployed: build is ${step}\n`);
  if (releaseTag !== undefined) return;
  const proven = await provenCommits({ repository: options.get("repo")!, token: requiredEnvironment("GH_TOKEN"), api: process.env.GITHUB_API_URL, ...request && { request } });
  await prune([...shown, ...proven]);
}

async function main(argumentList: readonly string[]): Promise<void> {
  const [command, ...rest] = argumentList;
  const options = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const [option, value] = [rest[index]!, rest[index + 1]];
    if (!option.startsWith("--") || value === undefined) throw new Error(USAGE);
    options.set(option.slice(2), value);
  }
  if ((command === "pack" || command === "pack-bootstrap") && options.has("commit") && options.has("out")) {
    const { url, source } = bootstrapDownloads(process.env);
    process.stdout.write(`Downloads source: ${source}\n`);
    const checkout = process.cwd(), commit = options.get("commit")!, out = options.get("out")!;
    const built = command === "pack" ? buildArchive(checkout, commit, out, url) : undefined;
    const bootstrap = buildBootstrap(checkout, commit, out, url);
    const { archive, checksum } = built ?? bootstrap;
    process.stdout.write(`${archive}\n${checksum}\n`);
  } else if (command === "publish-public" && options.has("commit") && options.has("dir")) {
    const [commit, host] = [options.get("commit")!, requiredEnvironment("CAIRN_DOWNLOADS_HOST")];
    const result = await publishPublic(commit, options.get("dir")!, host, readbackNonce());
    process.stdout.write(`${result} https://${host}/${publicKeys(commit).archive}\n`);
  } else if (command === "deploy-page" && options.has("commit") && options.has("repo")) {
    await deployPageCommand(options);
  } else throw new Error(USAGE);
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { await main(process.argv.slice(2)); }
  catch (error) { process.exitCode = 1; throw error; }
  finally { await emitHelperRun("build-archive.mts", started, Number(process.exitCode ?? 0), process.env); }
}
