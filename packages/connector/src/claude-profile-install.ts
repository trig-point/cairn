import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, opendirSync,
  openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, type Stats,
} from "node:fs";
import { open } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import { CLAUDE_PROFILE_BLOCKING_HANDLER, sameAgentProfileIdentity, type AgentProfileIdentity } from "@cairn/contract/fleet";
import { nodeLockPath } from "./actions/node-lock.ts";
import { profileDigest } from "./agent-profile.ts";
import { readVerifiedAgentProfile, withVerifiedAgentProfile, type VerifiedAgentProfile as Profile, type VerifiedAgentProfileRead } from "./agent-profile-store.ts";
import { probeClaudeProfileDiscovery, type ClaudeProfileDiscovery } from "./claude-profile-probe.ts";
import { SYSTEM_DURABLE_WRITE_OPERATIONS } from "./durable-write.ts";
import {
  claudeProfileBootId, claudeProfileDirectoryIdentity, claudeProfileTree, isMissing, reclaimRetiredClaudeProfiles,
  reconcileClaudeProfile, selectClaudeProfile, selectedClaudeProfile, writeClaudeProfileFile,
} from "./claude-profile-selection.ts";

type Binary = Readonly<{ path: string; sha256: string }>;
type Store = Readonly<{ stateRoot: string; nodeId: string }>;
type Target = Store & Readonly<{ executable: string; signal: AbortSignal }>;
type Pin = ClaudeProfileDiscovery & Readonly<{
  identity: AgentProfileIdentity;
  executable: string;
  executableDigest: string;
  version: string;
  dispatcherPath: string | undefined;
  policies: readonly Readonly<{ path: string; digest: string; handler: string }>[];
}>;
type Layout = ClaudeProfileDiscovery & Readonly<{
  directory: string;
  files: ReadonlyMap<string, string>;
}>;
type Operations = Readonly<{
  qualify: typeof probeClaudeProfileDiscovery;
  syncDirectory: (path: string) => void;
  bootId?: typeof claudeProfileBootId;
}>;
const operations: Operations = {
  qualify: probeClaudeProfileDiscovery,
  syncDirectory: SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory,
};
const QUALIFIED_VERSION = "2.1.330";

function requireProfile(result: VerifiedAgentProfileRead, expected?: AgentProfileIdentity): Profile {
  if (result.status !== "verified") throw new Error(`Member profile is ${result.status}.`);
  if (expected !== undefined && !sameAgentProfileIdentity(result.profile.identity, expected)) {
    throw new Error("Member profile revision changed.");
  }
  return result.profile;
}

function readProfile(target: Store, expected?: AgentProfileIdentity): Profile {
  return requireProfile(readVerifiedAgentProfile(target.stateRoot, target.nodeId), expected);
}

type ClaudeHook = Readonly<{ path: string; content: string; sha256: string; handler: string }>;

/**
 * One approved revision serves every harness. Codex reads it as Markdown with no hook; Claude needs its
 * blocking hook, so this adapter supplies it when the revision carries none.
 */
function claudeProfileHooks(profile: Profile): readonly ClaudeHook[] {
  const carried = profile.files.flatMap(file => file.handler === undefined ? [] : [{ ...file, handler: file.handler }]);
  if (carried.length > 0) return carried;
  const content = JSON.stringify({ handler: CLAUDE_PROFILE_BLOCKING_HANDLER }) + "\n";
  return [{ path: `hooks/${CLAUDE_PROFILE_BLOCKING_HANDLER}.json`, content, sha256: profileDigest(content), handler: CLAUDE_PROFILE_BLOCKING_HANDLER }];
}

