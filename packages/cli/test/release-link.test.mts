// These two imports come first: the first points home and state variables at scratch, the second fails the file if it did not.
import { isolatedHome } from "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import test from "node:test";
import type { Stats } from "node:fs";
import {
  flipReleaseLink, installRecordPath, nodeReleaseLinkFileSystem, pruneAfterUpgrade, pruneReleases, readReleaseLink, recordNamesRelease, refuseReleaseReplacement, releaseLinkMode, releasesToKeep, trimFlipHistory,
  ReleaseLinkError, type UpgradePrune, type ReleaseLinkFileSystem, type ReleaseLinkFlip, type RetentionInputs,
} from "../src/release-link.ts";

const LOCAL = "C:\\Profiles\\Ada\\AppData\\Local";
const RELEASES = `${LOCAL}\\Cairn\\tools\\releases`;
const sha = (digit: string) => digit.repeat(40);
const release = (digit: string) => `${RELEASES}\\cairn-${sha(digit)}`;

type Entry = { kind: "dir" } | { kind: "file"; text: string } | { kind: "link"; target: string };

/** A Windows-shaped file system in memory: case-insensitive, junctions as links, rename refused onto an existing name. */
class MemoryFileSystem implements ReleaseLinkFileSystem {
  readonly entries = new Map<string, { path: string; entry: Entry }>();
  readonly calls: string[] = [];
  constructor(...directories: string[]) { for (const directory of directories) this.mkdir(directory); }
  private key(path: string) { return win32.resolve(path).toLowerCase(); }
  mkdir(path: string): void {
    const parent = win32.dirname(path);
    if (parent !== path) this.mkdir(parent);
    if (!this.entries.has(this.key(path))) this.entries.set(this.key(path), { path: win32.resolve(path), entry: { kind: "dir" } });
  }
  link(path: string, target: string): void { this.entries.set(this.key(path), { path: win32.resolve(path), entry: { kind: "link", target } }); }
  file(path: string, text = ""): void { this.mkdir(win32.dirname(path)); this.entries.set(this.key(path), { path: win32.resolve(path), entry: { kind: "file", text } }); }
  readText = (path: string): string => {
    const found = this.entries.get(this.key(path))?.entry;
    if (found?.kind !== "file") throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
    return found.text;
  };
  has(path: string): boolean { return this.entries.has(this.key(path)); }
  lstat = (path: string): Stats | undefined => {
    let parent: string;
    try { parent = this.realpath(win32.dirname(path)); }
    catch { return undefined; }
    const found = this.entries.get(this.key(win32.join(parent, win32.basename(path))))?.entry;
    if (found === undefined) return undefined;
    return { isSymbolicLink: () => found.kind === "link", isDirectory: () => found.kind === "dir" } as Stats;
  };
  realpath = (path: string): string => {
    const segments = win32.resolve(path).split("\\");
    let resolved = segments[0]!.toUpperCase();
    for (const segment of segments.slice(1)) {
      const found = this.entries.get(this.key(`${resolved}\\${segment}`));
      if (found === undefined) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
      resolved = found.entry.kind === "link" ? this.realpath(found.entry.target) : found.path;
    }
    return resolved;
  };
  readdir = (path: string): string[] => [...this.entries.values()].filter(({ path: child }) => this.key(win32.dirname(child)) === this.key(path) && child !== win32.resolve(path)).map(({ path: child }) => win32.basename(child));
  junction = (target: string, path: string): void => {
    this.calls.push(`junction ${win32.basename(path)}`);
    if (this.has(path)) throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
    this.link(path, target);
  };
  rename = (from: string, to: string): void => {
    this.calls.push(`rename ${win32.basename(from)} ${win32.basename(to)}`);
    if (!this.has(from)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    if (this.has(to)) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    for (const [key, value] of [...this.entries]) {
      if (key !== this.key(from) && !key.startsWith(`${this.key(from)}\\`)) continue;
      this.entries.delete(key);
      const moved = win32.resolve(to) + value.path.slice(win32.resolve(from).length);
      this.entries.set(this.key(moved), { path: moved, entry: value.entry });
    }
  };
  unlink = (path: string): void => {
    this.calls.push(`unlink ${win32.basename(path)}`);
    if (this.lstat(path)?.isSymbolicLink() !== true) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    this.entries.delete(this.key(path));
  };
  removeTree = (path: string): void => {
    this.calls.push(`removeTree ${win32.basename(path)}`);
    for (const key of [...this.entries.keys()]) if (key === this.key(path) || key.startsWith(`${this.key(path)}\\`)) this.entries.delete(key);
  };
}

const host = (fs: MemoryFileSystem, ownRoot: string, overrides: Partial<Parameters<typeof releaseLinkMode>[0]> = {}) =>
  releaseLinkMode({ platform: "win32", role: "host", ownRoot, localAppData: LOCAL, ...overrides }, fs);

void test("link mode turns on only for a Windows host running from a canonical release folder", () => {
  const fs = new MemoryFileSystem(release("a"), `${LOCAL}\\Elsewhere\\cairn-${sha("a")}`, `${RELEASES}\\cairn-${sha("F")}`, `${RELEASES}\\cairn-abc`);
  assert.deepEqual(host(fs, release("a")), { kind: "link", releases: RELEASES, release: release("a") });
  assert.equal(host(fs, release("a").toUpperCase().replace("CAIRN-", "cairn-").replace(sha("A"), sha("a")), { localAppData: LOCAL.toLowerCase() }).kind, "link");
  assert.deepEqual(host(fs, release("a"), { platform: "linux" }), { kind: "real", reason: "not Windows" });
  assert.deepEqual(host(fs, release("a"), { role: "member" }), { kind: "real", reason: "not the host" });
  assert.equal(host(fs, release("a"), { localAppData: undefined }).kind, "real");
  assert.equal(host(fs, release("a"), { localAppData: "AppData\\Local" }).kind, "real");
  assert.deepEqual(host(fs, `${LOCAL}\\Elsewhere\\cairn-${sha("a")}`), { kind: "real", reason: "this release is not in the releases folder" });
  assert.deepEqual(host(fs, `${RELEASES}\\cairn-${sha("F")}`), { kind: "real", reason: "this release folder name is not canonical" });
  assert.deepEqual(host(fs, `${RELEASES}\\cairn-abc`), { kind: "real", reason: "this release folder name is not canonical" });
  assert.deepEqual(host(fs, release("a"), { localAppData: "D:\\Nothing" }), { kind: "real", reason: "no releases folder" });
});

void test("link mode reads the release through a junction and refuses a linked releases folder", () => {
  const fs = new MemoryFileSystem(release("a"));
  fs.link(`${RELEASES}\\current`, release("a"));
  assert.deepEqual(host(fs, `${RELEASES}\\current`), { kind: "link", releases: RELEASES, release: release("a") });
  const linked = new MemoryFileSystem(`D:\\Real\\cairn-${sha("a")}`, `${LOCAL}\\Cairn\\tools`);
  linked.link(RELEASES, "D:\\Real");
  assert.deepEqual(host(linked, `D:\\Real\\cairn-${sha("a")}`), { kind: "refused", reason: `The releases folder is not a real folder: ${RELEASES}` });
  const ancestor = new MemoryFileSystem(`D:\\Tools\\releases\\cairn-${sha("a")}`, `${LOCAL}\\Cairn`);
  ancestor.link(`${LOCAL}\\Cairn\\tools`, "D:\\Tools");
  assert.equal(host(ancestor, `D:\\Tools\\releases\\cairn-${sha("a")}`).kind, "refused");
  const file = new MemoryFileSystem(`${LOCAL}\\Cairn\\tools`);
  file.file(RELEASES);
  assert.equal(host(file, release("a")).kind, "refused");
});

void test("reading the link tells missing, real folder, broken and non-canonical apart", () => {
  const fs = new MemoryFileSystem(release("a"), `${RELEASES}\\cairn-short`);
  assert.deepEqual(readReleaseLink(RELEASES, fs), { kind: "missing" });
  fs.link(`${RELEASES}\\current`, release("a"));
  assert.deepEqual(readReleaseLink(RELEASES, fs), { kind: "link", target: release("a"), canonical: true });
  fs.link(`${RELEASES}\\current`, `${RELEASES}\\cairn-short`);
  assert.deepEqual(readReleaseLink(RELEASES, fs), { kind: "link", target: `${RELEASES}\\cairn-short`, canonical: false });
  fs.link(`${RELEASES}\\current`, release("9"));
  assert.deepEqual(readReleaseLink(RELEASES, fs), { kind: "broken" });
  fs.removeTree(`${RELEASES}\\current`);
  fs.mkdir(`${RELEASES}\\current`);
  assert.deepEqual(readReleaseLink(RELEASES, fs), { kind: "not-link" });
});

void test("the first flip creates the link and later flips return the previous target", async () => {
  const fs = new MemoryFileSystem(release("a"), release("b"));
  assert.deepEqual(await flipReleaseLink(RELEASES, release("a"), { fs }), { previous: undefined, warnings: [] });
  assert.deepEqual(readReleaseLink(RELEASES, fs), { kind: "link", target: release("a"), canonical: true });
  fs.calls.length = 0;
  assert.deepEqual(await flipReleaseLink(RELEASES, release("b"), { fs }), { previous: release("a"), warnings: [] });
  assert.deepEqual(fs.calls, ["junction current.next", "rename current current.aside", "rename current.next current", "unlink current.aside"]);
  assert.deepEqual(readReleaseLink(RELEASES, fs), { kind: "link", target: release("b"), canonical: true });
  assert.deepEqual(fs.readdir(RELEASES).sort(), ["cairn-" + sha("a"), "cairn-" + sha("b"), "current"]);
});

void test("a flip removes leftover links first and refuses anything that is not a link", async () => {
  const fs = new MemoryFileSystem(release("a"), release("b"));
  fs.link(`${RELEASES}\\current`, release("a"));
  fs.link(`${RELEASES}\\current.next`, release("a"));
  fs.link(`${RELEASES}\\current.aside`, release("b"));
  await flipReleaseLink(RELEASES, release("b"), { fs });
  assert.deepEqual(fs.calls.slice(0, 2), ["unlink current.next", "unlink current.aside"]);
  for (const leftover of ["current.next", "current.aside", "current"]) {
    const real = new MemoryFileSystem(release("a"), `${RELEASES}\\${leftover}\\kept`);
    await assert.rejects(flipReleaseLink(RELEASES, release("a"), { fs: real }), ReleaseLinkError, leftover);
    assert.equal(real.has(`${RELEASES}\\${leftover}\\kept`), true, leftover);
    assert.equal(real.calls.some((call) => call.startsWith("removeTree") || call.startsWith("unlink")), false, leftover);
  }
});

void test("a flip refuses a target that is not a real canonical release folder", async () => {
  const fs = new MemoryFileSystem(release("a"), `${RELEASES}\\cairn-short`, `D:\\cairn-${sha("c")}`);
  fs.link(release("b"), release("a"));
  for (const target of [`${RELEASES}\\cairn-short`, `D:\\cairn-${sha("c")}`, release("b"), release("9"), `${RELEASES}\\cairn-${sha("F")}`]) {
    await assert.rejects(flipReleaseLink(RELEASES, target, { fs }), /Not a release folder/u, target);
  }
  assert.equal(fs.calls.length, 0);
});

void test("a new link that resolves elsewhere is removed and the live link stays", async () => {
  const fs = new MemoryFileSystem(release("a"), release("b"));
  await flipReleaseLink(RELEASES, release("a"), { fs });
  const wrong: ReleaseLinkFileSystem = { ...fs, lstat: fs.lstat, realpath: fs.realpath, junction: (_target, path) => { fs.junction(release("a"), path); } };
  fs.calls.length = 0;
  await assert.rejects(flipReleaseLink(RELEASES, release("b"), { fs: wrong }), { message: /^New link does not resolve/u });
  assert.deepEqual(fs.calls, ["junction current.next", "unlink current.next"]);
  assert.equal(fs.has(`${RELEASES}\\current.next`), false);
  assert.deepEqual(readReleaseLink(RELEASES, fs), { kind: "link", target: release("a"), canonical: true });
});

void test("a failed rename into place puts the previous link back", async () => {
  const fs = new MemoryFileSystem(release("a"), release("b"));
  await flipReleaseLink(RELEASES, release("a"), { fs });
  const failing: ReleaseLinkFileSystem = { ...fs, lstat: fs.lstat, realpath: fs.realpath, junction: fs.junction, unlink: fs.unlink, rename: (from, to) => {
    if (win32.basename(from) === "current.next") throw Object.assign(new Error("disk said no"), { code: "EIO" });
    fs.rename(from, to);
  } };
  const pauses: number[] = [];
  await assert.rejects(flipReleaseLink(RELEASES, release("b"), { fs: failing, pause: (attempt) => { pauses.push(attempt); return Promise.resolve(); } }), /disk said no/u);
  assert.deepEqual(pauses, []);
  assert.deepEqual(readReleaseLink(RELEASES, fs), { kind: "link", target: release("a"), canonical: true });
  assert.equal(fs.has(`${RELEASES}\\current.aside`), false);
});

void test("renames retry on EPERM and EBUSY, then give up and restore", async () => {
  const fs = new MemoryFileSystem(release("a"), release("b"));
  await flipReleaseLink(RELEASES, release("a"), { fs });
  const refusals = ["EPERM", "EBUSY"];
  const pauses: number[] = [];
  const flaky: ReleaseLinkFileSystem = { ...fs, lstat: fs.lstat, realpath: fs.realpath, junction: fs.junction, unlink: fs.unlink, rename: (from, to) => {
    const code = refusals.shift();
    if (code !== undefined) throw Object.assign(new Error(code), { code });
    fs.rename(from, to);
  } };
  assert.equal((await flipReleaseLink(RELEASES, release("b"), { fs: flaky, pause: (attempt) => { pauses.push(attempt); return Promise.resolve(); } })).previous, release("a"));
  assert.deepEqual(pauses, [1, 2]);
  assert.deepEqual(readReleaseLink(RELEASES, fs), { kind: "link", target: release("b"), canonical: true });

  const stuck: ReleaseLinkFileSystem = { ...fs, lstat: fs.lstat, realpath: fs.realpath, junction: fs.junction, unlink: fs.unlink, rename: (from, to) => {
    if (win32.basename(from) === "current.next") throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    fs.rename(from, to);
  } };
  pauses.length = 0;
  await assert.rejects(flipReleaseLink(RELEASES, release("a"), { fs: stuck, attempts: 3, pause: (attempt) => { pauses.push(attempt); return Promise.resolve(); } }), /EBUSY/u);
  assert.deepEqual(pauses, [1, 2]);
  assert.deepEqual(readReleaseLink(RELEASES, fs), { kind: "link", target: release("b"), canonical: true });
});

void test("after the switch, a leftover aside link or a failed read back is a warning, not a failure", async () => {
  const fs = new MemoryFileSystem(release("a"), release("b"));
  await flipReleaseLink(RELEASES, release("a"), { fs });
  const stuckAside: ReleaseLinkFileSystem = { ...fs, lstat: fs.lstat, realpath: fs.realpath, junction: fs.junction, rename: fs.rename, unlink: (path) => {
    if (win32.basename(path) === "current.aside") throw new Error("in use");
    fs.unlink(path);
  } };
  assert.deepEqual(await flipReleaseLink(RELEASES, release("b"), { fs: stuckAside }), {
    previous: release("a"), warnings: [`Switched, but cannot remove ${RELEASES}\\current.aside: in use`],
  });
  assert.deepEqual(readReleaseLink(RELEASES, fs), { kind: "link", target: release("b"), canonical: true });
  let switched = false;
  const blindAfter: ReleaseLinkFileSystem = { ...fs, lstat: (path) => {
    if (switched && win32.basename(path) === "current") throw new Error("lstat failed");
    return fs.lstat(path);
  }, realpath: fs.realpath, junction: fs.junction, unlink: fs.unlink, rename: (from, to) => { fs.rename(from, to); switched ||= win32.basename(to) === "current"; } };
  assert.deepEqual(await flipReleaseLink(RELEASES, release("a"), { fs: blindAfter }), {
    previous: release("b"), warnings: [`Switched, but cannot read ${RELEASES}\\current back: lstat failed`, `Switched, but ${RELEASES}\\current does not read back as ${release("a")}`],
  });
  assert.deepEqual(readReleaseLink(RELEASES, fs), { kind: "link", target: release("a"), canonical: true });
});

void test("a failed restore says the previous link survives only as current.aside", async () => {
  const fs = new MemoryFileSystem(release("a"), release("b"));
  await flipReleaseLink(RELEASES, release("a"), { fs });
  const failing: ReleaseLinkFileSystem = { ...fs, lstat: fs.lstat, realpath: fs.realpath, junction: fs.junction, unlink: fs.unlink, rename: (from, to) => {
    if (win32.basename(to) === "current") throw Object.assign(new Error("disk said no"), { code: "EIO" });
    fs.rename(from, to);
  } };
  await assert.rejects(flipReleaseLink(RELEASES, release("b"), { fs: failing }),
    { message: `Switch failed and the previous link survives only as ${RELEASES}\\current.aside: disk said no; restore: disk said no` });
  assert.equal(fs.has(`${RELEASES}\\current`), false);
  assert.equal(fs.realpath(`${RELEASES}\\current.aside`), release("a"));
  const first = new MemoryFileSystem(release("a"));
  await assert.rejects(flipReleaseLink(RELEASES, release("a"), { fs: { ...first, lstat: first.lstat, realpath: first.realpath, junction: first.junction, unlink: first.unlink, rename: failing.rename } }),
    { message: "disk said no" });
});

void test("after a failed restore, the next flip puts the aside link back instead of unlinking it", async () => {
  const fs = new MemoryFileSystem(release("a"), release("b"));
  fs.link(`${RELEASES}\\current.aside`, release("a"));
  assert.deepEqual(await flipReleaseLink(RELEASES, release("b"), { fs }), { previous: release("a"), warnings: [] });
  assert.deepEqual(fs.calls, ["rename current.aside current", "junction current.next", "rename current current.aside", "rename current.next current", "unlink current.aside"]);
  assert.deepEqual(readReleaseLink(RELEASES, fs), { kind: "link", target: release("b"), canonical: true });
  const refused = new MemoryFileSystem(release("a"), `${RELEASES}\\current.aside\\kept`);
  await assert.rejects(flipReleaseLink(RELEASES, release("a"), { fs: refused }), ReleaseLinkError, "current.aside");
  assert.equal(refused.has(`${RELEASES}\\current.aside\\kept`), true);
});

const ok = <Value,>(value: Value) => ({ read: "ok", value }) as const;
const keepInputs = (overrides: Partial<RetentionInputs> = {}): RetentionInputs => ({
  linkTarget: release("a"), rollbackTarget: ok(null), launcherPin: ok(null), startedReleases: ok([]), previousReleases: ok([]), flipHistory: [], oldestLiveStart: { kind: "none" }, ...overrides,
});
const kept = (decision: ReturnType<typeof releasesToKeep>) => decision.kind === "keep" ? [...decision.names].sort() : decision;

void test("retention keeps the link target, rollback target, started releases and launcher pin", () => {
  assert.deepEqual(kept(releasesToKeep(RELEASES, keepInputs({
    rollbackTarget: ok(release("b")), launcherPin: ok(`${release("c").toUpperCase().replace("CAIRN-", "cairn-")}\\packages\\cli\\dist\\bin.js`),
    startedReleases: ok([release("d"), release("a")]),
  }))), ["a", "b", "c", "d"].map((digit) => `cairn-${sha(digit)}`));
  assert.deepEqual(releasesToKeep(RELEASES, keepInputs({ linkTarget: undefined })), { kind: "uncertain", reason: "no link target" });
  const stage = "C:\\work\\cairn-stage-1\\cairn-" + sha("e");
  for (const reference of [`${RELEASES}\\current`, `${RELEASES}\\current\\packages`, RELEASES, `${RELEASES}\\cairn-short`, "cairn-" + sha("a"), stage]) {
    assert.equal(releasesToKeep(RELEASES, keepInputs({ startedReleases: ok([reference]) })).kind, "uncertain", reference);
  }
  assert.deepEqual(releasesToKeep(RELEASES, keepInputs({ launcherPin: ok(stage) })), { kind: "uncertain", reason: `cannot tie ${stage} to one release folder` });
  for (const [what, field] of [["rollback target", "rollbackTarget"], ["launcher pin", "launcherPin"], ["started releases", "startedReleases"], ["previous releases", "previousReleases"]] as const) {
    assert.deepEqual(releasesToKeep(RELEASES, keepInputs({ [field]: { read: "failed" } })), { kind: "uncertain", reason: `the ${what} could not be read` });
  }
});

void test("retention keeps every release the link named since the oldest live process started", () => {
  const history: ReleaseLinkFlip[] = [
    { from: null, to: release("a"), at: "2026-12-01T00:00:00Z" },
    { from: release("a"), to: release("b"), at: "2026-12-02T00:00:00Z" },
    { from: release("b"), to: release("c"), at: "2026-12-03T00:00:00Z" },
  ];
  const startOf = (text: string): RetentionInputs["oldestLiveStart"] => text === "none" || text === "unknown" ? { kind: text } : { kind: "at", time: text };
  const names = (start: string, flips = history) => kept(releasesToKeep(RELEASES, keepInputs({ linkTarget: release("c"), flipHistory: flips, oldestLiveStart: startOf(start) })));
  assert.deepEqual(names("2026-12-02T12:00:00Z"), [`cairn-${sha("b")}`, `cairn-${sha("c")}`]);
  // A flip at the same millisecond a process started may have come after it, so the release before it is kept.
  assert.deepEqual(names("2026-12-02T00:00:00Z"), ["a", "b", "c"].map((digit) => `cairn-${sha(digit)}`));
  assert.deepEqual(names("2026-12-01T00:00:00.001Z"), ["a", "b", "c"].map((digit) => `cairn-${sha(digit)}`));
  assert.deepEqual(names("2026-11-30T00:00:00Z"), { kind: "uncertain", reason: "a process started before the first flip onto the link, from a release the record does not name" });
  assert.deepEqual(names("2026-12-04T00:00:00Z"), [`cairn-${sha("c")}`]);
  assert.deepEqual(names("2026-11-30T00:00:00Z", [{ from: release("9"), to: release("c"), at: "2026-12-03T00:00:00Z" }]), [`cairn-${sha("9")}`, `cairn-${sha("c")}`]);
  assert.deepEqual(names("none", [history[0]!, history[2]!]), { kind: "uncertain", reason: `link history has a gap before ${release("c")}` });
  assert.deepEqual(names("none", [{ ...history[0]!, from: release("9") }, { ...history[1]!, from: null }, history[2]!]), { kind: "uncertain", reason: `link history has a gap before ${release("b")}` });
  assert.deepEqual(names("none", history.slice(0, 2)), { kind: "uncertain", reason: "link history does not end at the live target" });
  assert.deepEqual(names("none"), [`cairn-${sha("c")}`]);
  for (const [start, flips, reason] of [
    ["unknown", history, "the oldest live process start is unknown"],
    ["yesterday", history, "malformed process start time yesterday"],
    ["2026-12-02T00:00:00Z", [], "no link history"],
    ["2026-12-02T00:00:00Z", [history[0]!, history[1]!, { ...history[2]!, at: "soon" }], "malformed link history"],
  ] as const) assert.deepEqual(names(start, [...flips]), { kind: "uncertain", reason }, reason);
});

void test("a flip dated before the one ahead of it, as after a clock step back, keeps more releases and never disables retention", () => {
  const history: ReleaseLinkFlip[] = [
    { from: null, to: release("a"), at: "2026-12-01T00:00:00Z" },
    { from: release("a"), to: release("b"), at: "2026-12-02T00:00:00Z" },
    { from: release("b"), to: release("c"), at: "2026-11-01T00:00:00Z" },
  ];
  const names = (time: string) => kept(releasesToKeep(RELEASES, keepInputs({ linkTarget: release("c"), flipHistory: history, oldestLiveStart: { kind: "at", time } })));
  // The flip to c is out of order, so its time says nothing: everything the link named from b on is kept.
  assert.deepEqual(names("2026-12-02T00:00:00Z"), ["a", "b", "c"].map((digit) => `cairn-${sha(digit)}`));
  assert.deepEqual(names("2026-12-02T12:00:00Z"), [`cairn-${sha("b")}`, `cairn-${sha("c")}`]);
  assert.deepEqual(names("2026-11-30T00:00:00Z"), { kind: "uncertain", reason: "a process started before the first flip onto the link, from a release the record does not name" });
  assert.deepEqual(names("2026-12-04T00:00:00Z"), [`cairn-${sha("b")}`, `cairn-${sha("c")}`]);
});

void test("after a clock step back, every release named from the first out-of-order flip on is kept", () => {
  const at = (time: string) => `2026-12-12T${time}:00.000Z`;
  // P starts on a at 12:05; the flip to b is stepped back to 11:56, then c (12:01) and d (12:10) follow.
  const history: ReleaseLinkFlip[] = [
    { from: release("9"), to: release("a"), at: at("12:00") },
    { from: release("a"), to: release("b"), at: at("11:56") },
    { from: release("b"), to: release("c"), at: at("12:01") },
    { from: release("c"), to: release("d"), at: at("12:10") },
  ];
  const start = { kind: "at", time: at("12:05") } as const;
  assert.deepEqual(kept(releasesToKeep(RELEASES, keepInputs({ linkTarget: release("d"), flipHistory: history, oldestLiveStart: start }))),
    ["a", "b", "c", "d"].map((digit) => `cairn-${sha(digit)}`));
  assert.deepEqual(trimFlipHistory(history, start), history);
});

void test("retention keeps the record's previous release root and last good release", () => {
  assert.deepEqual(kept(releasesToKeep(RELEASES, keepInputs({ previousReleases: ok([release("e"), `${release("f")}\\packages`]) }))),
    ["a", "e", "f"].map((digit) => `cairn-${sha(digit)}`));
  assert.deepEqual(releasesToKeep(RELEASES, keepInputs({ previousReleases: { read: "failed" } })), { kind: "uncertain", reason: "the previous releases could not be read" });
});

void test("trimming the flip history drops flips before the oldest live start and keeps what retention needs", () => {
  const history: ReleaseLinkFlip[] = [
    { from: null, to: release("a"), at: "2026-12-01T00:00:00Z" },
    { from: release("a"), to: release("b"), at: "2026-12-02T00:00:00Z" },
    { from: release("b"), to: release("b"), at: "2026-12-02T06:00:00Z" },
    { from: release("b"), to: release("c"), at: "2026-12-03T00:00:00Z" },
  ];
  const start = { kind: "at", time: "2026-12-02T12:00:00Z" } as const;
  const trimmed = trimFlipHistory(history, start);
  assert.deepEqual(trimmed, history.slice(2));
  const before = kept(releasesToKeep(RELEASES, keepInputs({ linkTarget: release("c"), flipHistory: history, oldestLiveStart: start })));
  assert.deepEqual(kept(releasesToKeep(RELEASES, keepInputs({ linkTarget: release("c"), flipHistory: trimmed, oldestLiveStart: start }))), before);
  assert.deepEqual(trimFlipHistory(history, { kind: "none" }), history.slice(-1));
  assert.deepEqual(trimFlipHistory(history, { kind: "unknown" }), history);
  assert.deepEqual(trimFlipHistory(history, { kind: "at", time: "2026-11-01T00:00:00Z" }), history);
  assert.deepEqual(trimFlipHistory([], { kind: "none" }), []);
  // Out of order: nothing from the flip to c on counts as settled, and a flip at the start instant is not settled either.
  const stepped = [history[0]!, history[1]!, { ...history[3]!, at: "2026-11-01T00:00:00Z" }];
  assert.deepEqual(trimFlipHistory(stepped, { kind: "at", time: "2026-12-02T12:00:00Z" }), stepped.slice(1));
  assert.deepEqual(trimFlipHistory(stepped, { kind: "at", time: "2026-12-02T00:00:00Z" }), stepped);
});

void test("a prune deletes only real canonical folders it was not told to keep", () => {
  const fs = new MemoryFileSystem(release("a"), release("b"), release("c"), `${RELEASES}\\cairn-short`, `${RELEASES}\\cairn-${sha("F")}`, `${RELEASES}\\.cairn-unpack-1`);
  fs.link(`${RELEASES}\\current`, release("a"));
  fs.link(release("d"), release("c"));
  fs.file(release("e"));
  const result = pruneReleases(RELEASES, { kind: "keep", names: new Set([`cairn-${sha("a")}`]) }, fs);
  assert.deepEqual([...result.removed].sort(), [`cairn-${sha("b")}`, `cairn-${sha("c")}`]);
  assert.deepEqual(result.warnings, []);
  for (const left of [release("a"), release("d"), release("e"), `${RELEASES}\\cairn-short`, `${RELEASES}\\cairn-${sha("F")}`, `${RELEASES}\\.cairn-unpack-1`, `${RELEASES}\\current`]) {
    assert.equal(fs.has(left), true, left);
  }
});

void test("an uncertain decision prunes nothing and a failed delete is a warning", () => {
  const fs = new MemoryFileSystem(release("a"), release("b"), release("c"));
  assert.deepEqual(pruneReleases(RELEASES, { kind: "uncertain", reason: "no link history" }, fs), { removed: [], warnings: ["Kept every release: no link history"] });
  assert.equal(fs.calls.length, 0);
  const failing: ReleaseLinkFileSystem = { ...fs, lstat: fs.lstat, readdir: fs.readdir, removeTree: (path) => {
    if (path === release("b")) throw new Error("in use");
    fs.removeTree(path);
  } };
  const result = pruneReleases(RELEASES, { kind: "keep", names: new Set([`cairn-${sha("a")}`]) }, failing);
  assert.deepEqual(result, { removed: [`cairn-${sha("c")}`], warnings: [`Cannot remove ${release("b")}: in use`] });
});

void test("a record names a release in any string, in any case or slash direction", () => {
  const folder = release("a");
  assert.equal(recordNamesRelease({ releaseRoot: folder }, folder), true);
  assert.equal(recordNamesRelease({ services: { connector: { recorded: [{ programArguments: [`${folder}\\packages\\connector\\dist\\bin.js`] }] } } }, folder), true);
  assert.equal(recordNamesRelease([`"${folder.toLowerCase().replaceAll("\\", "/")}/apps"`], folder), true);
  assert.equal(recordNamesRelease({ script: `node.exe "${folder.toUpperCase()}"` }, `${folder}\\`), true);
  assert.equal(recordNamesRelease({ releaseRoot: `${folder}0` }, folder), false);
  assert.equal(recordNamesRelease({ releaseRoot: release("b"), count: 3, ok: true, none: null }, folder), false);
  assert.equal(recordNamesRelease({}, folder), false);
});

const RECORD = "C:\\Profiles\\Ada\\.local\\state\\cairn\\install-record.json";
const refusal = (fs: MemoryFileSystem, platform = "win32") => {
  try { refuseReleaseReplacement({ platform, releases: RELEASES, release: release("a"), recordPath: RECORD }, fs); return "allowed"; }
  catch (error) { assert.ok(error instanceof ReleaseLinkError); return error.message; }
};

void test("replacing a release is refused while the link or a host record names it", () => {
  const fs = new MemoryFileSystem(release("a"), release("b"));
  assert.equal(refusal(fs), "allowed");
  fs.link(`${RELEASES}\\current`, release("a"));
  assert.equal(refusal(fs), `Cannot replace the live release: ${release("a")}`);
  assert.equal(refusal(fs, "darwin"), "allowed");
  fs.link(`${RELEASES}\\current`, release("b"));
  assert.equal(refusal(fs), "allowed");
  fs.file(RECORD, JSON.stringify({ services: { connector: { recorded: [{ programArguments: [`${release("a").toUpperCase()}\\packages\\connector\\dist\\bin.js`] }] } } }));
  assert.equal(refusal(fs), `Cannot replace a release the host install uses: ${release("a")}`);
  fs.file(RECORD, JSON.stringify({ member: {}, releaseRoot: release("a") }));
  assert.equal(refusal(fs), "allowed");
  fs.file(RECORD, JSON.stringify({ releaseRoot: release("b") }));
  assert.equal(refusal(fs), "allowed");
  for (const text of ["{ not json", ""]) {
    fs.file(RECORD, text);
    assert.equal(refusal(fs), `Cannot read the install record: ${RECORD}`, text);
  }
  fs.file(RECORD, JSON.stringify({ releaseRoot: release("b") }));
  const alias = `D:\\Alias\\cairn-${sha("a")}`;
  fs.link("D:\\Alias", RELEASES);
  const viaAlias = (named: string) => {
    fs.file(RECORD, JSON.stringify({ releaseRoot: named }));
    try { refuseReleaseReplacement({ platform: "win32", releases: RELEASES, release: alias, recordPath: RECORD }, fs); return "allowed"; }
    catch (error) { return (error as Error).message; }
  };
  assert.equal(viaAlias(release("a")), `Cannot replace a release the host install uses: ${alias}`);
  assert.equal(viaAlias(alias), `Cannot replace a release the host install uses: ${alias}`);
  assert.equal(viaAlias(release("b")), "allowed");
  fs.removeTree(RECORD);
  fs.mkdir(RECORD);
  assert.equal(refusal(fs), `Cannot read the install record: ${RECORD}`);
});

void test("the install record sits in the state folder resolveFleetStatePath uses", () => {
  assert.equal(installRecordPath({ XDG_STATE_HOME: "/state" }, "/srv/ada"), join("/state", "cairn", "install-record.json"));
  assert.equal(installRecordPath({ XDG_STATE_HOME: "", HOME: "/srv/ada" }, "/ignored"), join("/srv/ada", ".local", "state", "cairn", "install-record.json"));
  assert.equal(installRecordPath(undefined, "/srv/ada"), join("/srv/ada", ".local", "state", "cairn", "install-record.json"));
  assert.throws(() => installRecordPath({ XDG_STATE_HOME: "relative" }, "/srv/ada"), /must be absolute/u);
  assert.throws(() => installRecordPath(undefined, undefined), /must be absolute/u);
});

const windowsOnly = { skip: process.platform === "win32" ? false : "junctions exist only on Windows" };

function scratchReleases(): { localAppData: string; releases: string; root: string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-release-link-")));
  const releases = join(root, "Cairn", "tools", "releases");
  mkdirSync(releases, { recursive: true });
  return { localAppData: root, releases, root };
}

function unpack(releases: string, digit: string): string {
  const folder = join(releases, `cairn-${sha(digit)}`);
  mkdirSync(join(folder, "packages"), { recursive: true });
  writeFileSync(join(folder, "main.mjs"), `// ${digit}\n`);
  return folder;
}

void test("real junctions: flip, read back, resolve through the link and prune with targets intact", windowsOnly, async (context) => {
  const { localAppData, releases, root } = scratchReleases();
  context.after(() => { rmSync(root, { recursive: true, force: true }); });
  const first = unpack(releases, "a"), second = unpack(releases, "b"), third = unpack(releases, "c");
  assert.deepEqual(await flipReleaseLink(releases, first), { previous: undefined, warnings: [] });
  assert.deepEqual(await flipReleaseLink(releases, second), { previous: first, warnings: [] });
  assert.deepEqual(readReleaseLink(releases), { kind: "link", target: second, canonical: true });
  assert.deepEqual(releaseLinkMode({ platform: "win32", role: "host", ownRoot: join(releases, "current"), localAppData }), { kind: "link", releases, release: second });
  assert.equal(realpathSync.native(join(releases, "current", "main.mjs")), join(second, "main.mjs"));
  assert.deepEqual(await flipReleaseLink(releases, first), { previous: second, warnings: [] });
  const decision = releasesToKeep(releases, { linkTarget: first, rollbackTarget: { read: "ok", value: second }, launcherPin: { read: "ok", value: null },
    startedReleases: { read: "ok", value: [] }, previousReleases: { read: "ok", value: [] }, flipHistory: [], oldestLiveStart: { kind: "none" } });
  assert.deepEqual(pruneReleases(releases, decision, nodeReleaseLinkFileSystem), { removed: [`cairn-${sha("c")}`], warnings: [] });
  assert.equal(existsSync(third), false);
  assert.equal(readFileSync(join(first, "main.mjs"), "utf8"), "// a\n");
  assert.equal(existsSync(join(second, "main.mjs")), true);
  assert.deepEqual(readReleaseLink(releases), { kind: "link", target: first, canonical: true });
});

void test("real junctions: a junction inside a pruned release is unlinked, never followed", windowsOnly, async (context) => {
  const { releases, root } = scratchReleases();
  context.after(() => { rmSync(root, { recursive: true, force: true }); });
  const kept = unpack(releases, "a"), pruned = unpack(releases, "c");
  symlinkSync(kept, join(pruned, "packages", "inner"), "junction");
  await flipReleaseLink(releases, kept);
  const decision = releasesToKeep(releases, { linkTarget: kept, rollbackTarget: { read: "ok", value: null }, launcherPin: { read: "ok", value: null },
    startedReleases: { read: "ok", value: [] }, previousReleases: { read: "ok", value: [] }, flipHistory: [], oldestLiveStart: { kind: "none" } });
  assert.deepEqual(pruneReleases(releases, decision), { removed: [`cairn-${sha("c")}`], warnings: [] });
  assert.equal(existsSync(pruned), false);
  assert.equal(readFileSync(join(kept, "main.mjs"), "utf8"), "// a\n");
  assert.equal(existsSync(join(kept, "packages")), true);
});

void test("real junctions: a releases folder that is itself a junction is refused", windowsOnly, (context) => {
  const { localAppData, releases, root } = scratchReleases();
  context.after(() => { rmSync(root, { recursive: true, force: true }); });
  const elsewhere = join(root, "elsewhere");
  const folder = unpack(elsewhere, "a");
  rmSync(releases, { recursive: true });
  symlinkSync(elsewhere, releases, "junction");
  assert.equal(releaseLinkMode({ platform: "win32", role: "host", ownRoot: folder, localAppData }).kind, "refused");
  assert.equal(existsSync(folder), true);
});

void test("the bootstrap refuses to replace a release the host install names, before any download", async (context) => {
  const { selectCheckout } = await import("../../../scripts/bootstrap-checkout.mts");
  const { localAppData, releases, root } = scratchReleases();
  context.after(() => { rmSync(root, { recursive: true, force: true }); });
  const folder = unpack(releases, "a");
  const record = join(root, "state", "cairn", "install-record.json");
  mkdirSync(join(root, "state", "cairn"), { recursive: true });
  const downloads = "https://127.0.0.1:8443", runs: string[][] = [], fetched: string[] = [];
  const runtime = {
    source: root, home: root, tools: join(localAppData, "Cairn", "tools"), node: process.execPath, platform: "win32", say: () => {},
    environment: { HOME: root, LOCALAPPDATA: localAppData, XDG_STATE_HOME: join(root, "state") },
    run: (command: string, argumentsList: string[]) => { runs.push([command, ...argumentsList]); return Promise.resolve({ code: 1, output: "" }); },
    fetch: (url: URL) => { fetched.push(url.href); return Promise.resolve(new Response(null, { status: 404 })); },
  };
  writeFileSync(record, JSON.stringify({ version: 1, releaseRoot: folder }));
  await assert.rejects(selectCheckout(runtime, { ref: sha("a"), setupArguments: [], downloads }), { message: `Cannot replace a release the host install uses: ${folder}` });
  assert.deepEqual([runs, fetched], [[], []]);
  assert.equal(existsSync(join(folder, "main.mjs")), true);
  writeFileSync(record, JSON.stringify({ version: 1, releaseRoot: unpack(releases, "b") }));
  await assert.rejects(selectCheckout(runtime, { ref: sha("a"), setupArguments: [], downloads }), /No Cairn archive for this commit/u);
  assert.equal(fetched.length, 1);
});

const LAUNCHER_WRITTEN = Date.parse("2026-01-02T00:00:00Z");
const psLine = (day: number, command: string) => `  7 Thu Jan  ${day} 00:00:00 2026 ${command}\n`;

/** An upgrade to C from B, with A left over, on real folders; the process list is the given `ps` output. */
function upgraded(context: { after: (cleanup: () => void) => void }) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-upgrade-prune-")));
  context.after(() => { rmSync(root, { recursive: true, force: true }); });
  const tools = join(root, "tools"), releases = join(tools, "releases");
  mkdirSync(releases, { recursive: true });
  const first = unpack(releases, "a"), second = unpack(releases, "b"), third = unpack(releases, "c");
  const run = (processes: string, changes: Partial<UpgradePrune> = {}) => pruneAfterUpgrade({ platform: "linux", environment: { HOME: root }, home: root, tools,
    bin: join(root, "bin"), checkout: third, previous: second, launcher: { writtenAt: LAUNCHER_WRITTEN, names: [] }, listProcesses: () => Promise.resolve(processes), ...changes });
  return { root, releases, first, second, third, run };
}

