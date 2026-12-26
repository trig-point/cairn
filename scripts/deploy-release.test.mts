import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { GITHUB_HOST } from "../packages/contract/src/config.ts";
import { test } from "node:test";
import fc from "fast-check";
import { archiveName, bootstrapName, checksumLine } from "./archive-names.mts";
import { dispatchReleasePages, publicReleases, publishDeployRelease, releasePagesOutcome, releasePublication } from "./deploy-release.mts";

const target = "a".repeat(40);
const rollback = "b".repeat(40);
const previous = "c".repeat(40);
const buildRelease = { tag_name: "build-" + previous, target_commitish: previous, draft: false, prerelease: true, body: "" };

const names = [archiveName(target), bootstrapName(target)].flatMap(name => [name, name + ".sha256"]);
const built = (name: string) => name.endsWith(".sha256")
  ? checksumLine(Buffer.from("bytes of " + name.slice(0, -7)), name.slice(0, -7)) : "bytes of " + name;
const uploaded = (name: string, content = built(name)) =>
  ({ name, state: "uploaded", digest: "sha256:" + createHash("sha256").update(content).digest("hex") });

/** Answers the release file calls as GitHub does, and passes every other call to `rest`. */
function withReleaseFiles(rest: (args: string[], input?: string) => string, attached: ReturnType<typeof uploaded>[] = [],
  { build = built, drop = "", alter = "", place = "builds", partial = "", refusal = "release not found" } = {}) {
  const calls: string[][] = [];
  const folders: string[] = [];
  const attach = (paths: string[]) => attached.push(...paths.filter(path => basename(path) !== drop)
    .map(path => uploaded(basename(path), basename(path) === alter ? "altered on the way" : readFileSync(path, "utf8"))));
  const command = (args: string[], input?: string): string => {
    const [first, second] = args;
    if (first === "api" && args.at(-1)!.includes("/releases/tags/")) return JSON.stringify({ assets: attached });
    if (first !== "release") return rest(args, input);
    calls.push(args);
    if (second === "download") {
      if (args[2] !== place && args[2] !== partial) throw new Error(`gh release exited 1: ${refusal}`);
      const folder = args[args.indexOf("--dir") + 1]!;
      folders.push(folder);
      // gh refuses to write over a file.
      for (const name of args[2] === partial ? names.slice(0, 3) : names) writeFileSync(join(folder, name), build(name), { flag: "wx" });
      return "";
    }
    const paths = args.slice(3, args.indexOf("--repo"));
    if (second === "create") rest(args, input);
    assert.ok(paths.every(path => dirname(path) === folders.at(-1)));
    attach(paths);
    return "";
  };
  return { command, attached, calls, folders };
}

/** GitHub with one published release of the target, confirmed as Latest. */
const released = (args: string[]): string => {
  const endpoint = args.at(-1)!;
  if (endpoint.endsWith("releases?per_page=100")) return JSON.stringify([[{ tag_name: "v0.24.1", target_commitish: target, draft: false, prerelease: false }]]);
  if (endpoint.endsWith("/commits/v0.24.1")) return target;
  if (endpoint.endsWith("/releases/latest")) return "v0.24.1";
  assert.fail(JSON.stringify(args));
};

void test("a retried release gets only its missing installer files and keeps a different one", () => {
  const partial = withReleaseFiles(released, [uploaded(names[0]!), uploaded(names[1]!)]);
  assert.equal(publishDeployRelease(target, rollback, partial.command), "v0.24.1");
  const uploads = partial.calls.filter(args => args[1] === "upload");
  assert.deepEqual(uploads.map(args => args.slice(3, args.indexOf("--repo")).map(path => basename(path))), [names.slice(2)]);
  assert.ok(!uploads[0]!.includes("--clobber"));
  assert.equal(publishDeployRelease(target, rollback, partial.command), "v0.24.1");
  assert.equal(partial.calls.filter(args => args[1] === "upload").length, 1);

  for (const wrong of [uploaded(names[2]!, "other bytes"), { ...uploaded(names[2]!), state: "starter" }]) {
    const different = withReleaseFiles(released, [wrong]);
    assert.throws(() => publishDeployRelease(target, rollback, different.command), new RegExp(`different or unfinished ${names[2]} .*Delete this file from the release, then run the deploy again with --publish-only$`, "u"));
    assert.deepEqual(different.calls.map(args => args[1]), ["download"]);
  }
  assert.ok(partial.folders.every(folder => !existsSync(folder)));
});

