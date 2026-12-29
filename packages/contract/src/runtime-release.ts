import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, type Stats } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { RELEASE_IO_CONCURRENCY } from "./config-values.ts";

type PackageManifest = Readonly<{
  name?: unknown;
  bin?: unknown;
  main?: unknown;
  module?: unknown;
  types?: unknown;
  typings?: unknown;
  exports?: unknown;
  dependencies?: unknown;
  optionalDependencies?: unknown;
  peerDependencies?: unknown;
  peerDependenciesMeta?: unknown;
}>;

type InstalledPackage = Readonly<{
  root: string;
  logicalRoot: string;
  manifest: PackageManifest;
  manifestBytes: Buffer;
  dependencyName: string;
  workspaceDependency: boolean;
}>;

type RuntimeFile = Readonly<{ logicalPath: string; bytes: Buffer }>;
type RuntimeRoots = Readonly<{ allowedRoot: string; repositoryRoot: string }>;
type RuntimeSource = RuntimeFile | (RuntimeEntry & RuntimeRoots & Readonly<{ logicalPath: string }>);
type RuntimeEntry = Readonly<{ path: string; relativePath: string }>;
type RuntimeEntryBatch = RuntimeRoots & Readonly<{ entries: readonly RuntimeEntry[] }>;
type ResolvedRuntimeEntry = RuntimeEntry & Readonly<{ realPath: string; details: Stats }>;
type RuntimeWalk<Result> = Generator<RuntimeEntryBatch, Result, readonly ResolvedRuntimeEntry[]>;
type RuntimeClosure = (root: string, reader: RuntimeReader) => RuntimeWalk<RuntimeSource[]>;
type RuntimeReading = Readonly<{ pathMs: number; readMs: number; hashMs: number; files: number; bytes: number; skippedFiles: number; skippedBytes: number }>;

const declarationExtensions = new Set([".d.ts", ".d.mts", ".d.cts"]);
const nonModuleExportSuffixes = [".map", ...declarationExtensions];

type SidecarPackage = Readonly<{
  installedPackage: InstalledPackage;
  entryLogicalPath: string;
}>;

export function readSidecarRuntimeDigest(repositoryRoot: string, observe?: (reading: RuntimeReading) => void): string {
  return readRuntimeDigest(repositoryRoot, sidecarClosure, observe);
}

export async function readSidecarRuntimeDigestParallel(repositoryRoot: string): Promise<string> {
  const reader = new RuntimeReader(true);
  try { return await digestClosureParallel(repositoryRoot, sidecarClosure, reader, readFile); }
  finally { reader.release(); }
}

type ReleaseService = "sidecar" | "connector" | "modelRelay" | "notification";
/** The digest of each service that runs release files. Asking for one in `unreadable` throws its read's error. */
export type ReleaseDigests = Readonly<Record<ReleaseService, () => string>> & Readonly<{ unreadable: readonly ReleaseService[] }>;

/** Reads each release file once for all services, which share most of them; `parallel` reads side by side. */
export async function readReleaseDigests(repositoryRoot: string, parallel: boolean, observe?: (reading: RuntimeReading) => void,
  readBytes: (path: string) => Promise<Buffer> = readFile): Promise<ReleaseDigests> {
  const reader = new RuntimeReader(parallel);
  const unreadable: ReleaseService[] = [];
  const read = async (service: ReleaseService, closure: RuntimeClosure): Promise<() => string> => {
    let failure: { error: unknown };
    try {
      const digest = parallel ? await digestClosureParallel(repositoryRoot, closure, reader, readBytes) : digestClosure(repositoryRoot, closure, reader);
      return () => digest;
    } catch (error) { failure = { error }; }
    unreadable.push(service);
    return () => { throw failure.error; };
  };
  try {
    return { sidecar: await read("sidecar", sidecarClosure), connector: await read("connector", connectorClosure),
      modelRelay: await read("modelRelay", modelRelayClosure), notification: await read("notification", notificationClosure), unreadable };
  } finally {
    reader.observe(observe);
    reader.release();
  }
}