void test("upgrade prune: a release a process still runs from stays, and a folder with another name stays", async (context) => {
  const { releases, first, run } = upgraded(context);
  const other = join(releases, "cairn-notes");
  mkdirSync(other);
  assert.deepEqual(await run(psLine(1, `node ${join(first, "packages", "mcp", "dist", "server.mjs")}`)), []);
  assert.equal(existsSync(first), true);
  assert.deepEqual(await run(psLine(1, "node unrelated.mjs")), []);
  assert.deepEqual([existsSync(first), existsSync(other)], [false, true]);
});

void test("upgrade prune: a release a file names stays", async (context) => {
  for (const file of [[".claude.json"], [".gemini", "config", "mcp_config.json"]]) {
    const { root, first, run } = upgraded(context);
    mkdirSync(dirname(join(root, ...file)), { recursive: true });
    writeFileSync(join(root, ...file), JSON.stringify({ mcpServers: { "cairn-corpus": { args: [join(first, "server.mjs")], disabled: true } } }));
    assert.deepEqual(await run(psLine(1, "node unrelated.mjs")), []);
    assert.equal(existsSync(first), true, file.join("/"));
  }
});

void test("upgrade prune: a linked folder inside the Codex profile is not read", async (context) => {
  const { root, first, run } = upgraded(context);
  const sessions = join(root, "sessions"), profile = join(root, ".codex", ".cairn-profile");
  mkdirSync(sessions);
  writeFileSync(join(sessions, "rollout.json"), first);
  mkdirSync(join(profile, "homes", "key"), { recursive: true });
  symlinkSync(sessions, join(profile, "homes", "key", "sessions"), "junction");
  symlinkSync(sessions, join(profile, "linked.json"), "junction");
  assert.deepEqual(await run(psLine(1, "node unrelated.mjs")), []);
  assert.equal(existsSync(first), false);
});

