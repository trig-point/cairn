import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findInstallRun, findSlotCommits, readCi, readInstallEvidence, readProofRuns, readPublisherListing, buildRepository, runRepository } from "../ci/install-watch-evidence.mts";
import { BACKUP_GITHUB_HTTPS_ORIGIN } from "../packages/contract/src/config.ts";
import { buildPublication, isProofWritten, newestBuildsLimit, runInstallTick, runWatcherEntry, unpublishedBuildFile, watchInstallSlot, type Watcher } from "../ci/install-watcher.mts";
import { confirmedAbsent, outside } from "../ci/outside-read.mts";
import { publisherState } from "../packages/journeys/support/install-build.mts";
import { RELEASE_ASSET_HOSTS } from "../packages/journeys/support/install-download.mts";
import { RELEASE_DOWNLOADS } from "./archive-names.mts";
import type { InstallPlatform } from "../packages/journeys/support/install-stage-receipts.mts";
const build = "b".repeat(40), run = { id: "42", harness: "a".repeat(40) };
const unavailable = () => Promise.reject(new Error("HTTP 429"));
const peer = (extra: Partial<Watcher> = {}): Watcher => ({ head: start => Promise.resolve(new Date(start).toISOString().endsWith("T07:00:00.000Z") ? build : run.harness),
  earlier: () => Promise.resolve([]), published: () => Promise.resolve(true), findRun: () => Promise.resolve(confirmedAbsent), dispatch: () => Promise.resolve(undefined), readRun: unavailable,
  nightCi: () => Promise.resolve(() => Promise.resolve({ state: "passed" })), buildCi: () => Promise.resolve({ state: "passed" }),
  proofWritten: () => Promise.resolve(false), proofRuns: () => Promise.resolve({ open: true, started: 1 }),
  updatePassed: () => Promise.resolve(false), startProof: () => assert.fail("Proof started"), ...extra });
const installs = (outcomes: Partial<Record<InstallPlatform, "passed" | "failed">> = {}): Partial<Watcher> => ({ findRun: () => Promise.resolve(run), readRun: () => Promise.resolve(platform =>
  Promise.resolve({ kind: "found", value: outcomes[platform] === "failed" ? { outcome: "failed", stage: "health" } : { outcome: "passed" } })) });