function layoutFor(target: Store, profile: Profile): Layout {
  const rules = profile.files.find(file => file.path === "AGENTS.md")?.content;
  const skills = profile.files.flatMap(file => file.path.endsWith("/SKILL.md") ? [file.path.split("/")[1]!] : []);
  if (rules === undefined || rules.trim() === "" || skills.length === 0 || profile.files.some(file =>
    file.path.startsWith("skills/") && !skills.includes(file.path.split("/")[1]!))) {
    throw new Error("Profile needs rules and complete Claude skills.");
  }
  const memberDirectory = profileDigest(basename(nodeLockPath(target.stateRoot, target.nodeId)));
  const root = join(realpathSync(target.stateRoot), "claude-agent-profiles", memberDirectory);
  const { hostId, epoch, revision } = profile.identity;
  const key = profileDigest(JSON.stringify([2, hostId, epoch, revision]));
  const namespace = `cairn-profile-${key.slice(0, 32)}`;
  const directory = join(root, key);
  const files = new Map([
    ["plugin/CLAUDE.md", rules],
    ["plugin/.claude-plugin/plugin.json", JSON.stringify({ name: namespace, version: "1.0.0" }) + "\n"],
  ]);
  for (const file of profile.files) {
    if (file.path === "AGENTS.md" || file.path.startsWith("hooks/")) continue;
    files.set(`plugin/${file.path}`, file.content);
  }
  for (const hook of claudeProfileHooks(profile)) files.set(hook.path, hook.content);
  const program = import.meta.url.endsWith(".ts") ? new URL("./claude-profile-dispatch.ts", import.meta.url)
    : new URL("./claude-profile-dispatch.js", import.meta.url);
  files.set("runtime/dispatch.mts", readFileSync(program, "utf8"));
  return {
    directory, files, namespace, rules, skills,
    rulesDirectory: join(directory, "plugin"), pluginDirectory: join(directory, "plugin"),
    references: profile.files.filter(file => file.path.includes("/references/")).map(file => file.path),
  };
}

function ensureDirectory(path: string, create: boolean): void {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const info = lstatSync(path);
  if (!info.isDirectory() || (process.getuid !== undefined && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
    throw new Error("Claude profile directory is not private.");
  }
}

function checkParents(layout: Layout, create = false): void {
  const member = dirname(layout.directory);
  ensureDirectory(dirname(member), create);
  ensureDirectory(member, create);
}

function withDirectory(layout: Layout, directory: string): Layout {
  const plugin = join(directory, "plugin");
  return { ...layout, directory, rulesDirectory: plugin, pluginDirectory: plugin };
}

function checkStagedDirectory(path: string): void {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700) {
    throw new ClaudeTreeDrift("Claude profile directory mode or owner changed.");
  }
}

function exactFileMetadata(info: Stats, size: number): boolean {
  return info.isFile() && info.nlink === 1 && info.uid === process.getuid?.() &&
    (info.mode & 0o7777) === 0o400 && info.size === size;
}

function hasExactFile(path: string, content: string): boolean {
  const expected = Buffer.from(content);
  const before = lstatSync(path);
  if (!exactFileMetadata(before, expected.length)) return false;
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(descriptor);
    if (!exactFileMetadata(info, expected.length) || info.dev !== before.dev || info.ino !== before.ino) return false;
    const actual = Buffer.allocUnsafe(expected.length + 1);
    let count = 0;
    while (count < actual.length) {
      const bytes = readSync(descriptor, actual, count, actual.length - count, null);
      if (bytes === 0) break;
      count += bytes;
    }
    return count === expected.length && actual.subarray(0, count).equals(expected);
  } finally { closeSync(descriptor); }
}

class ClaudeTreeDrift extends Error {}

function isTreeDrift(error: unknown): boolean {
  return error instanceof ClaudeTreeDrift || isMissing(error) || (error as NodeJS.ErrnoException).code === "ELOOP";
}