void test("upgrade prune: a Cairn launch file outside the install record keeps its release", async (context) => {
  for (const [platform, folder] of [["darwin", ["Library", "LaunchAgents"]], ["linux", [".config", "systemd", "user"]]] as const) {
    const { root, first, second, run } = upgraded(context);
    mkdirSync(join(root, ...folder), { recursive: true });
    writeFileSync(join(root, ...folder, "ai.cairn.old"), first);
    writeFileSync(join(root, ...folder, "unrelated"), second);
    assert.deepEqual(await run(psLine(1, "node unrelated.mjs"), { platform, previous: join(root, "none") }), []);
    assert.deepEqual([existsSync(first), existsSync(second)], [true, false]);
  }
});

void test("upgrade prune: a Mac keeps what its start links and system services name, and everything when a link leads nowhere", { skip: process.platform === "win32" }, async (context) => {
  const { root, releases, first, second, run } = upgraded(context);
  const services = join(root, ".local", "state", "cairn", "services", "cairn.connector"), launchDaemons = join(root, "LaunchDaemons");
  const [running, daemon, unused] = [unpack(releases, "d"), unpack(releases, "e"), unpack(releases, "f")];
  for (const [folder, release] of [["now", first], ["before", running]] as const) {
    mkdirSync(join(services, folder), { recursive: true });
    writeFileSync(join(services, folder, "service.plist"), release);
  }
  mkdirSync(launchDaemons);
  writeFileSync(join(launchDaemons, "cairn.herdr.plist"), daemon);
  const upgrade = () => run(psLine(1, "node unrelated.mjs"), { platform: "darwin", launchDaemons });
  for (const [link, folder] of [["current", "now"], ["confirmed", "before"]] as const) {
    symlinkSync("gone", join(services, link));
    assert.deepEqual(await upgrade(), [`Kept old releases: ${join(services, link)} leads to no service`]);
    assert.equal(existsSync(unused), true);
    rmSync(join(services, link));
    symlinkSync(folder, join(services, link));
  }
  assert.deepEqual(await upgrade(), []);
  assert.deepEqual([first, running, daemon, second, unused].map((release) => existsSync(release)), [true, true, true, true, false]);
});