async function slot(work: (tick: (time: string, io: Watcher) => ReturnType<typeof watchInstallSlot>, path: string, directory: string) => Promise<void>, date = "2026-11-26") {
  const directory = await mkdtemp(join(tmpdir(), "install-watch-test-"));
  try { await work((time, io) => watchInstallSlot(directory, io, () => Date.parse(`${date}T${time.length === 5 ? `${time}:00` : time}Z`)), join(directory, `${date}.json`), directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}
void test("pin and deadline outcomes distinguish absence from unavailable evidence", async () => {
  const published = async () => (await publisherState(build, { repository: buildRepository, apiUrl: "http://127.0.0.1", downloads: RELEASE_DOWNLOADS },
    AbortSignal.abort(), fetch, endpoint => readPublisherListing(args => Promise.resolve(JSON.stringify(args.at(-1)?.includes("/jobs?")
      ? [{ total_count: 0, jobs: [] }] : [{ total_count: 1, workflow_runs: [
        { id: 42, status: "invalid", head_sha: build, head_branch: "main", event: "push", run_attempt: 1 },
      ] }])), endpoint, Infinity))) === "verified";
  for (const [date, before, deadline, reads, cause] of [
    ["2026-03-08", "06:59", "07:30", { published: () => Promise.resolve(false) }, "BUILD_UNPUBLISHED"],
    ["2026-03-08", "06:59", "07:30", { published: unavailable }, "EVIDENCE_UNAVAILABLE"],
    ["2026-03-08", "06:59", "07:30", { published }, "EVIDENCE_UNAVAILABLE"],
    ["2026-11-01", "06:00", "07:45", { findRun: unavailable }, "EVIDENCE_UNAVAILABLE"],
    ["2026-11-26", "06:59", "10:00", { findRun: () => Promise.resolve(run) }, "EVIDENCE_UNAVAILABLE"],
    ["2026-11-26", "06:59", "07:30", { head: unavailable }, "SLOT_PIN_MISSING"],
  ] as const) await slot(async tick => {
    const io = peer({ ...reads, dispatch: () => assert.fail("Dispatch without confirmed absence") });
    assert.deepEqual([await tick(before, io), (await tick("07:00", io))?.results], [undefined, {}]);
    assert.partialDeepStrictEqual((await tick(deadline, io))?.results.macos, { alert: "queued", cause });
  }, date);
  for (const time of ["07:00:59", "07:01:00", "07:29:59", "07:30:00"]) await slot(async tick => {
    const saved = await tick(time, peer());
    assert.equal(saved?.build ?? saved?.results.macos?.cause, time === "07:30:00" ? "SLOT_PIN_MISSING" : build, time);
  });
});
void test("the downloads base picks the build-archive job that proves publication", async () => {
  const host = "https://localhost/downloads", deadline = Date.parse("2026-11-26T07:30:00Z");
  const onTime = "2026-11-26T07:00:00Z", afterDeadline = "2026-11-26T07:31:00Z";
  for (const [name, downloads, conclusion, completed, expected] of [
    ["Releases base", RELEASE_DOWNLOADS, "success", onTime, "verified"],
    ["Releases base with a trailing slash", `${RELEASE_DOWNLOADS}/`, "success", onTime, "verified"],
    ["downloads host", host, "success", onTime, "unavailable"],
    ["failed release", RELEASE_DOWNLOADS, "failure", onTime, "unavailable"],
    ["late release", RELEASE_DOWNLOADS, "success", afterDeadline, "unavailable"],
    ["unreadable release time", RELEASE_DOWNLOADS, "success", null, "PUBLISHER_INVALID"],
  ] as const) {
    const command = (args: string[]) => Promise.resolve(JSON.stringify(args.at(-1)?.includes("/jobs?")
      ? [{ total_count: 2, jobs: [{ id: 1, name: "release", status: "completed", conclusion, completed_at: completed },
        { id: 2, name: "publish", status: "completed", conclusion: "skipped", completed_at: onTime }] }]
      : [{ total_count: 1, workflow_runs: [{ id: 42, status: "completed", head_sha: build, head_branch: "main", event: "push", run_attempt: 1 }] }]));
    const state = await publisherState(build, { repository: buildRepository, apiUrl: "http://127.0.0.1", downloads },
      AbortSignal.abort(), fetch, endpoint => readPublisherListing(command, endpoint, deadline)).catch((error: unknown) => (error as Error).message);
    assert.equal(state, expected, name);
  }
});
void test("a slot keeps one dispatch claim after any reply", async () => {
  for (const reply of [undefined, 408, 403, 500, "lost"] as const) await slot(async (tick, path) => {
    let calls = 0;
    const io = peer({ dispatch: async () => {
      if (await readFile(path.replace(/\.json$/u, ".intent"), "utf8") === "") calls++;
      return reply === "lost" ? Promise.reject(new Error("reply lost")) : reply;
    } });
    for (const time of ["07:00", "07:01", "07:40"]) await tick(time, io).catch(() => undefined);
    const result = (await tick("07:45", io))?.results.macos;
    assert.deepEqual([calls, result?.cause, result?.errorCode], [1, "RUN_MISSING", reply === 403 ? "DISPATCH_REFUSED" : undefined]);
  });
});
void test("complete pages and validated evidence determine the first run and last stage", async () => {
  const row = { id: 42, head_sha: run.harness, run_number: 6, display_title: "Install runs 2026-11-26",
    head_branch: "main", event: "workflow_dispatch", created_at: "2026-11-26T06:59:00Z" };
  for (const [total_count, date, expected] of [[2, "2026-11-26", { kind: "found", value: run }],
    [3, "2026-11-26", { kind: "unknown", code: "EVIDENCE_UNAVAILABLE" }], [2, "2026-11-27", { kind: "absent" }]] as const) {
    const command = () => Promise.resolve(JSON.stringify([{ total_count, workflow_runs: [{ ...row, id: 43, run_number: 7 }] }, { total_count, workflow_runs: [row] }]));
    assert.deepEqual(await outside(() => findInstallRun(command, date, Infinity)), expected);
  }
  const identity = { run: "42", attempt: "1", platform: "macos", build, outcome: "passed" };
  const artifacts = [{ name: "install-check-result-42-1-macos", created: 100 }, ...["setup", "health", "product-uninstall"]
    .map((stage, index) => ({ name: `install-stage-receipts-42-1-macos-${stage}`, created: [90, 80, 101][index]! }))];
  for (const check of ["desktop-session", "bad code", "HTTP 429", "no match"]) {
    const download = async (_name: string, file: string) => file === "install-result.json"
      ? check === "HTTP 429" ? unavailable() : { ...identity, harness: run.harness, outcome: "not tested", stage: "machine-ready", check }
      : { ...identity, image: "image", instance: "guest", stage: file.slice(0, -5) };
    assert.deepEqual(await readInstallEvidence(download, run, check === "no match" ? [] : artifacts, "macos", build, 100, true), check === "desktop-session"
      ? { kind: "found", value: { outcome: "not tested", stage: "machine-ready", check } } : check === "no match" ? { kind: "absent" } : { kind: "unknown", code: "EVIDENCE_UNAVAILABLE", lastStage: "health" });
  }
});
void test("Install alerts survive delivery failure and recover once per platform", () => slot(async (_tick, path, directory) => {
  const messages: Parameters<NonNullable<Watcher["sendAlert"]>>[0][] = [];
  let accepts = false;
  const sendAlert: Watcher["sendAlert"] = message => { messages.push(message); return Promise.resolve(accepts); };
  const night = (day: number, failed: boolean) => watchInstallSlot(directory, peer({
    sendAlert, findRun: () => Promise.resolve(run), readRun: () => Promise.resolve(platform => Promise.resolve({ kind: "found",
      value: failed && platform === "windows" ? { outcome: "failed", stage: "setup", errorCode: "ACCESS_INSTALL_FAILED" } : { outcome: "passed" } })),
  }), () => Date.UTC(2026, 10, day, 7));
  await night(25, false);
  assert.deepEqual(messages, []);
  await assert.rejects(night(26, true), { message: "WATCH_ALERTS_NOT_SENT" });
  const persisted: unknown = JSON.parse(await readFile(path, "utf8"));
  assert.partialDeepStrictEqual(persisted, { results: { windows: { alert: "not sent" } } });
  await assert.rejects(night(26, true), { message: "WATCH_ALERTS_NOT_SENT" });
  accepts = true;
  await night(27, true);
  await night(27, true);
  await night(28, false);
  await night(28, false);
  await night(29, false);
  const click = `${BACKUP_GITHUB_HTTPS_ORIGIN}/${runRepository}/actions/runs/${run.id}`;
  const failure = { title: "Windows Install, 2026-11-26", message: "Failed at setup (installer error)", click };
  assert.deepEqual(messages, [failure, failure, failure, { ...failure, title: "Windows Install, 2026-11-27" },
    { title: "Windows Install, 2026-11-28", message: "Install check recovered", click }]);
}));

void test("Install alerts name missing proof and link to the workflow", async () => {
  for (const [published, message] of [[true, "Missing before the run (dispatch refused)"],
    [false, "Not tested before the run (build unpublished)"]] as const) await slot(async tick => {
    const messages: Parameters<NonNullable<Watcher["sendAlert"]>>[0][] = [];
    const io = peer({ published: () => Promise.resolve(published), dispatch: () => Promise.resolve(403),
      sendAlert: payload => { messages.push(payload); return Promise.resolve(true); } });
    for (const time of ["07:00", "07:45", "07:46"]) await tick(time, io);
    assert.deepEqual(messages, ["macOS", "Windows"].map(platform => ({
      title: `${platform} Install, 2026-11-26`, message,
      click: `${BACKUP_GITHUB_HTTPS_ORIGIN}/${runRepository}/actions/workflows/install-runs.yml`,
    })));
  });
});

const priorSlot = (directory: string, date: string, results: NonNullable<Awaited<ReturnType<typeof watchInstallSlot>>>["results"], mode = 0o600) =>
  writeFile(join(directory, `${date}.json`), JSON.stringify({ date, build, published: true, run, results }), { mode });

void test("bad Install slots are reported once and readable slots still finish", { skip: process.platform === "win32" }, async () => {
  const older = "2026-11-25", current = "2026-11-26", queued = "2026-11-24";
  for (const bad of [[current], [older], [older, current]]) await slot(async (_tick, _path, directory) => {
    const reports: string[] = [], messages: string[] = [];
    const failure = { outcome: "failed", stage: "setup" } as const;
    await priorSlot(directory, queued, { windows: { ...failure, alert: "queued" } });
    for (const date of bad) await priorSlot(directory, date, {}, 0o644);
    const io = peer({ sendAlert: payload => { messages.push(payload.title); return Promise.resolve(true); },
      findRun: () => Promise.resolve(run), readRun: () => Promise.resolve(platform =>
        Promise.resolve({ kind: "found", value: platform === "macos" ? { outcome: "passed" } : failure })) });
    const exit = await runInstallTick(directory, io, () => Date.UTC(2026, 10, 26, 7), diagnostic => reports.push(diagnostic));
    const readable = bad.includes(current) ? [queued] : [queued, current];
    assert.deepEqual(messages, readable.map(date => `Windows Install, ${date}`), bad.join(", "));
    for (const date of readable) {
      const saved: unknown = JSON.parse(await readFile(join(directory, `${date}.json`), "utf8"));
      assert.partialDeepStrictEqual(saved, { results: { windows: { ...failure, alert: "delivered" },
        ...(date === current && { macos: { outcome: "passed" } }) } });
    }
    assert.deepEqual(reports.sort(), bad.map(date => `SLOT_STATE_INVALID ${date}.json`));
    assert.equal(exit, 1);
  });
});

void test("a lost dispatch reply survives an alert delivery failure", () => slot(async (tick, _path, directory) => {
  await priorSlot(directory, "2026-11-25", { windows: { outcome: "failed", stage: "setup", alert: "queued" } });
  const io = peer({ sendAlert: () => Promise.resolve(false), dispatch: () => Promise.reject(new Error("DISPATCH_UNCONFIRMED")) });
  await assert.rejects(tick("07:00", io), { name: "AggregateError", errors: [
    new Error("DISPATCH_UNCONFIRMED"), new Error("WATCH_ALERTS_NOT_SENT"),
  ] });
}));

void test("a newer failure supersedes an unsent Install recovery", () => slot(async (tick, _path, directory) => {
  const messages: string[] = [];
  await priorSlot(directory, "2026-11-25", { windows: { outcome: "passed", alert: "not sent" } });
  await priorSlot(directory, "2026-11-26", { windows: { outcome: "failed", stage: "setup", alert: "delivered" } });
  const io = peer({ sendAlert: payload => { messages.push(payload.message); return Promise.resolve(true); } });
  await tick("07:00", io);
  await tick("07:01", io);
  assert.deepEqual(messages, []);
  const recovery: unknown = JSON.parse(await readFile(join(directory, "2026-11-25.json"), "utf8"));
  assert.deepEqual(recovery, { date: "2026-11-25", build, published: true, run, results: { windows: { outcome: "passed" } } });
}));

void test("unsafe state stays untouched", { skip: process.platform === "win32" }, async () => {
  for (const { mode, results } of [{ mode: 0o600, results: { macos: {}, windows: { outcome: "failed" } } }, { mode: 0o644, results: {} }, { mode: 0o600, results: { macos: { outcome: "passed" }, windows: { outcome: "passed" } } }]) await slot(async (tick, path) => {
    const original = JSON.stringify({ date: "2026-11-26", build, published: false, results });
    await writeFile(path, original, { mode });
    await assert.rejects(tick("07:00", peer()), /SLOT_STATE_INVALID/u);
    assert.equal(await readFile(path, "utf8"), original);
  });
});

void test("the slot build stays on trig-point/cairn while Install runs come from the configured install repository", async () => {
  const saved = process.env.CAIRN_INSTALL_REPOSITORY;
  process.env.CAIRN_INSTALL_REPOSITORY = "example-org/install-ops";
  try {
    // The run repository is read when the module loads, so this case loads its own copy.
    const url = new URL("../ci/install-watch-evidence.mts", import.meta.url);
    url.search = "?repository=configured";
    const configured = await import(url.href) as typeof import("../ci/install-watch-evidence.mts");
    const paths: string[] = [];
    const command = (args: string[]) => {
      const path = args.find(arg => arg.startsWith("repos/"))!;
      paths.push(path.split("?")[0]!);
      return Promise.resolve(path.includes("/commits?") ? `${build}\t2026-11-26T06:00:00Z\n` : JSON.stringify([{ total_count: 0, workflow_runs: [] }]));
    };
    assert.equal(await configured.findSlotBuild(command, Date.parse("2026-11-26T07:00:00Z")), build);
    await configured.findInstallRun(command, "2026-11-26", Infinity);
    assert.deepEqual(paths, ["repos/trig-point/cairn/commits", "repos/example-org/install-ops/actions/workflows/install-runs.yml/runs"]);
  } finally {
    if (saved === undefined) delete process.env.CAIRN_INSTALL_REPOSITORY;
    else process.env.CAIRN_INSTALL_REPOSITORY = saved;
  }
});

void test("the watcher's build check follows one release redirect to a GitHub asset host and refuses any other", async () => {
  const build = "b".repeat(40), host = "https://localhost/downloads";
  const files = [`cairn-${build}.tar.gz`, `cairn-bootstrap-${build}.tar.gz`].flatMap(name => [name, `${name}.sha256`]);
  const shared = files.map(name => `builds/${name}`), own = files.map(name => `build-${build}/${name}`);
  const asset = `https://${RELEASE_ASSET_HOSTS[0]!}/signed`;
  const reply = (status: number, location?: string) => new Response(null, { status, headers: location ? { location } : {} });
  const check = async (downloads: string, answer: (url: string) => Response) => {
    const asked: string[] = [];
    const outcome = await unpublishedBuildFile(downloads, build, new AbortController().signal, "n1", input => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      asked.push(url);
      return Promise.resolve(answer(url));
    }).then(resolved => ({ resolved }), (error: unknown) => ({ rejected: (error as Error).message }));
    return { ...outcome, asked };
  };
  const toAsset = (url: string) => url === asset ? reply(200) : reply(302, asset);
  assert.deepEqual(await check(RELEASE_DOWNLOADS, toAsset), { resolved: "", asked: shared.flatMap(key => [`${RELEASE_DOWNLOADS}/${key}`, asset]) });
  assert.deepEqual(await check(RELEASE_DOWNLOADS, () => reply(404)), { resolved: `Install build is not published: ${RELEASE_DOWNLOADS}/${shared[0]} (HTTP 404)`,
    asked: [`${RELEASE_DOWNLOADS}/${shared[0]}`] });
  // A 404 is a build not published yet; any other status is unreadable evidence, so it rejects.
  assert.deepEqual(await check(host, () => reply(404)),
    { resolved: `Install build is not published: ${host}/${own[0]} (HTTP 404)`, asked: [`${host}/${own[0]}?verify=n1`] });
  assert.deepEqual(await check(host, () => reply(500)),
    { rejected: `Install build is not published: ${host}/${own[0]} (HTTP 500)`, asked: [`${host}/${own[0]}?verify=n1`] });
  const refused: [string, string, (url: string) => Response, RegExp][] = [
    ["another host", RELEASE_DOWNLOADS, () => reply(302, "https://localhost/signed"), /redirect refused/u],
    ["plain HTTP", RELEASE_DOWNLOADS, () => reply(302, asset.replace("https:", "http:")), /redirect refused/u],
    ["a downloads host redirect", host, toAsset, /redirect refused/u],
    ["a second redirect", RELEASE_DOWNLOADS, () => reply(302, asset), /redirected twice/u],
  ];
  for (const [name, downloads, answer, message] of refused) {
    const outcome = await check(downloads, answer);
    assert.match("rejected" in outcome ? outcome.rejected : "resolved", message, name);
  }
});

const older = ["c".repeat(40), "d".repeat(40)];
const publishedOnly = (states: Record<string, boolean | "pending">) => (commit: string) => Promise.resolve(states[commit] ?? false);

void test("a newest commit with no build coming gives way to the newest published one", () => slot(async (tick, path) => {
  const dispatched: string[] = [], messages: string[] = [];
  const io = peer({ earlier: () => Promise.resolve(older), published: publishedOnly({ [older[1]!]: true }),
    dispatch: (_date, commit) => { dispatched.push(commit); return Promise.resolve(403); },
    sendAlert: payload => { messages.push(payload.message); return Promise.resolve(true); } });
  await tick("07:00", io);
  await tick("07:45", io);
  assert.deepEqual(dispatched, [older[1]]);
  assert.partialDeepStrictEqual(JSON.parse(await readFile(path, "utf8")), { build: older[1], newestWithoutBuild: build });
  assert.deepEqual(messages, Array(2).fill("Missing before the run (dispatch refused), newest main has no build"));
}));

void test("a newest build still on its way is waited for until the publication deadline", () => slot(async tick => {
  const io = peer({ earlier: () => Promise.resolve(older), published: publishedOnly({ [build]: "pending", [older[0]!]: true }) });
  const waiting = await tick("07:29", io);
  assert.deepEqual([waiting?.build, waiting?.published], [build, false]);
  const taken = await tick("07:30", io);
  assert.deepEqual([taken?.build, taken?.published, taken?.results], [older[0], true, {}]);
}));

void test("the newest commits are read in one listing up to the named limit", async () => {
  const asked: string[] = [];
  const commits = await findSlotCommits(args => { asked.push(args[1]!);
    return Promise.resolve([build, ...older].map(commit => `${commit}\t2026-11-26T06:00:00Z`).join("\n")); },
  Date.parse("2026-11-26T07:00:00Z"), newestBuildsLimit);
  assert.deepEqual(commits, [build, ...older].map(commit => ({ build: commit, committed: Date.parse("2026-11-26T06:00:00Z") })));
  assert.match(asked[0]!, new RegExp(`per_page=${newestBuildsLimit}$`, "u"));
});

void test("a build counts as published only when its files are served and its publisher succeeded", () => {
  assert.deepEqual([["", "verified"], ["", "pending"], ["HTTP 404", "pending"], ["HTTP 404", "verified"], ["HTTP 404", "unavailable"], ["", "unavailable"]]
    .map(([missing, state]) => buildPublication(missing!, state as Parameters<typeof buildPublication>[1])),
  [true, "pending", "pending", "pending", false, false]);
});

const stated = (states: Record<string, boolean | "pending" | "unread">) => (commit: string) => {
  const state = states[commit] ?? false;
  return state === "unread" ? unavailable() : Promise.resolve(state);
};

void test("an older commit that is unread or still building is waited for until the deadline", async () => {
  for (const first of ["unread", "pending"] as const) await slot(async tick => {
    const io = peer({ earlier: () => Promise.resolve(older), published: stated({ [older[0]!]: first, [older[1]!]: true }) });
    const waiting = await tick("07:29", io);
    assert.deepEqual([waiting?.build, waiting?.published], [build, false], first);
    const taken = await tick("07:30", io);
    assert.deepEqual([taken?.build, taken?.published, taken?.newestWithoutBuild], [older[1], true, build], first);
  });
});

void test("an unread newest commit gives way at the deadline without being called unbuilt", () => slot(async (tick, path) => {
  const messages: string[] = [];
  const io = peer({ earlier: () => Promise.resolve(older), published: stated({ [build]: "unread", [older[0]!]: true }),
    dispatch: () => Promise.resolve(403), sendAlert: payload => { messages.push(payload.message); return Promise.resolve(true); } });
  await tick("07:00", io);
  await tick("07:30", io);
  await tick("07:45", io);
  assert.deepEqual(messages, Array(2).fill("Missing before the run (dispatch refused)"));
  assert.doesNotMatch(await readFile(path, "utf8"), /newestWithoutBuild/u);
}));

void test("nothing published beside an unread commit or listing is unavailable evidence", async () => {
  for (const [name, io] of [
    ["older commit", { earlier: () => Promise.resolve(older), published: stated({ [older[0]!]: "unread" }) }],
    ["listing", { earlier: unavailable, published: stated({}) }],
  ] as const) await slot(async tick => {
    assert.deepEqual((await tick("07:00", peer(io)))?.results, {}, name);
    assert.equal((await tick("07:30", peer(io)))?.results.macos?.cause, "EVIDENCE_UNAVAILABLE", name);
  });
});

void test("the watcher starts without GH_TOKEN and calls gh api without --hostname", async () => {
  const calls: string[][] = [];
  const command = (args: string[]) => {
    calls.push(args);
    if (args[1]?.includes("/commits?")) return Promise.resolve(`${build}\t2026-11-26T06:00:00Z\n`);
    return Promise.resolve(JSON.stringify([{ total_count: 0, workflow_runs: [] }]));
  };
  await slot(async (_tick, _path, directory) => {
    const state = join(directory, "watch-state");
    await assert.rejects(runWatcherEntry({ CAIRN_INSTALL_DOWNLOADS: RELEASE_DOWNLOADS }, undefined, runInstallTick, command), { message: "WATCH_CONFIG_MISSING" });
    await assert.rejects(runWatcherEntry({ CAIRN_INSTALL_WATCH_STATE: state }, undefined, runInstallTick, command), { message: "WATCH_CONFIG_MISSING" });
    const exit = await runWatcherEntry({ CAIRN_INSTALL_WATCH_STATE: state, CAIRN_INSTALL_DOWNLOADS: RELEASE_DOWNLOADS }, undefined, async (_dir, io) => {
      await io.head(Date.parse("2026-11-26T07:00:00Z"));
      await io.findRun("2026-11-26", Infinity);
      return 0;
    }, command);
    assert.equal(exit, 0);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(args => args[0] === "api" && !args.includes("--hostname")), JSON.stringify(calls));
  });
});