void test("a real release takes its files from the shared pre-release first", () => {
  const shared = withReleaseFiles(released);
  assert.equal(publishDeployRelease(target, rollback, shared.command), "v0.24.1");
  assert.deepEqual(shared.calls.filter(args => args[1] === "download").map(args => args[2]), ["builds"]);
  assert.deepEqual(shared.attached.map(asset => asset.name), names);
});

void test("a build that is not in the shared pre-release comes from its own release, and only then", () => {
  const own = `build-${target}`;
  for (const refusal of ["release not found", "no assets match the file pattern", "no assets to download"]) {
    const older = withReleaseFiles(released, [], { place: own, refusal });
    assert.equal(publishDeployRelease(target, rollback, older.command), "v0.24.1");
    assert.deepEqual(older.calls.filter(args => args[1] === "download").map(args => args[2]), ["builds", own]);
    assert.deepEqual(older.attached.map(asset => asset.name), names);
  }
  const unreadable = withReleaseFiles(released, [], { place: own, refusal: "HTTP 502" });
  assert.throws(() => publishDeployRelease(target, rollback, unreadable.command), /HTTP 502/u);
  assert.deepEqual(unreadable.calls.map(args => args[2]), ["builds"]);
  const gone = withReleaseFiles(released, [], { place: "none" });
  assert.throws(() => publishDeployRelease(target, rollback, gone.command), new RegExp(`Build ${target} is in none of these releases: builds, ${own}$`, "u"));
});

void test("a build with three of its four files in the shared pre-release comes whole from its own release", () => {
  const own = `build-${target}`;
  const older = withReleaseFiles(released, [], { place: own, partial: "builds" });
  assert.equal(publishDeployRelease(target, rollback, older.command), "v0.24.1");
  assert.deepEqual(older.calls.filter(args => args[1] === "download").map(args => args[2]), ["builds", own]);
  assert.deepEqual(older.attached.map(asset => asset.name), names);
  const torn = withReleaseFiles(released, [], { place: "none", partial: "builds" });
  assert.throws(() => publishDeployRelease(target, rollback, torn.command), /is in none of these releases/u);
});

void test("a release is never reported with a missing or unchecked installer file", () => {
  const short = withReleaseFiles(released, [], { drop: names[3]! });
  assert.throws(() => publishDeployRelease(target, rollback, short.command), new RegExp("is missing " + names[3]!.replaceAll(".", "\\.") + "$", "u"));
  const altered = withReleaseFiles(released, [], { alter: names[3]! });
  assert.throws(() => publishDeployRelease(target, rollback, altered.command), new RegExp("different or unfinished " + names[3], "u"));
  const corrupt = withReleaseFiles(released, [], { build: name => name === names[2] ? "torn" : built(name) });
  assert.throws(() => publishDeployRelease(target, rollback, corrupt.command), /does not match its checksum file/u);
  assert.deepEqual(corrupt.calls.map(args => args[1]), ["download"]);
  assert.ok([...short.folders, ...corrupt.folders].every(folder => !existsSync(folder)));
});