function verifyTree(root: string, files: Layout["files"], sync?: Operations["syncDirectory"]): void {
  checkStagedDirectory(root);
  const remaining = new Map(files);
  const directories = new Set<string>();
  for (const file of files.keys()) {
    const parts = file.split("/");
    for (let count = 1; count < parts.length; count += 1) directories.add(parts.slice(0, count).join("/"));
  }
  const visit = (relative: string): void => {
    const directory = opendirSync(join(root, relative));
    try {
      for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
        const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
        if (entry.isDirectory() && directories.delete(path)) {
          checkStagedDirectory(join(root, path));
          visit(path);
        } else if (entry.isFile() && remaining.has(path) && hasExactFile(join(root, path), remaining.get(path)!)) {
          remaining.delete(path);
        } else {
          throw new ClaudeTreeDrift(`Claude profile drift at ${path}.`);
        }
      }
    } finally { directory.closeSync(); }
    sync?.(join(root, relative));
  };
  visit("");
  if (remaining.size > 0 || directories.size > 0) throw new ClaudeTreeDrift("Claude profile files are missing.");
}

function sameLayout(left: Layout, right: Layout): boolean {
  return left.directory === right.directory && left.files.size === right.files.size
    && [...left.files].every(([path, text]) => right.files.get(path) === text);
}

function treeDrifted(layout: Layout): boolean {
  try {
    verifyTree(layout.directory, layout.files);
    return false;
  } catch (error) {
    if (!isTreeDrift(error)) throw error;
    return true;
  }
}