void test("a night whose installs and update try passed starts the proof of its build once", () => slot(async tick => {
  const asked: unknown[] = [], started: string[] = [];
  let updated = false;
  const io = peer({ ...installs(), updatePassed: (...night) => { asked.push(night); return Promise.resolve(updated); },
    startProof: proven => { started.push(proven); return Promise.resolve(undefined); } });
  await tick("07:00", io);
  assert.deepEqual([asked, started], [[["2026-11-26", build]], []]);
  updated = true;
  for (const time of ["07:50", "07:55", "12:59"]) await tick(time, io);
  assert.deepEqual([asked.length, started], [2, [build]]);
}));

void test("no proof starts for a night that did not pass, cannot be read, or is past 8 AM Eastern time", async () => {
  const passed = { updatePassed: () => Promise.resolve(true) };
  for (const [name, time, io, notes, date] of [
    ["macOS failed", "07:50", { ...installs({ macos: "failed" }), ...passed }, []],
    ["Windows failed", "07:50", { ...installs({ windows: "failed" }), ...passed }, []],
    ["no install run", "07:50", passed, []],
    ["the update try has not passed", "07:50", installs(), []],
    ["the update try cannot be read", "07:50", { ...installs(), updatePassed: unavailable }, ["PROOF_EVIDENCE_UNAVAILABLE"]],
    ["too late", "13:00", { ...installs(), ...passed }, []],
    ["the time ran out and the update try has not passed", "13:00", installs(), ["PROOF_UPDATE_NOT_PASSED"]],
    ["the time ran out and CI still runs", "13:00", { ...installs(), ...passed, buildCi: () => Promise.resolve<CiState>({ state: "going" }) }, ["PROOF_CI_NOT_FINISHED"]],
    ["too late on the day the clocks go forward", "12:00", { ...installs(), ...passed }, [], "2026-03-08"],
  ] as const) await slot(async tick => {
    const noted: string[] = [];
    await tick("07:00", peer(name === "no install run" ? {} : { findRun: () => Promise.resolve(run) }));
    for (const repeat of time === "13:00" ? [time, "13:05"] : [time]) await tick(repeat, peer({ ...io, note: line => { noted.push(line); } }));
    assert.deepEqual(noted, notes, name);
  }, date);
});