void test("upgrade prune: what a killed update left half-made neither stops the cleanup nor keeps a release", { skip: process.platform === "win32" }, async (context) => {
  const { root, releases, first, run } = upgraded(context);
  const services = join(root, ".local", "state", "cairn", "services"), leftover = unpack(releases, "f");
  for (const [folder, release] of [["now", first], [".next-killed", leftover]] as const) {
    mkdirSync(join(services, "cairn.connector", folder), { recursive: true });
    writeFileSync(join(services, "cairn.connector", folder, "service.plist"), release);
  }
  symlinkSync("now", join(services, "cairn.connector", "current"));
  symlinkSync("gone", join(services, "cairn.connector", ".link-killed"));
  writeFileSync(join(services, ".DS_Store"), "");
  assert.deepEqual(await run(psLine(1, "node unrelated.mjs"), { platform: "darwin", launchDaemons: join(root, "none") }), []);
  assert.deepEqual([first, leftover].map((release) => existsSync(release)), [true, false]);
});

void test("upgrade prune: an old launcher that names no release deletes nothing", async (context) => {
  const { first, run } = upgraded(context);
  assert.deepEqual(await run(psLine(1, "node unrelated.mjs"), { launcher: { writtenAt: LAUNCHER_WRITTEN, names: undefined } }),
    ["Kept old releases: the old launcher names no release"]);
  assert.equal(existsSync(first), true);
});