function readRuntimeDigest(repositoryRoot: string, closure: RuntimeClosure, observe?: (reading: RuntimeReading) => void): string {
  const reader = new RuntimeReader();
  try { return digestClosure(repositoryRoot, closure, reader); }
  finally { reader.observe(observe); }
}

function digestClosure(repositoryRoot: string, closure: RuntimeClosure, reader: RuntimeReader): string {
  const files = walkRuntimeSync(closure(resolveRepositoryRoot(repositoryRoot, reader), reader), reader);
  return reader.digest(files.map(file => reader.readRuntimeSource(file)));
}

async function digestClosureParallel(repositoryRoot: string, closure: RuntimeClosure, reader: RuntimeReader, readBytes: (path: string) => Promise<Buffer>): Promise<string> {
  const walk = closure(resolveRepositoryRoot(repositoryRoot, reader), reader);
  let step = walk.next();
  while (!step.done) {
    const batch = step.value;
    const started = performance.now();
    let resolved: readonly ResolvedRuntimeEntry[];
    try {
      resolved = await mapReleaseIo(batch.entries, async (entry) => {
        const realPath = validateRuntimePath(batch, entry.relativePath, await realpath(entry.path));
        return { ...entry, realPath, details: await stat(realPath) };
      });
    } finally { reader.reading.pathMs += performance.now() - started; }
    step = walk.next(resolved);
  }
  const sources = step.value;
  const pathTime = new ConcurrentIoTime();
  const readTime = new ConcurrentIoTime();
  let bytes: readonly (Buffer | undefined)[];
  try {
    bytes = await mapReleaseIo(sources, async (file, stopped) => {
      if ("bytes" in file) return file.bytes;
      const known = reader.contents.get(file.path);
      if (known !== undefined) return known;
      // A checked path can be redirected while it waits for a read slot.
      const path = await pathTime.measure(async () => validateRuntimePath(file, file.relativePath, await realpath(file.path)));
      if (stopped()) return undefined;
      return readTime.measure(async () => reader.keep(file.path, await readBytes(path)));
    });
  } finally {
    reader.reading.pathMs += pathTime.elapsed;
    reader.reading.readMs += readTime.elapsed;
  }
  return reader.digest(sources.map((file, index) => ({ logicalPath: file.logicalPath, bytes: bytes[index]! })));
}

async function mapReleaseIo<Input, Output>(inputs: readonly Input[], work: (input: Input, stopped: () => boolean) => Promise<Output>): Promise<Output[]> {
  const results: Output[] = [];
  let next = 0;
  let failure: { error: unknown } | undefined;
  const stopped = () => failure !== undefined;
  const worker = async () => {
    while (!stopped() && next < inputs.length) {
      const index = next++;
      try { results[index] = await work(inputs[index]!, stopped); }
      catch (error) { failure ??= { error }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(RELEASE_IO_CONCURRENCY, inputs.length) }, worker));
  if (failure !== undefined) throw failure.error;
  return results;
}

const WEB_BUILD = ["apps", "web", "dist"] as const;

/**
 * Every file the sidecar serves from `<release>/apps/web/dist`, so a release that changes only the page still changes
 * the sidecar digest. A missing build, or a link inside it, fails rather than hashing less than is served.
 */