void test("a refused proof start is tried again on the next tick, and one whose answer was lost only when GitHub made none", async () => {
  for (const [reply, made, reported, callsBy] of [[403, false, "PROOF_NOT_STARTED HTTP 403", [2, 2, 2]], ["lost", false, "PROOF_NOT_STARTED", [1, 2, 2]], ["lost", true, "PROOF_NOT_STARTED", [1, 1, 1]]] as const) await slot(async (tick, _path, directory) => {
    let calls = 0;
    const night = { ...installs(), updatePassed: () => Promise.resolve(true) };
    const first = peer({ ...night, startProof: () => { calls++; return reply === "lost" ? Promise.reject<number | undefined>(new Error("DISPATCH_UNCONFIRMED")) : Promise.resolve<number | undefined>(reply); } });
    await tick("07:00", peer(installs()));
    const lines: string[] = [];
    assert.equal(await runInstallTick(directory, first, () => Date.parse("2026-11-26T07:50:00Z"), line => { lines.push(line); }), 1);
    assert.deepEqual([calls, lines], [1, [reported]]);
    const later = peer({ ...night, startProof: () => { calls++; return Promise.resolve(undefined); },
      proofRuns: () => Promise.resolve({ open: made || calls === 2, started: made ? calls : calls - 1 }) });
    const seen: number[] = [];
    for (const time of ["07:54", "07:55", "08:00"]) { await tick(time, later); seen.push(calls); }
    assert.deepEqual(seen, callsBy, `${reply} ${made}`);
  });
});

