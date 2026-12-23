import assert from "node:assert/strict";
import { GITHUB_HOST } from "../packages/contract/src/config.ts";
import { test } from "node:test";
import fc from "fast-check";
import { dispatchReleasePages, publicReleases, publishDeployRelease, releasePublication } from "./deploy-release.mts";

const target = "a".repeat(40);
const rollback = "b".repeat(40);
const previous = "c".repeat(40);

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
  const releases = [{ tag_name: "v0.24.0", target_commitish: previous, draft: false, prerelease: false, body: "Previous" }];
  const refs = new Map([["v0.24.0", previous]]);
  const creates: string[][] = [];
  let tagWrites = 0;
  let refuseRelease = true;
  const command = (args: string[], input?: string): string => {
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
  };
  assert.throws(() => publishDeployRelease(target, rollback, command), /Release service unavailable/u);
  refuseRelease = false;
  assert.equal(publishDeployRelease(target, rollback, command), "v0.24.1");
  assert.equal(publishDeployRelease(target, rollback, command), "v0.24.1");
  assert.equal(tagWrites, 1);
  assert.equal(creates.length, 1);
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

void test("a later deployment publishes past a tag pinned by an interrupted release", () => {
  const tag = "v0.24.2";
  const refs = new Map([["v0.24.0", previous], ["v0.24.1", rollback]]);
  const writes: string[] = [];
  const command = (args: string[]): string => {
    const endpoint = args.at(-1)!;
    if (endpoint.endsWith("releases?per_page=100")) {
      return JSON.stringify([[{ tag_name: "v0.24.0", target_commitish: previous, draft: false, prerelease: false }]]);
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
      writes.push(name);
      return "";
    }
    if (args[0] === "release" && args[1] === "create") {
      writes.push(args[2]!);
      return "";
    }
    if (endpoint.endsWith("/releases/latest")) return tag;
    assert.fail(JSON.stringify(args));
  };
  assert.equal(publishDeployRelease(target, rollback, command), tag);
  assert.deepEqual(writes, [tag, tag]);
  assert.equal(refs.get("v0.24.1"), rollback);
});

void test("an existing release is reused only after GitHub confirms its tag is Latest", () => {
  const tag = "v0.24.1";
  let latest = "v0.24.0";
  const command = (args: string[]): string => {
    const endpoint = args.at(-1)!;
    if (endpoint.endsWith("releases?per_page=100")) {
      return JSON.stringify([[{ tag_name: tag, target_commitish: target, draft: false, prerelease: false }]]);
    }
    if (endpoint.endsWith("/commits/" + tag)) return target;
    if (endpoint.endsWith("/releases/latest")) return latest;
    assert.fail(JSON.stringify(args));
  };
  assert.throws(() => publishDeployRelease(target, rollback, command), /did not confirm/u);
  latest = tag;
  assert.equal(publishDeployRelease(target, rollback, command), tag);
});

const buildRelease = { tag_name: "build-" + previous, target_commitish: previous, draft: false, prerelease: true, body: "" };

void test("the first deploy release publishes with a note that there is nothing to compare with", () => {
  const releases = [buildRelease];
  const command = (args: string[], input?: string): string => {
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
  };
  assert.equal(publishDeployRelease(target, rollback, command), "v0.1.0");
  const body = releases.at(-1)!.body;
  assert.match(body, /nothing to compare with/u);
  assert.doesNotMatch(body, /compare\//u);
  assert.ok(body.includes(target) && body.includes(rollback));
  assert.throws(() => publishDeployRelease(target, rollback, () => { throw new Error("HTTP 502"); }), /HTTP 502/u);
});

void test("an earlier deploy release is the compare baseline and a Build pre-release is not", () => {
  const releases = [buildRelease, { tag_name: "v0.1.0", target_commitish: previous, draft: false, prerelease: false, body: "" }];
  const command = (args: string[], input?: string): string => {
    const endpoint = args.at(-1)!;
    if (endpoint.endsWith("releases?per_page=100")) return JSON.stringify([releases]);
    if (endpoint.endsWith("/commits/v0.1.0")) return previous;
    if (endpoint.endsWith("/compare/" + previous + "..." + target)) return "ahead";
    if (endpoint.includes("/git/matching-refs/tags/v0.1.")) return "[[]]";
    if (endpoint.endsWith("/releases/generate-notes")) {
      assert.ok(args.includes("previous_tag_name=v0.1.0"));
      return "Notes";
    }
    if (endpoint.endsWith("/git/refs")) return "";
    if (args[0] === "release" && args[1] === "create") {
      releases.push({ tag_name: args[2]!, target_commitish: target, draft: false, prerelease: false, body: input! });
      return "";
    }
    if (endpoint.endsWith("/commits/v0.1.1")) return target;
    if (endpoint.endsWith("/releases/latest")) return "v0.1.1";
    assert.fail(JSON.stringify(args));
  };
  assert.equal(publishDeployRelease(target, rollback, command), "v0.1.1");
  assert.match(releases.at(-1)!.body, /compare\/v0\.1\.0\.\.\.v0\.1\.1/u);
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