function readWebBuildFiles(realRepositoryRoot: string, reader: RuntimeReader): RuntimeSource[] {
  const root = join(realRepositoryRoot, ...WEB_BUILD);
  const files: RuntimeSource[] = [];
  const walk = (directory: string, logical: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name), logicalPath = `${logical}/${entry.name}`;
      if (entry.isSymbolicLink()) throw new Error(`sidecar web build holds a link: ${logicalPath}`);
      if (entry.isDirectory()) walk(path, logicalPath);
      else if (entry.isFile()) files.push(reader.parallel
        ? { logicalPath, path, relativePath: logicalPath, allowedRoot: realRoot, repositoryRoot: realRoot }
        : { logicalPath, bytes: reader.readFile(path) });
      else throw new Error(`sidecar web build holds a special file: ${logicalPath}`);
    }
  };
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error("sidecar web build is missing: apps/web/dist");
  const realRoot = reader.realpath(root);
  walk(root, WEB_BUILD.join("/"));
  if (files.length === 0) throw new Error("sidecar web build is empty: apps/web/dist");
  return files;
}

const sidecarClosure: RuntimeClosure = function* (root, reader) {
  const { installedPackage, entryLogicalPath } = readSidecarPackage(root, reader);
  const files = yield* collectRuntimeClosure(installedPackage, root, reader);
  if (!files.some(file => file.logicalPath === entryLogicalPath)) {
    throw new Error("sidecar runtime digest found no built sidecar entrypoint");
  }
  return [...files, ...readWebBuildFiles(root, reader)];
};
const notificationClosure = serviceClosure("notify", "@cairn/notify", "notification");
const modelRelayClosure = serviceClosure("model-relay", "@cairn/model-relay", "model relay");
const connectorClosure = serviceClosure("connector", "@cairn/connector", "connector", ["packages/mcp/dist/server.mjs"]);

export function readNotificationRuntimeDigest(repositoryRoot: string): string {
  return readRuntimeDigest(repositoryRoot, notificationClosure);
}

/** The relay's own closure, which holds no sidecar code, so a sidecar-only deploy leaves it running. */
export function readModelRelayRuntimeDigest(repositoryRoot: string): string {
  return readRuntimeDigest(repositoryRoot, modelRelayClosure);
}

/** The connector's own closure; a code-only upgrade changes it, so the install restarts the connector. */
export function readConnectorRuntimeDigest(repositoryRoot: string, observe?: (reading: RuntimeReading) => void): string {
  return readRuntimeDigest(repositoryRoot, connectorClosure, observe);
}

function serviceClosure(directory: string, packageName: string, label: string, alsoServed: readonly string[] = []): RuntimeClosure {
  return function* (root, reader) {
    const packageRoot = reader.realpath(join(root, "packages", directory));
    const manifestBytes = readPackageManifestBytes(packageRoot, root, `${label} package manifest`, reader);
    const manifest = parseManifest(manifestBytes, `${label} package manifest`);
    if (manifest.name !== packageName) throw new Error(`${label} runtime package mismatch`);
    const entry = reader.realpath(join(packageRoot, "dist", "bin.js"));
    requireWithin(packageRoot, entry, `${label} entrypoint`);
    const runtimeFiles = yield* collectRuntimeClosure({
      root: packageRoot, logicalRoot: `packages/${directory}`, manifest, manifestBytes,
      dependencyName: packageName, workspaceDependency: true,
    }, root, reader);
    if (!runtimeFiles.some((file) => file.logicalPath === `packages/${directory}/dist/bin.js`)) {
      throw new Error(`${label} runtime entrypoint missing`);
    }
    // The connector hands agents the corpus MCP bundle, so its bytes change the connector's identity too.
    const served = alsoServed.map((logicalPath) => {
      const path = reader.realpath(join(root, ...logicalPath.split("/")));
      requireWithin(root, path, `${label} ${logicalPath}`);
      return { logicalPath, bytes: reader.readFile(path) };
    });
    return [...runtimeFiles, ...served];
  };
}

function resolveRepositoryRoot(repositoryRoot: string, reader: RuntimeReader): string {
  if (repositoryRoot.length === 0) {
    throw new Error("sidecar runtime digest requires a repository root");
  }
  return reader.realpath(resolve(repositoryRoot));
}