void test("the watcher reads the night's own update run and starts the proof in the public repository", async () => {
  const row = { id: 81, run_attempt: 1, status: "completed", conclusion: "success", head_sha: run.harness, display_title: "Nightly proof for Install runs 2026-11-26" };
  const result = { run: "81", attempt: "1", platform: "windows", build, harness: run.harness, outcome: "passed", updatedFrom: "c".repeat(40) };
  const calls: string[][] = [];
  const passes = async (rows: object[], tested: object = result) => {
    const command = async (args: string[]) => {
      calls.push(args);
      if (args[0] === "run") await writeFile(join(args.at(-1)!, "install-result.json"), JSON.stringify(tested));
      if (args.includes("POST")) return "HTTP/2.0 204 No Content";
      const [field, listed] = args.at(-1)!.includes("/82/artifacts?") ? ["artifacts", []] : args.at(-1)!.includes("/artifacts?") ? ["artifacts", [{ id: 1, name: "install-check-result-81-1-windows", created_at: "2026-11-26T07:45:00Z" }]] : ["workflow_runs", rows];
      return JSON.stringify([{ total_count: listed.length, [field]: listed }]);
    };
    let answer: boolean | undefined;
    await slot(async (_tick, _path, directory) => {
      await runWatcherEntry({ CAIRN_INSTALL_WATCH_STATE: join(directory, "watch-state"), CAIRN_INSTALL_DOWNLOADS: RELEASE_DOWNLOADS }, undefined, async (_directory, io) => {
        answer = await io.updatePassed("2026-11-26", build);
        if (answer) assert.equal(await io.startProof(build), undefined);
        return 0;
      }, command);
    });
    return answer;
  };
  for (const other of [{ conclusion: "failure" }, { status: "in_progress", conclusion: null }, { run_attempt: 2 }, { display_title: "Nightly proof for Install runs 2026-11-25" }, { display_title: `Nightly proof ${build}` }])
    assert.equal(await passes([{ ...row, ...other }]), false, JSON.stringify(other));
  assert.equal(await passes([row], { ...result, outcome: "not tested", updatedFrom: undefined }), false);
  await assert.rejects(passes([row], { ...result, build: run.harness }), { message: "UPDATE_RESULT_UNAVAILABLE" });
  assert.ok(!calls.some(args => args.includes("POST")));
  assert.equal(await passes([{ ...row, id: 82 }, row]), true, "a newer green run without a result");
  assert.deepEqual(calls.at(-1), ["api", "--include", "--method", "POST", "repos/trig-point/cairn/actions/workflows/build-proof.yml/dispatches", "-f", "ref=main", "-f", `inputs[commit]=${build}`]);
  assert.match(await readFile(new URL("../.github/workflows/build-proof.yml", import.meta.url), "utf8"), /\n {2}workflow_dispatch:\n {4}inputs:\n {6}commit:/u);
});