export async function fingerprintNativeExecutable(executable: string, signal: AbortSignal): Promise<Binary> {
  if (!isAbsolute(executable)) throw new Error("Use an absolute Claude executable path.");
  const path = realpathSync(executable);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || (before.mode & 0o111) === 0) {
      throw new Error("Claude executable is not a regular executable file.");
    }
    // A launcher can swap its target without changing the bytes Cairn pins.
    const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(4), position: 0 });
    if (bytesRead !== 4 || ![0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xcafebabf].includes(buffer.readUInt32BE())) {
      throw new Error("Select the native Claude binary.");
    }
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ signal, autoClose: false })) hash.update(chunk as Buffer);
    const after = lstatSync(path);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.ctimeMs !== after.ctimeMs
      || realpathSync(executable) !== path) throw new Error("Claude executable changed during verification.");
    return { path, sha256: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

function receiptText(layout: Layout, identity: AgentProfileIdentity, binary: Binary, directoryIdentity: string | null): string {
  const files = [...layout.files].sort(([left], [right]) => left.localeCompare(right, "en"))
    .map(([path, content]) => [path, profileDigest(content)]);
  return JSON.stringify({
    identity: [identity.hostId, identity.epoch, identity.revision], binary, version: QUALIFIED_VERSION,
    files,
    ...(directoryIdentity === null ? {} : {
      directory: layout.directory, directoryIdentity, treeDigest: profileDigest(JSON.stringify(files)),
    }),
  }) + "\n";
}

function receiptKey(binary: Binary): string {
  return profileDigest(JSON.stringify([binary.path, binary.sha256]));
}

function previouslyQualifiedDirectory(layout: Layout, identity: AgentProfileIdentity, binary: Binary): string | null {
  try {
    const directoryIdentity = claudeProfileDirectoryIdentity(layout.directory);
    if (directoryIdentity !== null && hasExactFile(`${layout.directory}-${receiptKey(binary)}.json`,
      receiptText(layout, identity, binary, directoryIdentity))) return directoryIdentity;
  } catch (error) {
    if (!isMissing(error)) process.emitWarning("Claude profile cleanup could not verify the receipt.");
  }
  return null;
}

export async function stageClaudeProfile(target: Target, io = operations): Promise<Pin> {
  if (process.platform !== "darwin") throw new Error("Claude profile discovery is unqualified on this platform.");
  const profile = readProfile(target);
  const legacy = layoutFor(target, profile);
  const binary = await fingerprintNativeExecutable(target.executable, target.signal);
  const boot = await (io.bootId ?? claudeProfileBootId)(target.signal);
  const member = dirname(legacy.directory);
  const previous = withVerifiedAgentProfile(target.stateRoot, target.nodeId, read => {
    requireProfile(read, profile.identity);
    checkParents(legacy, true);
    operations.syncDirectory(dirname(dirname(member)));
    operations.syncDirectory(dirname(member));
    for (const name of readdirSync(member)) {
      if (/^[a-f0-9]{64}\.intent$/u.test(name)) reconcileClaudeProfile(join(member, name.slice(0, -7)), io.syncDirectory);
    }
    reclaimRetiredClaudeProfiles(member, boot, io.syncDirectory);
    return selectedClaudeProfile(legacy.directory);
  });
  const current = withDirectory(legacy, claudeProfileTree(legacy.directory, previous));
  const replacement = treeDrifted(current);
  const generation = replacement ? randomUUID() : previous;
  const layout = withDirectory(legacy, claudeProfileTree(legacy.directory, generation));
  if (replacement) mkdirSync(layout.directory, { mode: 0o700 });
  let mayBeSelected = false;
  try {
    if (replacement) {
      for (const [path, text] of layout.files) writeClaudeProfileFile(join(layout.directory, path), text);
      verifyTree(layout.directory, layout.files, operations.syncDirectory);
      operations.syncDirectory(member);
    }
    const directoryIdentity = claudeProfileDirectoryIdentity(layout.directory);
    if (directoryIdentity === null) throw new Error("Claude profile directory identity is unavailable.");
    await io.qualify(layout, binary.path, QUALIFIED_VERSION, target.signal);
    const after = await fingerprintNativeExecutable(target.executable, target.signal);
    if (after.path !== binary.path || after.sha256 !== binary.sha256) throw new Error("Claude executable changed during discovery.");
    return withVerifiedAgentProfile(target.stateRoot, target.nodeId, read => {
      const latest = layoutFor(target, requireProfile(read, profile.identity));
      if (!sameLayout(legacy, latest)) throw new Error("Member profile files changed during discovery.");
      checkParents(layout);
      if (selectedClaudeProfile(legacy.directory) !== previous || replacement && !treeDrifted(current)) {
        throw new Error("Claude profile staging changed. Retry staging.");
      }
      verifyTree(layout.directory, layout.files);
      if (claudeProfileDirectoryIdentity(layout.directory) !== directoryIdentity) {
        throw new Error("Claude profile directory changed during discovery.");
      }
      target.signal.throwIfAborted();
      const key = receiptKey(binary);
      const receipt = receiptText(layout, profile.identity, binary, directoryIdentity);
      writeClaudeProfileFile(`${layout.directory}-${key}.json`, receipt, io.syncDirectory);
      if (generation !== previous && generation !== null) {
        const previousDirectory = previouslyQualifiedDirectory(current, profile.identity, binary);
        mayBeSelected = true;
        selectClaudeProfile(legacy.directory, {
          previous, next: generation, boot: boot ?? null, previousDirectory, nextDirectory: directoryIdentity,
          receiptKey: key, receiptDigest: profileDigest(receipt),
        }, io.syncDirectory, () => {
          readProfile(target, profile.identity);
        });
      }
      if (selectedClaudeProfile(legacy.directory) !== generation) throw new Error("Claude profile switch was rolled back.");
      return verifySelected(target, profile, binary, io.syncDirectory);
    });
  } finally {
    if (replacement && !mayBeSelected) rmSync(layout.directory, { recursive: true, force: true });
  }
}

export async function verifyStagedClaudeProfile(
  target: Target, expected: AgentProfileIdentity, syncDirectory = operations.syncDirectory,
): Promise<Pin> {
  if (process.platform !== "darwin") throw new Error("Claude profile discovery is unqualified on this platform.");
  const binary = await fingerprintNativeExecutable(target.executable, target.signal);
  return withVerifiedAgentProfile(target.stateRoot, target.nodeId, read =>
    verifySelected(target, requireProfile(read, expected), binary, syncDirectory));
}

export async function verifyHistoricalClaudeProfile(target: Target, approved: Profile): Promise<Pin> {
  if (process.platform !== "darwin") throw new Error("Claude profile discovery is unqualified on this platform.");
  const binary = await fingerprintNativeExecutable(target.executable, target.signal);
  return withVerifiedAgentProfile(target.stateRoot, target.nodeId, current =>
    verifyHistoricalSelection(target, current, approved, binary));
}

export function verifyHistoricalSelection(
  target: Store, current: VerifiedAgentProfileRead, approved: Profile, binary: Binary, preparedRules?: string,
): Pin {
  requireCurrentEpoch(current, approved.identity);
  const legacy = layoutFor(target, approved);
  checkParents(legacy);
  const generation = selectedClaudeProfile(legacy.directory);
  const layout = withDirectory(legacy, claudeProfileTree(legacy.directory, generation));
  if (preparedRules !== undefined && layout.rulesDirectory !== preparedRules) throw new Error("Claude profile changed before launch.");
  verifyTree(layout.directory, layout.files);
  const pin = checkStaged(approved, layout, binary, generation, operations.syncDirectory, true);
  requireCurrentEpoch(readVerifiedAgentProfile(target.stateRoot, target.nodeId), approved.identity);
  return pin;
}

function requireCurrentEpoch(current: VerifiedAgentProfileRead, expected: AgentProfileIdentity): void {
  const { identity } = requireProfile(current);
  if (identity.hostId !== expected.hostId || identity.epoch !== expected.epoch) {
    throw new Error("Claude profile epoch changed.");
  }
}

export function verifyPreparedClaudeProfile(target: Store, profile: Profile, pin: Pin): void {
  verifySelected(target, profile, { path: pin.executable, sha256: pin.executableDigest }, operations.syncDirectory, pin.rulesDirectory);
}

function verifySelected(
  target: Store, profile: Profile, binary: Binary, syncDirectory: Operations["syncDirectory"], preparedRules?: string,
): Pin {
  const legacy = layoutFor(target, profile);
  checkParents(legacy);
  const generation = selectedClaudeProfile(legacy.directory);
  const layout = withDirectory(legacy, claudeProfileTree(legacy.directory, generation));
  if (preparedRules !== undefined && layout.rulesDirectory !== preparedRules) throw new Error("Claude profile changed before launch.");
  if (generation === null && !lstatSync(layout.directory, { throwIfNoEntry: false })) {
    throw new Error("Claude profile discovery receipt is missing for this executable.");
  }
  verifyTree(layout.directory, layout.files);
  const pin = checkStaged(profile, layout, binary, generation, syncDirectory);
  if (!sameLayout(legacy, layoutFor(target, readProfile(target, profile.identity)))) {
    throw new Error("Member profile files changed during verification.");
  }
  return pin;
}

function checkStaged(
  profile: Profile, layout: Layout, binary: Binary, generation: string | null, syncDirectory: Operations["syncDirectory"],
  requireBoundReceipt = false,
): Pin {
  let matches: boolean;
  try {
    const path = `${layout.directory}-${receiptKey(binary)}.json`;
    const directoryIdentity = claudeProfileDirectoryIdentity(layout.directory);
    matches = (directoryIdentity !== null || !requireBoundReceipt && generation === null) &&
      (hasExactFile(path, receiptText(layout, profile.identity, binary, directoryIdentity)) ||
      !requireBoundReceipt && generation === null && hasExactFile(path, receiptText(layout, profile.identity, binary, null)));
  } catch (error) {
    if (!isMissing(error)) throw error;
    throw new Error("Claude profile discovery receipt is missing for this executable.", { cause: error });
  }
  if (!matches) {
    throw new Error("Claude profile discovery receipt changed.");
  }
  syncDirectory(dirname(layout.directory));
  return {
    identity: profile.identity, rulesDirectory: layout.rulesDirectory, pluginDirectory: layout.pluginDirectory,
    namespace: layout.namespace, executable: binary.path, executableDigest: binary.sha256, version: QUALIFIED_VERSION,
    rules: layout.rules, skills: layout.skills, references: layout.references,
    dispatcherPath: layout.files.has("runtime/dispatch.mts") ? join(layout.directory, "runtime", "dispatch.mts") : undefined,
    policies: claudeProfileHooks(profile).map(hook => ({ path: join(layout.directory, hook.path), digest: hook.sha256, handler: hook.handler })),
  };
}