function readSidecarPackage(repositoryRoot: string, reader: RuntimeReader): SidecarPackage {
  const sidecarRoot = reader.realpath(join(repositoryRoot, "packages", "sidecar"));
  requireWithin(repositoryRoot, sidecarRoot, "sidecar workspace package");
  const manifestBytes = readPackageManifestBytes(sidecarRoot, repositoryRoot, "sidecar package manifest", reader);
  const manifest = parseManifest(manifestBytes, "sidecar package manifest");
  if (manifest.name !== "@cairn/sidecar") {
    throw new Error("sidecar runtime digest found an unexpected package at packages/sidecar");
  }
  const entry = sidecarEntryPath(sidecarRoot, manifest, reader);
  const distributionRoot = reader.realpath(join(sidecarRoot, "dist"));
  requireWithin(repositoryRoot, distributionRoot, "sidecar build directory");
  requireWithin(distributionRoot, entry, "sidecar runtime entrypoint");
  return {
    installedPackage: {
      root: sidecarRoot,
      logicalRoot: "packages/sidecar",
      manifest,
      manifestBytes,
      dependencyName: "@cairn/sidecar",
      workspaceDependency: true,
    },
    entryLogicalPath: `packages/sidecar/dist/${relative(distributionRoot, entry).split(sep).join("/")}`,
  };
}

function* collectRuntimeClosure(sidecarPackage: InstalledPackage, repositoryRoot: string, reader: RuntimeReader): RuntimeWalk<RuntimeSource[]> {
  const runtimeFiles: RuntimeSource[] = [];
  const packageQueue: InstalledPackage[] = [sidecarPackage];
  const visitedPackages = new Set<string>();
  for (let packageIndex = 0; packageIndex < packageQueue.length; packageIndex += 1) {
    const installedPackage = packageQueue[packageIndex];
    if (installedPackage === undefined) {
      throw new Error("sidecar runtime dependency queue became inconsistent");
    }
    yield* collectInstalledPackage(installedPackage, repositoryRoot, runtimeFiles, packageQueue, visitedPackages, reader);
  }
  return runtimeFiles;
}

function* collectInstalledPackage(
  installedPackage: InstalledPackage,
  repositoryRoot: string,
  runtimeFiles: RuntimeSource[],
  packageQueue: InstalledPackage[],
  visitedPackages: Set<string>,
  reader: RuntimeReader,
): RuntimeWalk<void> {
  if (visitedPackages.has(installedPackage.root)) {
    return;
  }
  visitedPackages.add(installedPackage.root);
  runtimeFiles.push({
    logicalPath: `${installedPackage.logicalRoot}/package.json`,
    bytes: installedPackage.manifestBytes,
  });
  const runtimeRoot = installedPackage.workspaceDependency
    ? workspaceRuntimeRoot(installedPackage, repositoryRoot, reader)
    : installedPackage.root;
  const logicalRuntimeRoot = installedPackage.workspaceDependency
    ? `${installedPackage.logicalRoot}/dist`
    : installedPackage.logicalRoot;
  let files = reader.packages.get(runtimeRoot);
  if (files === undefined) {
    files = yield* collectRuntimeFiles(runtimeRoot, repositoryRoot, reader,
      !installedPackage.workspaceDependency && installedPackage.manifest.name === "onnxruntime-node");
    reader.packages.set(runtimeRoot, files);
  }
  if (files.length === 0 && !isTypeOnlyPackage(installedPackage.manifest)) {
    throw new Error(`sidecar runtime dependency has no runtime files: ${installedPackage.dependencyName}`);
  }
  for (const file of files) runtimeFiles.push({ ...file, logicalPath: `${logicalRuntimeRoot}/${file.logicalPath}` });
  enqueuePackageDependencies(installedPackage, repositoryRoot, packageQueue, reader);
}