type CiState = Awaited<ReturnType<Watcher["buildCi"]>>;
const canceled: CiState = { state: "ended", run: "7", conclusion: "cancelled" };
const ciOf = (states: Record<string, CiState | "unread">) => (commit: string): Promise<CiState> => {
  const state = states[commit] ?? { state: "none" };
  return state === "unread" ? unavailable() : Promise.resolve(state);
};
const noting = (lines: string[]): Partial<Watcher> => ({ note: line => { lines.push(line); } });

void test("the night takes the newest published build whose CI passed or still runs", async () => {
  const [second, third] = older as [string, string];
  const passed: CiState = { state: "passed" }, going: CiState = { state: "going" };
  for (const [name, states, time, taken, notes] of [
    ["the newest one passed", { [build]: passed, [second]: passed }, "07:00", build, []],
    ["the newest one still runs", { [build]: going, [second]: passed }, "07:00", build, []],
    ["canceled and never started", { [build]: canceled, [third]: going }, "07:00", third, []],
    ["none qualifies", { [second]: canceled }, "07:00", build, [`BUILD_WITHOUT_CI ${build}`]],
    ["unread before the deadline", { [build]: "unread", [second]: passed }, "07:29", undefined, []],
    ["unread at the deadline", { [build]: "unread", [second]: passed }, "07:30", second, []],
    ["all unread at the deadline", { [build]: "unread", [second]: "unread", [third]: "unread" }, "07:30", build, [`BUILD_CI_UNAVAILABLE ${build}`]],
  ] as const) await slot(async tick => {
    const noted: string[] = [];
    await tick("07:00", peer({ published: () => Promise.resolve("pending") }));
    const read = await tick(time, peer({ ...noting(noted), earlier: () => Promise.resolve(older), nightCi: () => Promise.resolve(ciOf(states)) }));
    assert.deepEqual([read?.published ? read.build : undefined, read?.newestWithoutBuild, noted], [taken, undefined, notes], name);
  });
});

void test("a CI list that cannot be read holds the choice until the deadline, then today's build is taken and named", () => slot(async tick => {
  const noted: string[] = [];
  const io = peer({ ...noting(noted), nightCi: unavailable });
  assert.deepEqual([(await tick("07:00", io))?.published, noted], [false, []]);
  const taken = await tick("07:30", io);
  assert.deepEqual([taken?.published, taken?.build, noted], [true, build, [`BUILD_CI_UNAVAILABLE ${build}`]]);
}));

void test("the proof waits for the build's CI, and a CI that cannot pass is named", () => slot(async tick => {
  const started: string[] = [], noted: string[] = [];
  let ci: CiState | "unread" = { state: "going" };
  const io = peer({ ...installs(), ...noting(noted), updatePassed: () => Promise.resolve(true), buildCi: commit => ciOf({ [build]: ci })(commit),
    startProof: proven => { started.push(proven); return Promise.resolve(undefined); } });
  await tick("07:00", io);
  assert.deepEqual([started, noted], [[], []]);
  for (const [time, state] of [["07:50", canceled], ["07:55", { state: "none" }], ["08:00", "unread"]] as const) { ci = state; await tick(time, io); }
  assert.deepEqual([started, noted], [[], ["PROOF_CI_NOT_PASSED run 7 cancelled", "PROOF_CI_NOT_PASSED no run", "PROOF_EVIDENCE_UNAVAILABLE"]]);
  ci = { state: "passed" };
  await tick("08:05", io);
  assert.deepEqual(started, [build]);
}));