void test("upgrade prune: an unreadable process list or file deletes nothing and says one line", async (context) => {
  const { root, first, run } = upgraded(context);
  assert.deepEqual(await run("", { listProcesses: () => Promise.reject(new Error("no ps")) }), ["Kept old releases: no ps"]);
  assert.deepEqual(await run(""), ["Kept old releases: empty process list"]);
  assert.deepEqual(await run("garbled\n"), ["Kept old releases: unexpected process line"]);
  mkdirSync(join(root, ".config", "cairn"), { recursive: true });
  writeFileSync(join(root, ".config", "cairn", "config.json"), "{");
  assert.deepEqual(await run(psLine(1, "node unrelated.mjs")), ["Kept old releases: a file or the process list is not readable"]);
  assert.equal(existsSync(first), true);
});

void test("upgrade prune: a launcher process blocks only when it started before the old launcher was written", async (context) => {
  const { root, first, run } = upgraded(context);
  const launched = `node ${join(root, "bin", "cairn.mjs")} mcp`;
  const blocked = ["Kept old releases: a process from before this upgrade may still use one"];
  assert.deepEqual(await run(psLine(1, launched)), blocked);
  assert.deepEqual(await run(psLine(3, launched), { launcher: { writtenAt: Number.NaN, names: [] } }), blocked);
  const hidden = (started: string | null) => JSON.stringify([{ node: true, command: null, started }]);
  assert.deepEqual(await run(hidden(null), { platform: "win32" }), blocked);
  assert.equal(existsSync(first), true);
  assert.deepEqual(await run(psLine(3, launched)), []);
  assert.equal(existsSync(first), false);
});

void test("upgrade prune: a folder that cannot be deleted is named and the upgrade goes on", async (context) => {
  const { first, run } = upgraded(context);
  const fs = { ...nodeReleaseLinkFileSystem, removeTree: () => { throw new Error("EBUSY"); } };
  assert.deepEqual(await run(psLine(1, "node unrelated.mjs"), { fs }), [`Cannot remove ${first}: EBUSY`]);
});

void test("every home and state variable of this test process points into its scratch home", () => {
  for (const name of isolatedHome.variables) assert.ok(isolatedHome.inside(process.env[name] ?? ""), `${name} is ${String(process.env[name])}`);
});