function enqueuePackageDependencies(
  installedPackage: InstalledPackage,
  repositoryRoot: string,
  packageQueue: InstalledPackage[],
  reader: RuntimeReader,
): void {
  for (const dependency of packageDependencies(installedPackage.manifest)) {
    const dependencyPackage = readDependencyPackage(installedPackage, dependency, repositoryRoot, reader);
    if (dependencyPackage !== undefined) {
      packageQueue.push(dependencyPackage);
    }
  }
}

function readDependencyPackage(
  installedPackage: InstalledPackage,
  dependency: Readonly<{ name: string; version: string; optional: boolean }>,
  repositoryRoot: string,
  reader: RuntimeReader,
): InstalledPackage | undefined {
  const dependencyRoot = resolveInstalledPackage(installedPackage.root, dependency.name, repositoryRoot, reader);
  if (dependencyRoot === undefined) {
    if (dependency.optional) {
      return undefined;
    }
    throw new Error(`sidecar runtime dependency is missing: ${dependency.name}`);
  }
  const manifestBytes = readPackageManifestBytes(
    dependencyRoot,
    repositoryRoot,
    `${dependency.name} package manifest`,
    reader,
  );
  const manifest = parseManifest(manifestBytes, `${dependency.name} package manifest`);
  if (manifest.name !== dependency.name) {
    throw new Error(`sidecar runtime dependency name does not match: ${dependency.name}`);
  }
  const workspaceDependency = dependency.version.startsWith("workspace:");
  if (workspaceDependency) {
    requireWithin(repositoryRoot, dependencyRoot, `workspace dependency ${dependency.name}`);
  }
  return {
    root: dependencyRoot,
    logicalRoot: `${installedPackage.logicalRoot}/node_modules/${dependency.name}`,
    manifest,
    manifestBytes,
    dependencyName: dependency.name,
    workspaceDependency,
  };
}

function sidecarEntryPath(sidecarRoot: string, manifest: PackageManifest, reader: RuntimeReader): string {
  if (typeof manifest.bin !== "object" || manifest.bin === null || Array.isArray(manifest.bin)) {
    throw new Error("sidecar runtime digest requires a named sidecar binary entrypoint");
  }
  const entry = (manifest.bin as Record<string, unknown>)["cairn-sidecar"];
  if (typeof entry !== "string" || entry.length === 0 || isAbsolute(entry)) {
    throw new Error("sidecar runtime digest found an invalid sidecar binary entrypoint");
  }
  const entryPath = resolve(sidecarRoot, entry);
  const pathFromSidecarRoot = relative(sidecarRoot, entryPath);
  if (pathFromSidecarRoot === ".." || pathFromSidecarRoot.startsWith(`..${sep}`) || isAbsolute(pathFromSidecarRoot)) {
    throw new Error("sidecar runtime digest found an escaping sidecar binary entrypoint");
  }
  return reader.realpath(entryPath);
}