void test("a proof that ended without its file is started again three times at most, and the file settles the night", async () => {
  for (const writtenAfter of [2, Infinity]) await slot(async tick => {
    const noted: string[] = [];
    let started = 0, running = false, asked = 0;
    const io = peer({ ...installs(), ...noting(noted), updatePassed: () => Promise.resolve(true), startProof: () => { started++; running = true; return Promise.resolve(undefined); },
      proofWritten: () => { asked++; return Promise.resolve(started >= writtenAfter && !running); },
      proofRuns: since => { assert.equal(since, Date.parse("2026-11-26T07:00:00Z")); return Promise.resolve({ open: running, started, ...(!running && { last: { run: String(started), conclusion: "failure" } }) }); } });
    await tick("07:00", io);
    await tick("07:05", io);
    assert.equal(started, 1, "a proof that still runs is not started again");
    for (const time of ["08:00", "08:05", "08:10", "08:15", "08:20"]) { running = false; await tick(time, io); }
    const restarts = writtenAfter === 2 ? 1 : 3;
    assert.deepEqual([started, noted], [1 + restarts, Array.from({ length: restarts }, (_, index) => `PROOF_NOT_WRITTEN run ${index + 1} failure`)]);
    const before = asked;
    await tick("13:00", io);
    await tick("13:05", io);
    assert.deepEqual([asked - before, noted.slice(restarts)], writtenAfter === 2 ? [0, []] : [1, ["PROOF_NOT_WRITTEN run 4 failure"]]);
  });
});

void test("an unread proof file or proof list starts nothing again", () => slot(async tick => {
  let started = 0;
  const noted: string[] = [];
  const io = peer({ ...installs(), ...noting(noted), updatePassed: () => Promise.resolve(true), startProof: () => { started++; return Promise.resolve(undefined); } });
  await tick("07:00", { ...io, proofWritten: unavailable });
  assert.equal(started, 0);
  await tick("07:05", io);
  await tick("07:10", { ...io, proofRuns: unavailable });
  assert.deepEqual([started, noted], [1, ["PROOF_EVIDENCE_UNAVAILABLE", "PROOF_EVIDENCE_UNAVAILABLE"]]);
}));

void test("a start GitHub never made uses up no try", () => slot(async tick => {
  let calls = 0, made = 0;
  const io = peer({ ...installs(), updatePassed: () => Promise.resolve(true), proofRuns: () => Promise.resolve({ open: false, started: made, ...(made > 0 && { last: { run: String(made), conclusion: "failure" } }) }),
    startProof: () => { calls++; if (calls <= 5) return Promise.reject(new Error("DISPATCH_UNCONFIRMED")); made++; return Promise.resolve(undefined); } });
  await tick("07:00", peer(installs()));
  for (let minute = 0; minute < 60; minute += 5) await tick(`08:${String(minute).padStart(2, "0")}`, io).catch((error: unknown) => { assert.equal((error as Error).message, "PROOF_NOT_STARTED"); });
  assert.deepEqual([calls, made], [9, 4]);
}));

void test("a proof file settles the night only once no proof runs, and a restart waits for green CI", () => slot(async tick => {
  const noted: string[] = [];
  let started = 0, written = false, open = false, ci: CiState = { state: "passed" };
  const io = peer({ ...installs(), ...noting(noted), updatePassed: () => Promise.resolve(true), startProof: () => { started++; return Promise.resolve(undefined); },
    proofWritten: () => Promise.resolve(written), buildCi: () => Promise.resolve(ci), proofRuns: () => Promise.resolve({ open, started, ...(!open && { last: { run: "5", conclusion: "failure" } }) }) });
  await tick("07:00", io);
  written = open = true;
  await tick("07:05", io);
  written = open = false;
  ci = { state: "going" };
  await tick("07:10", io);
  ci = canceled;
  await tick("07:15", io);
  assert.deepEqual([started, noted], [1, ["PROOF_CI_NOT_PASSED run 7 cancelled"]]);
  ci = { state: "passed" };
  await tick("07:20", io);
  assert.equal(started, 2, "the job took its file back");
  open = true;
  await tick("13:00", io);
  assert.deepEqual(noted.slice(1), ["PROOF_NOT_WRITTEN run 5 failure", "PROOF_NOT_FINISHED"]);
}));

void test("a tick that reads past 8 AM Eastern time starts no proof", () => slot(async (tick, _path, directory) => {
  let now = Date.parse("2026-11-26T12:59:59Z");
  await tick("07:00", peer(installs()));
  await watchInstallSlot(directory, peer({ ...installs(), updatePassed: () => { now += 2_000; return Promise.resolve(true); } }), () => now);
}));

void test("a newest commit skipped for its CI is still named when it has no build", async () => {
  for (const [state, without] of [[false, build], [true, undefined]] as const) await slot(async tick => {
    const taken = await tick("07:00", peer({ earlier: () => Promise.resolve(older), published: publishedOnly({ [build]: state, [older[0]!]: true }),
      nightCi: () => Promise.resolve(ciOf({ [build]: canceled, [older[0]!]: { state: "passed" } })) }));
    assert.deepEqual([taken?.build, taken?.newestWithoutBuild], [older[0], without]);
  });
});

void test("a build whose publication was read on the second try is not called without CI", () => slot(async tick => {
  const noted: string[] = [];
  let reads = 0;
  await tick("07:00", peer({ published: () => Promise.resolve("pending") }));
  const taken = await tick("07:30", peer({ ...noting(noted), published: () => reads++ === 0 ? unavailable() : Promise.resolve(true) }));
  assert.deepEqual([taken?.build, taken?.published, noted], [build, true, []]);
}));

