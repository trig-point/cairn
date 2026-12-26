#!/usr/bin/env node
import assert from "node:assert/strict";
import test from "node:test";
import { selectBuild } from "../ci/select-install-build.mts";
import { GITHUB_WEB_ORIGIN } from "../packages/contract/src/config-values.ts";

const api = "https://localhost:8443", build = "c".repeat(40);
const json = (value: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(value), { status }));
const assets = [`cairn-${build}.tar.gz`, `cairn-bootstrap-${build}.tar.gz`].flatMap(name => [name, `${name}.sha256`]).map((name, id) => ({ id, name, state: "uploaded", digest: null, created_at: "2026-12-20T00:00:00Z", uploader: { login: "github-actions[bot]" } }));

/** Answers the shared pre-release, commit and compare reads for one complete build on main, and records each request. */
function releases(requests: { url: string; authorization: string | undefined }[]): typeof fetch {
  return (url, init) => {
    requests.push({ url: url as string, authorization: (init?.headers as Record<string, string> | undefined)?.authorization });
    const path = (url as string).slice(`${api}/repos/trig-point/cairn/`.length);
    if (path === "releases/tags/builds") return json({ id: 5, draft: false, prerelease: true, upload_url: "https://localhost/assets{?name,label}" });
    if (path === "releases/5/assets?per_page=100&page=1") return json(assets);
    if (path === "commits?sha=main&per_page=100") return json([{ sha: build }]);
    if (path === `compare/main...${build}`) return json({ status: "behind" });
    return json({}, 404);
  };
}

void test("with no downloads host the newest complete release is selected and its guests download from GitHub Releases", async () => {
  const requests: { url: string; authorization: string | undefined }[] = [];
  const selected = await selectBuild({ DOWNLOADS_HOST: "", GITHUB_API_URL: api, GITHUB_TOKEN: "job-token" }, releases(requests));
  assert.deepEqual(selected, { build, downloads: `${GITHUB_WEB_ORIGIN}/trig-point/cairn/releases/download` });
  assert.deepEqual(requests.map(request => request.authorization), Array(3).fill("Bearer job-token"));
});

void test("a requested build that is not a complete release is refused", async () => {
  await assert.rejects(selectBuild({ REQUESTED_BUILD: "d".repeat(40), GITHUB_API_URL: api }, releases([])), /No published build: d{40} \(no build\)/u);
  await assert.rejects(selectBuild({ REQUESTED_BUILD: "main", GITHUB_API_URL: api }, releases([])), /main is not a full commit SHA/u);
});

void test("with a downloads host the scheduled publisher check names this repository, not the running one", async () => {
  const urls: string[] = [];
  const request: typeof fetch = url => {
    const address = url instanceof URL ? url.href : url as string;
    urls.push(address);
    if (address.includes("/actions/workflows/")) return json({ workflow_runs: [{ head_sha: build, head_branch: "main", event: "push", status: "completed", id: 7, run_attempt: 1 }] });
    if (address.includes("/actions/runs/")) return json({ jobs: [{ name: "publish", status: "completed", conclusion: "success" }] });
    return Promise.resolve(new Response(null, { status: 200 }));
  };
  const environment = { DOWNLOADS_HOST: "localhost", DOWNLOAD_PAGE_HOST: "localhost", GITHUB_EVENT_NAME: "schedule", GITHUB_SHA: build,
    REQUESTED_BUILD: build, GITHUB_API_URL: api, PUBLISHER_TOKEN: "token", GITHUB_REPOSITORY: "example-org/install-ops" };
  assert.deepEqual(await selectBuild(environment, request), { build, downloads: "https://localhost" });
  const publisher = urls.filter(url => url.startsWith(api));
  assert.ok(publisher.length > 0 && publisher.every(url => url.startsWith(`${api}/repos/trig-point/cairn/actions/`)), publisher.join("\n"));
});

void test("on the releases path a slot or a Mac capture must name its build, and a cron run takes the newest release", async () => {
  await assert.rejects(selectBuild({ INSTALL_SLOT: "2026-12-21", GITHUB_API_URL: api }, releases([])), /^Error: Scheduled install requires the workflow revision$/u);
  await assert.rejects(selectBuild({ MAC_CAPTURE: "true", GITHUB_API_URL: api }, releases([])), /^Error: Mac capture requires an explicit published build$/u);
  assert.deepEqual(await selectBuild({ GITHUB_EVENT_NAME: "schedule", GITHUB_API_URL: api }, releases([])), { build, downloads: `${GITHUB_WEB_ORIGIN}/trig-point/cairn/releases/download` });
});