void test("stable tags sort by numeric SemVer precedence across release pages", () => {
  const component = fc.integer({ min: 0, max: 999 });
  fc.assert(fc.property(fc.array(fc.tuple(component, component, component)), versions => {
    const examples = versions.map(([major, minor, patch]) => ({
      tag_name: "v" + major + "." + minor + "." + patch,
      rank: major * 1_000_000 + minor * 1_000 + patch,
      draft: false, prerelease: false, body: "", target_commitish: previous,
    }));
    const pages = [examples.slice(0, 2), [
      { tag_name: "v9999.0.0", draft: true, prerelease: false },
      { tag_name: "v9998.0.0", draft: false, prerelease: true },
      { tag_name: "deploy-9999", draft: false, prerelease: false },
      ...examples.slice(2),
    ]];
    assert.deepEqual(publicReleases(() => JSON.stringify(pages)).map(release => release.tag_name),
      examples.sort((left, right) => right.rank - left.rank).map(release => release.tag_name));
  }));
});

void test("a verified target gets one Latest patch release with grouped notes and a pinned rollback", () => {
  const releases = [buildRelease, { tag_name: "v0.24.0", target_commitish: previous, draft: false, prerelease: false, body: "Previous" }];
  const refs = new Map([["v0.24.0", previous]]);
  const creates: string[][] = [];
  let tagWrites = 0;
  let refuseRelease = true;
  const { command, attached } = withReleaseFiles((args, input) => {
    const endpoint = args.at(-1)!;
    if (endpoint.endsWith("releases?per_page=100")) return JSON.stringify([releases]);
    if (endpoint.includes("/commits/")) return refs.get(endpoint.split("/").at(-1)!) ?? "";
    if (/\/git\/matching-refs\/tags\/v0\.24\.(?:1)?$/u.test(endpoint)) {
      return JSON.stringify([refs.has("v0.24.1") ? [{ ref: "refs/tags/v0.24.1", object: { sha: target, type: "commit" } }] : []]);
    }
    if (endpoint.endsWith("/git/refs")) { tagWrites += 1; refs.set("v0.24.1", target); return ""; }
    if (endpoint.includes("/compare/")) return "ahead";
    if (endpoint.endsWith("/releases/generate-notes")) return ["## What's Changed",
      `* Fix Windows install in https://${GITHUB_HOST}/trig-point/cairn/pull/1`,
      `* Fix Web terminal in https://${GITHUB_HOST}/trig-point/cairn/pull/2`].join("\n");
    if (endpoint.endsWith("/releases/latest")) return "v0.24.1";
    if (args[0] === "release" && args[1] === "create") {
      if (refuseRelease) throw new Error("Release service unavailable");
      creates.push(args);
      releases.push({ tag_name: args[2]!, target_commitish: target, draft: false, prerelease: false, body: input! });
      return "";
    }
    assert.fail(JSON.stringify(args));
  });
  assert.throws(() => publishDeployRelease(target, rollback, command, "0.24.0"), /Release service unavailable/u);
  refuseRelease = false;
  assert.equal(publishDeployRelease(target, rollback, command, "0.24.0"), "v0.24.1");
  assert.equal(publishDeployRelease(target, rollback, command, "0.24.0"), "v0.24.1");
  assert.equal(tagWrites, 1);
  assert.equal(creates.length, 1);
  assert.deepEqual(attached.map(asset => asset.name), names);
  assert.ok(creates[0]!.includes("--latest"));
  assert.ok(creates[0]!.includes("--verify-tag"));
  assert.ok(!creates[0]!.includes("--prerelease"));
  const body = releases.at(-1)!.body;
  assert.match(body, /compare\/v0\.24\.0\.\.\.v0\.24\.1/u);
  assert.ok(body.includes(rollback));
  assert.match(body, /### Install and deploy\n\* Fix Windows install/u);
  assert.match(body, /### Web and terminal\n\* Fix Web terminal/u);
});

void test("failed, rolled-back and dry deploys skip publication and a publish error stays in the receipt", async () => {
  for (const [mode, exitCode, outcome] of [["dry", 0, "DRY"], ["run", 1, "FAILED"], ["run", 1, "ROLLED-BACK"], ["run", 1, "DONE"]] as const) {
    assert.equal(await releasePublication(mode, exitCode, outcome, () => assert.fail("started publication")), undefined);
  }
  assert.deepEqual(await releasePublication("run", 0, "DONE", () => Promise.reject(new Error("Pages refused"))), { error: "Pages refused" });
  assert.deepEqual(await releasePublication("run", 0, "DONE", () => "v0.24.1"), { tag: "v0.24.1" });
});

/** Publishes with one earlier release, or none, and the given tags already there. Returns what was written. */
function publishedWith(latest: string | undefined, packageVersion: string | undefined, pinned: [string, string][]) {
  const refs = new Map([...latest === undefined ? [] : [[latest, previous] as const], ...pinned]);
  const writes: string[] = [];
  let published = latest;
  const { command } = withReleaseFiles(args => {
    const endpoint = args.at(-1)!;
    if (endpoint.endsWith("releases?per_page=100")) {
      return JSON.stringify([latest === undefined ? [] : [{ tag_name: latest, target_commitish: previous, draft: false, prerelease: false }]]);
    }
    if (endpoint.includes("/git/matching-refs/tags/")) {
      const prefix = endpoint.split("/").at(-1)!;
      return JSON.stringify([[...refs].filter(([name]) => name.startsWith(prefix))
        .map(([name, sha]) => ({ ref: "refs/tags/" + name, object: { type: "commit", sha } }))]);
    }
    if (endpoint.includes("/commits/")) return refs.get(endpoint.split("/").at(-1)!) ?? "";
    if (endpoint.includes("/compare/")) return "ahead";
    if (endpoint.endsWith("/releases/generate-notes")) return "Notes";
    if (endpoint.endsWith("/git/refs")) {
      const name = args.find(argument => argument.startsWith("ref=refs/tags/"))!.slice("ref=refs/tags/".length);
      assert.equal(refs.has(name), false, "an existing ref must be preserved");
      refs.set(name, target);
      writes.push("tag " + name);
      return "";
    }
    if (args[0] === "release" && args[1] === "create") {
      published = args[2]!;
      writes.push("release " + published);
      return "";
    }
    if (endpoint.endsWith("/releases/latest")) return published!;
    assert.fail(JSON.stringify(args));
  });
  return { tag: publishDeployRelease(target, rollback, command, packageVersion), writes, refs };
}

void test("a later deployment publishes past a tag pinned by an interrupted release", () => {
  const { tag, writes, refs } = publishedWith("v0.24.0", "0.24.0", [["v0.24.1", rollback]]);
  assert.equal(tag, "v0.24.2");
  assert.deepEqual(writes, ["tag v0.24.2", "release v0.24.2"]);
  assert.equal(refs.get("v0.24.1"), rollback);
});

void test("the next release number starts at the higher of the latest release and the package version", () => {
  const rows: [string | undefined, string, [string, string][], string][] = [
    ["v0.1.6", "0.26.0", [], "v0.26.0"],
    ["v0.9.0", "0.26.0", [], "v0.26.0"],
    ["v0.26.0", "0.26.0", [], "v0.26.1"],
    ["v0.26.3", "0.26.0", [], "v0.26.4"],
    ["v0.26.3", "1.0.0", [], "v1.0.0"],
    [undefined, "0.26.0", [], "v0.26.0"],
    ["v0.1.6", "0.26.0", [["v0.26.0", rollback]], "v0.26.1"],
  ];
  for (const [latest, version, pinned, expected] of rows) {
    const { tag, writes } = publishedWith(latest, version, pinned);
    assert.deepEqual([tag, writes], [expected, ["tag " + expected, "release " + expected]], `${latest} and ${version}`);
  }
  const reused = publishedWith("v0.1.6", "0.26.0", [["v0.26.0", target]]);
  assert.deepEqual([reused.tag, reused.writes], ["v0.26.0", ["release v0.26.0"]], "a tag on this commit is not written again");
  assert.throws(() => publishedWith("v0.1.6", "0.26", []), /not X\.Y\.Z: 0\.26/u);
  const root = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
  assert.equal(publishedWith(undefined, undefined, []).tag, "v" + root);
});

void test("an existing release is reused only after GitHub confirms its tag is Latest", () => {
  const tag = "v0.24.1";
  let latest = "v0.24.0";
  const { command } = withReleaseFiles(args => {
    const endpoint = args.at(-1)!;
    if (endpoint.endsWith("releases?per_page=100")) {
      return JSON.stringify([[{ tag_name: tag, target_commitish: target, draft: false, prerelease: false }]]);
    }
    if (endpoint.endsWith("/commits/" + tag)) return target;
    if (endpoint.endsWith("/releases/latest")) return latest;
    assert.fail(JSON.stringify(args));
  });
  assert.throws(() => publishDeployRelease(target, rollback, command), /did not confirm/u);
  latest = tag;
  assert.equal(publishDeployRelease(target, rollback, command), tag);
});

void test("the first deploy release publishes with a note that there is nothing to compare with", () => {
  const releases = [buildRelease];
  const { command } = withReleaseFiles((args, input) => {
    const endpoint = args.at(-1)!;
    if (endpoint.endsWith("releases?per_page=100")) return JSON.stringify([releases]);
    if (endpoint.includes("/git/matching-refs/tags/v0.1.")) return "[[]]";
    if (endpoint.endsWith("/git/refs")) return "";
    if (args[0] === "release" && args[1] === "create") {
      releases.push({ tag_name: args[2]!, target_commitish: target, draft: false, prerelease: false, body: input! });
      return "";
    }
    if (endpoint.endsWith("/commits/v0.1.0")) return target;
    if (endpoint.endsWith("/releases/latest")) return "v0.1.0";
    assert.fail(JSON.stringify(args));
  });
  const unreadable = (args: string[], input?: string): string => {
    if (args.at(-1)!.endsWith("releases?per_page=100")) throw new Error("HTTP 502");
    return command(args, input);
  };
  assert.throws(() => publishDeployRelease(target, rollback, unreadable, "0.1.0"), /HTTP 502/u);
  assert.equal(publishDeployRelease(target, rollback, command, "0.1.0"), "v0.1.0");
  const body = releases.at(-1)!.body;
  assert.match(body, /nothing to compare with/u);
  assert.doesNotMatch(body, /compare\//u);
  assert.ok(body.includes(target) && body.includes(rollback));
});

void test("Pages dispatch requests and requires the exact workflow run ID", () => {
  const tag = "v0.24.1";
  const reply = (output: string) => (args: string[], input?: string): string => {
    assert.deepEqual(args, ["api", "--method", "POST", "--input", "-", "repos/trig-point/cairn/actions/workflows/build-archive.yml/dispatches"]);
    assert.deepEqual(JSON.parse(input!), { ref: "main", inputs: { "release-tag": tag }, return_run_details: true });
    return output;
  };
  assert.equal(dispatchReleasePages(tag, reply('{"workflow_run_id":12345}')), "12345");
  assert.throws(() => dispatchReleasePages(tag, reply("")), /did not return the Pages workflow run/u);
  assert.throws(() => dispatchReleasePages(tag, reply('{"workflow_run_id":0}')), /did not return the Pages workflow run/u);
});

const pagesRun = (conclusion: string, page?: string) =>
  JSON.stringify({ conclusion, jobs: page === undefined ? [] : [{ name: "page", conclusion: page }] });
for (const [name, view, expected] of [
  ["a successful page job publishes the downloads page", pagesRun("success", "success"), "published"],
  ["a skipped page job means public downloads are off", pagesRun("skipped", "skipped"), "off"],
  ["a failed page job fails the publication", pagesRun("failure", "failure"), "failed"],
  ["a cancelled run fails the publication", pagesRun("cancelled", "skipped"), "failed"],
  ["a run without a page job fails the publication", pagesRun("success"), "failed"],
  ["an unreadable run answer fails the publication", "", "failed"],
] as const) {
  void test(name, () => {
    if (expected === "failed") assert.throws(() => releasePagesOutcome("7", view), /did not pass in workflow 7$/u);
    else assert.equal(releasePagesOutcome("7", view), expected);
  });
}