void test("the watcher reads the night's CI from its oldest commit on, with one listing of main", () => slot(async (_tick, _path, directory) => {
  const asked: string[] = [];
  const row = { id: 7, status: "completed", conclusion: "success", event: "push", head_branch: "main", head_sha: older[0] };
  const command = (args: string[]) => {
    asked.push(args[1] === "--paginate" ? args.at(-1)! : args[1]!);
    if (args[1]!.includes("/commits?")) return Promise.resolve(`${build}\t2026-11-26T06:00:00Z\n${older[0]}\t2026-11-26T04:00:00Z\n`);
    return Promise.resolve(JSON.stringify([{ total_count: 1, workflow_runs: [row] }]));
  };
  const start = Date.parse("2026-11-26T07:00:00Z");
  await runWatcherEntry({ CAIRN_INSTALL_WATCH_STATE: join(directory, "watch-state"), CAIRN_INSTALL_DOWNLOADS: RELEASE_DOWNLOADS }, undefined, async (_directory, io) => {
    const read = await io.nightCi(start);
    assert.deepEqual([await io.earlier(build, start), await read(older[0]!), await read(build)], [[older[0]], { state: "passed" }, { state: "none" }]);
    assert.deepEqual([await io.buildCi(older[0]!), await io.proofRuns(start)], [{ state: "passed" }, { open: false, started: 0 }]);
    return 0;
  }, command);
  const queries = asked.map(path => [path.split("?")[0]!.split("/").at(-1) === "commits" ? "commits" : path.split("/")[5], new URLSearchParams(path.split("?")[1])] as const);
  assert.deepEqual(queries.map(([list, query]) => [list, query.get("created") ?? query.get("head_sha")]),
    [["commits", null], ["ci.yml", ">=2026-11-26T04:00:00Z"], ["ci.yml", older[0]], ["build-proof.yml", ">=2026-11-26T07:00:00Z"]]);
}));

void test("one CI list answers for every commit, and only a run that has not ended has its jobs read", async () => {
  const row = { id: 7, status: "completed", conclusion: "success", event: "push", head_branch: "main", head_sha: build };
  const read = async (rows: object[], jobs: object[] = [], total = rows.length) => {
    const asked: string[] = [];
    const ci = await readCi(args => {
      const path = args.at(-1)!;
      asked.push(path.split("?")[0]!);
      const [field, listed, count] = path.includes("/jobs?") ? ["jobs", jobs.map((job, id) => ({ id: id + 1, ...job })), jobs.length] as const : ["workflow_runs", rows, total] as const;
      return Promise.resolve(JSON.stringify([{ total_count: count, [field]: listed }]));
    }, { head_sha: build });
    return { state: await ci(build), asked };
  };
  const list = "repos/trig-point/cairn/actions/workflows/ci.yml/runs", jobList = "repos/trig-point/cairn/actions/runs/7/jobs";
  const queued = { ...row, status: "queued", conclusion: null }, done = { status: "completed", conclusion: "success" }, waiting = { status: "queued", conclusion: null };
  for (const [name, rows, jobs, state, asked] of [
    ["a push", [row], [], { state: "passed" }, [list]],
    ["a start by hand", [{ ...row, event: "workflow_dispatch" }], [], { state: "passed" }, [list]],
    ["another branch, event or commit", [{ ...row, head_branch: "other" }, { ...row, id: 8, event: "pull_request" }, { ...row, id: 9, head_sha: run.harness }], [], { state: "none" }, [list]],
    ["no run", [], [], { state: "none" }, [list]],
    ["canceled", [{ ...row, conclusion: "cancelled" }], [], canceled, [list]],
    ["queued", [queued], [done, { ...done, conclusion: "skipped" }, waiting], { state: "going" }, [list, jobList]],
    ["queued with a canceled job", [queued], [waiting, { ...done, conclusion: "cancelled" }], canceled, [list, jobList]],
    ["running with a failed job", [{ ...queued, status: "in_progress" }], [{ ...done, conclusion: "failure" }], { ...canceled, conclusion: "failure" }, [list, jobList]],
    ["canceled, then passed", [{ ...row, id: 8, conclusion: "cancelled" }, row], [], { state: "passed" }, [list]],
  ] as const) assert.deepEqual(await read([...rows], [...jobs]), { state, asked }, name);
  await assert.rejects(read([row], [], 2), { message: "GITHUB_LIST_INCOMPLETE" });
  await assert.rejects(read([{ ...row, conclusion: null }]), { message: "GITHUB_RUN_INVALID" });
  await assert.rejects(read([queued], [{ status: "completed", conclusion: null }]), { message: "GITHUB_JOB_INVALID" });
});

void test("the night's proof runs name the newest started one's end, and an hourly one counts only while it runs", async () => {
  const failed = { id: 5, status: "completed", conclusion: "failure", event: "workflow_dispatch" }, running = { status: "queued", conclusion: null };
  const read = (rows: object[]) => readProofRuns(() => Promise.resolve(JSON.stringify([{ total_count: rows.length, workflow_runs: rows }])), "build-proof.yml", Date.parse("2026-11-26T07:00:00Z"));
  for (const [name, rows, expected] of [
    ["none", [], { open: false, started: 0 }],
    ["two ended", [failed, { ...failed, id: 6, conclusion: "cancelled" }], { open: false, started: 2, last: { run: "6", conclusion: "cancelled" } }],
    ["the newer one waits", [{ ...failed, ...running, id: 6 }, failed], { open: true, started: 2 }],
    ["an hourly one ended", [{ ...failed, id: 6, event: "schedule" }, failed], { open: false, started: 1, last: { run: "5", conclusion: "failure" } }],
    ["an hourly one runs", [{ ...failed, ...running, id: 6, event: "schedule" }, failed], { open: true, started: 1, last: { run: "5", conclusion: "failure" } }],
  ] as const) assert.deepEqual(await read([...rows]), expected, name);
  await assert.rejects(read([{ ...failed, conclusion: null }]), { message: "GITHUB_RUN_INVALID" });
});

void test("only the public download says whether the proof file is there", async () => {
  const asset = `https://${RELEASE_ASSET_HOSTS[0]!}/signed`, asked: string[] = [];
  const answer = (status: number) => isProofWritten(build, input => {
    asked.push(input as string);
    return Promise.resolve(status === 200 && input !== asset ? new Response(null, { status: 302, headers: { location: asset } }) : new Response(null, { status }));
  });
  assert.deepEqual([await answer(200), await answer(404)], [true, false]);
  assert.equal(asked[0], `${RELEASE_DOWNLOADS}/builds/cairn-${build}.proof.json`);
  await assert.rejects(answer(503), { message: "Cannot read the build proof (HTTP 503)" });
});