function parseManifest(bytes: Buffer, description: string): PackageManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new Error(`sidecar runtime digest could not parse ${description}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`sidecar runtime digest found malformed ${description}`);
  }
  return parsed;
}

function readPackageManifestBytes(packageRoot: string, repositoryRoot: string, description: string, reader: RuntimeReader): Buffer {
  const manifestPath = reader.realpath(join(packageRoot, "package.json"));
  requireWithin(packageRoot, manifestPath, description);
  requireWithin(repositoryRoot, manifestPath, description);
  return reader.readFile(manifestPath);
}

function isTypeOnlyPackage(manifest: PackageManifest): boolean {
  const declaresTypes = typeof manifest.types === "string" || typeof manifest.typings === "string";
  const declaresRuntimeEntry = typeof manifest.main === "string"
    || typeof manifest.module === "string"
    || manifest.bin !== undefined
    || hasRuntimeExport(manifest.exports);
  return declaresTypes && !declaresRuntimeEntry;
}

function hasRuntimeExport(value: unknown): boolean {
  if (typeof value === "string") {
    return !isBuildMetadata(value);
  }
  if (Array.isArray(value)) {
    return value.some(hasRuntimeExport);
  }
  if (typeof value === "object" && value !== null) {
    return Object.values(value).some(hasRuntimeExport);
  }
  return false;
}

function packageDependencies(
  manifest: PackageManifest,
): readonly Readonly<{ name: string; version: string; optional: boolean }>[] {
  const dependencies: Array<{ name: string; version: string; optional: boolean }> = [];
  appendDependencies(manifest.dependencies, false, dependencies);
  appendDependencies(manifest.optionalDependencies, true, dependencies);
  appendPeerDependencies(manifest, dependencies);
  return dependencies.sort((left, right) => compareText(left.name, right.name));
}

function appendDependencies(
  value: unknown,
  optional: boolean,
  dependencies: Array<{ name: string; version: string; optional: boolean }>,
): void {
  if (value === undefined) {
    return;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("sidecar runtime digest found malformed dependency declarations");
  }
  for (const [name, version] of Object.entries(value)) {
    if (typeof version !== "string" || version.length === 0) {
      throw new Error(`sidecar runtime digest found an invalid dependency declaration: ${name}`);
    }
    dependencies.push({ name, version, optional });
  }
}

function appendPeerDependencies(
  manifest: PackageManifest,
  dependencies: Array<{ name: string; version: string; optional: boolean }>,
): void {
  if (manifest.peerDependencies === undefined) {
    return;
  }
  if (
    typeof manifest.peerDependencies !== "object"
    || manifest.peerDependencies === null
    || Array.isArray(manifest.peerDependencies)
  ) {
    throw new Error("sidecar runtime digest found malformed peer dependency declarations");
  }
  const peerMetadata = manifest.peerDependenciesMeta;
  for (const [name, version] of Object.entries(manifest.peerDependencies)) {
    if (typeof version !== "string" || version.length === 0) {
      throw new Error(`sidecar runtime digest found an invalid peer dependency declaration: ${name}`);
    }
    const metadata = typeof peerMetadata === "object" && peerMetadata !== null && !Array.isArray(peerMetadata)
      ? (peerMetadata as Record<string, unknown>)[name]
      : undefined;
    const optional = typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)
      && (metadata as Record<string, unknown>).optional === true;
    dependencies.push({ name, version, optional });
  }
}

function resolveInstalledPackage(
  packageRoot: string,
  dependencyName: string,
  repositoryRoot: string,
  reader: RuntimeReader,
): string | undefined {
  const segments = dependencyName.split("/");
  if (!isValidPackageName(segments)) {
    throw new Error(`sidecar runtime digest found an invalid dependency name: ${dependencyName}`);
  }
  let searchDirectory = packageRoot;
  while (true) {
    const manifestPath = join(searchDirectory, "node_modules", ...segments, "package.json");
    if (existsSync(manifestPath)) {
      const resolvedPackageRoot = reader.realpath(dirname(manifestPath));
      const resolvedManifestPath = join(resolvedPackageRoot, "package.json");
      if (!existsSync(resolvedManifestPath)) {
        throw new Error(`sidecar runtime dependency has no package manifest: ${dependencyName}`);
      }
      return resolvedPackageRoot;
    }
    if (searchDirectory === repositoryRoot || dirname(searchDirectory) === searchDirectory) {
      return undefined;
    }
    searchDirectory = dirname(searchDirectory);
  }
}

function isValidPackageName(segments: readonly string[]): boolean {
  const namePart = /^[a-z0-9][a-z0-9._~-]*$/u;
  if (segments.length === 1) {
    return namePart.test(segments[0] ?? "");
  }
  if (segments.length !== 2) {
    return false;
  }
  const scopePart = /^@[a-z0-9][a-z0-9._~-]*$/u;
  return scopePart.test(segments[0] ?? "") && namePart.test(segments[1] ?? "");
}

function workspaceRuntimeRoot(installedPackage: InstalledPackage, repositoryRoot: string, reader: RuntimeReader): string {
  const distributionRoot = reader.realpath(join(installedPackage.root, "dist"));
  requireWithin(repositoryRoot, distributionRoot, `workspace build directory ${installedPackage.dependencyName}`);
  requireWithin(installedPackage.root, distributionRoot, `workspace build directory ${installedPackage.dependencyName}`);
  return distributionRoot;
}

function walkRuntimeSync<Result>(walk: RuntimeWalk<Result>, reader: RuntimeReader): Result {
  let step = walk.next();
  while (!step.done) {
    const batch = step.value;
    step = walk.next(batch.entries.map(entry => {
      const realPath = validateRuntimePath(batch, entry.relativePath, reader.realpath(entry.path));
      return { ...entry, realPath, details: statSync(realPath) };
    }));
  }
  return step.value;
}

function validateRuntimePath(roots: RuntimeRoots, relativePath: string, realPath: string): string {
  requireWithin(roots.allowedRoot, realPath, `runtime file ${relativePath}`);
  requireWithin(roots.repositoryRoot, realPath, `runtime file ${relativePath}`);
  return realPath;
}

/** One package's runtime files, their logical paths relative to its root. */
function* collectRuntimeFiles(root: string, repositoryRoot: string, reader: RuntimeReader, nativePackage: boolean): RuntimeWalk<RuntimeSource[]> {
  const runtimeFiles: RuntimeSource[] = [];
  const visitedDirectories = new Set<string>();
  const roots = { allowedRoot: root, repositoryRoot };
  function* visit(entries: readonly RuntimeEntry[]): RuntimeWalk<void> {
    if (entries.length === 0) return;
    const resolved = yield { entries, ...roots };
    for (const { path, relativePath, realPath, details } of resolved) {
      if (details.isDirectory()) {
        const directory = reader.parallel ? validateRuntimePath(roots, relativePath, reader.realpath(path)) : realPath;
        // Aliases can share a visit only when their descendants have the same selection.
        const directoryKey = `${nativePackage ? onnxDirectoryState(relativePath) : "retained"}:${directory}`;
        if (visitedDirectories.has(directoryKey)) continue;
        visitedDirectories.add(directoryKey);
        const children = readdirSync(directory, { withFileTypes: true })
          .filter(entry => entry.name !== "node_modules")
          .sort((left, right) => compareText(left.name, right.name))
          .map(({ name }) => ({ path: join(path, name), relativePath: join(relativePath, name) }));
        yield* visit(children);
      } else if (details.isFile() && relativePath !== "package.json" && !isBuildMetadata(relativePath)
        && !(nativePackage && reader.skipNativeFile(relativePath, details.size))) {
        const logicalPath = relativePath.split(sep).join("/");
        runtimeFiles.push(reader.parallel
          ? { logicalPath, path, relativePath, ...roots }
          : { logicalPath, bytes: reader.readFile(realPath) });
      }
    }
  }
  yield* visit([{ path: root, relativePath: "" }]);
  return runtimeFiles;
}

function isBuildMetadata(path: string): boolean {
  const normalizedPath = path.toLowerCase();
  return nonModuleExportSuffixes.some((suffix) => normalizedPath.endsWith(suffix));
}

function requireWithin(rootPath: string, targetPath: string, description: string): void {
  const pathFromRoot = relative(rootPath, targetPath);
  if (pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
    throw new Error(`sidecar runtime digest found ${description} outside its allowed root`);
  }
}

function digestRuntimeFiles(runtimeFiles: readonly RuntimeFile[]): string {
  const uniqueFiles = new Map<string, Buffer>();
  for (const runtimeFile of runtimeFiles) {
    const existingBytes = uniqueFiles.get(runtimeFile.logicalPath);
    if (existingBytes !== undefined && !existingBytes.equals(runtimeFile.bytes)) {
      throw new Error(`sidecar runtime digest found conflicting content at ${runtimeFile.logicalPath}`);
    }
    uniqueFiles.set(runtimeFile.logicalPath, runtimeFile.bytes);
  }
  if (uniqueFiles.size === 0) {
    throw new Error("sidecar runtime digest found an empty runtime closure");
  }
  const digest = createHash("sha256");
  digest.update("cairn-sidecar-runtime-v1\u0000");
  for (const [logicalPath, bytes] of [...uniqueFiles.entries()].sort(([left], [right]) => compareText(left, right))) {
    digest.update(String(Buffer.byteLength(logicalPath, "utf8"))).update(":").update(logicalPath).update(":");
    digest.update(String(bytes.byteLength)).update(":").update(bytes);
  }
  return digest.digest("hex");
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function onnxDirectoryState(path: string): string {
  if (path.length === 0) return "root";
  const parts = path.split(sep);
  const [directory, napi, platform, architecture] = parts;
  // ONNX loads only this process's native payload; adjacent libraries share its platform and architecture.
  if (directory !== "bin") return "retained";
  if (napi === undefined) return "bin";
  if (!/^napi-v[0-9]+$/u.test(napi)) return "retained";
  if (platform === undefined) return "napi";
  if (architecture === undefined) return platform === process.platform ? "platform-match" : "platform-other";
  return platform === process.platform && architecture === process.arch ? "retained" : "excluded";
}

class ConcurrentIoTime {
  elapsed = 0;
  private active = 0;
  private started = 0;

  async measure<Result>(work: () => Promise<Result>): Promise<Result> {
    if (this.active++ === 0) this.started = performance.now();
    try { return await work(); }
    finally { if (--this.active === 0) this.elapsed += performance.now() - this.started; }
  }
}

class RuntimeReader {
  readonly parallel: boolean;
  readonly reading = { pathMs: 0, readMs: 0, hashMs: 0, files: 0, bytes: 0, skippedFiles: 0, skippedBytes: 0 };

  /** What this reader has read, so a second service's shared files cost nothing. */
  readonly contents = new Map<string, Buffer>();
  readonly packages = new Map<string, readonly RuntimeSource[]>();

  constructor(parallel = false) { this.parallel = parallel; }

  /** The digests outlive the read; the bytes of every release file must not. */
  release(): void {
    this.contents.clear();
    this.packages.clear();
  }

  skipNativeFile(path: string, bytes: number): boolean {
    if (onnxDirectoryState(dirname(path)) !== "excluded") return false;
    this.reading.skippedFiles += 1;
    this.reading.skippedBytes += bytes;
    return true;
  }

  observe(observe: ((reading: RuntimeReading) => void) | undefined): void {
    // Timing must not change a release validation outcome.
    try { observe?.(this.reading); } catch { /* Timing is advisory. */ }
  }

  realpath(path: string): string {
    const started = performance.now();
    try { return realpathSync.native(path); }
    finally { this.reading.pathMs += performance.now() - started; }
  }

  readFile(path: string): Buffer {
    const known = this.contents.get(path);
    if (known !== undefined) return known;
    const started = performance.now();
    try { return this.keep(path, readFileSync(path)); }
    finally { this.reading.readMs += performance.now() - started; }
  }

  keep(path: string, bytes: Buffer): Buffer {
    this.contents.set(path, bytes);
    this.reading.files += 1;
    this.reading.bytes += bytes.byteLength;
    return bytes;
  }

  readRuntimeSource(file: RuntimeSource): RuntimeFile {
    if (!("bytes" in file)) throw new Error("runtime file bytes were not read");
    return file;
  }

  digest(files: readonly RuntimeFile[]): string {
    const started = performance.now();
    try { return digestRuntimeFiles(files); }
    finally { this.reading.hashMs += performance.now() - started; }
  }
}
