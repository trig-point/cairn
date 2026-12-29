import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";
import type { ReviewHistoryOperation } from "@cairn/contract/fleet";
import { createReviewHistory, dispatchReviewHistoryTool, openReviewHistory, openReviewRoundWriter } from "@cairn/review-store";
import { reviewGit } from "../src/review-panel/command.ts";
import { parseRepairOptions, runReviewRepairCommand, type RepairAsk } from "../src/review-panel/repair.ts";
import { readRepairDifference } from "../src/review-panel/repair-difference.ts";
import { ReviewStoreRefusal } from "../src/review-request.ts";
import { gitIn, posix, requestSandbox } from "./support/review-panel-fixtures.mts";
import { approachGateway, geminiGateway, reviewStream } from "./support/review-panel-fixtures.mts";

/** A checkout of owner/repo whose GitHub address leads to a local folder. `on` starts a commit from another one. */
function repairCheckout(scratch: string, name: string) {
  const [hub, repo] = [join(scratch, `${name}-hub`), join(scratch, name)];
  for (const [folder, ...bare] of [[hub, "--bare"], [repo]] as const) {
    mkdirSync(folder);
    gitIn(folder, ["init", "--quiet", "--initial-branch=main", ...bare]);
  }
  const address = `git@${BACKUP_GITHUB_SSH_HOST}:Owner/Repo.git`;
  gitIn(repo, ["remote", "add", "origin", address]);
  for (const [key, value] of [[`url.${hub}.insteadOf`, address],
    ["user.name", "Fixture"], ["user.email", "fixture@example.invalid"]] as const) gitIn(repo, ["config", key, value]);
  const commit = (files: Record<string, string>, on?: string, merged?: string) => {
    if (on !== undefined) gitIn(repo, ["checkout", "--quiet", "--detach", on]);
    if (merged !== undefined) gitIn(repo, ["merge", "--quiet", "--no-commit", "--no-ff", "--strategy=ours", merged]);
    for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);
    gitIn(repo, ["add", "--all"]);
    gitIn(repo, ["commit", "--quiet", "--allow-empty", "-m", "step"]);
    return gitIn(repo, ["rev-parse", "HEAD"]).trim();
  };
  const push = (main: string, head: string) => gitIn(repo, ["push", "--quiet", "--force", hub, `${main}:refs/heads/main`, `${head}:refs/pull/7/head`]);
  return { repo: realpathSync(repo), commit, push };
}

const appLines = (first: string, last = "end") => `${[first, ...Array.from({ length: 12 }, (_, index) => `line ${index}`), last].join("\n")}\n`;

void test("a repair's difference holds the author's work only, and what git cannot show as text is refused", posix, async context => {
  const { scratch } = requestSandbox(context);
  const { repo, commit, push } = repairCheckout(scratch, "difference");
  const base = commit({ "app.ts": appLines("start"), "main.ts": "old\n", "logo.png": "\0old", "pnpm-lock.yaml": "old\n" });
  const reviewed = commit({ "app.ts": appLines("reviewed") });
  const read = (head: string, from: { reviewed?: string; mergeBase?: string } = {}) => readRepairDifference(() => reviewGit(repo), repo, "origin", 7, head,
    { result: "ready", reviewed, mergeBase: base, targetBranch: "main", findings: [], reviewDigest: "", models: [], ...from });

  const main = commit({ "main.ts": "main moved\n" }, base);
  const head = commit({ "app.ts": appLines("reviewed", "repaired"), "main.ts": "main moved\n", "pnpm-lock.yaml": "locked\n" }, reviewed, main);
  push(main, head);
  const merged = await read(head);
  assert.deepEqual([merged.files, merged.unseen, merged.conflicted], [["app.ts", "pnpm-lock.yaml"], ["pnpm-lock.yaml"], []]);
  assert.deepEqual(["main.ts", "gone.ts"].map(file => merged.present.has(file)), [true, false]);
  assert.equal(existsSync(join(repo, ".git", "FETCH_HEAD")), false, "the person's own FETCH_HEAD stays as it is");
  assert.match(merged.text, /^\+repaired$/mu);
  assert.doesNotMatch(merged.text, /main moved|locked/u);
  await assert.rejects(read(reviewed), /the pull request's head is/u);
  const rebased = commit({ "app.ts": appLines("reviewed", "repaired") }, main);
  push(main, rebased);
  assert.deepEqual((await read(rebased)).files, ["app.ts"], "a rebase onto a newer main");
  const untouched = commit({ "main.ts": "main moved\n" }, reviewed, main);
  push(main, untouched);
  assert.deepEqual((await read(untouched)).text, "", "only main came in");

  const drawn = commit({ "logo.png": "\0new", "app.ts": appLines("reviewed", "repaired") }, reviewed);
  push(base, drawn);
  const binary = await read(drawn);
  assert.deepEqual([binary.files, binary.unseen], [["app.ts", "logo.png"], ["logo.png"]]);
  assert.doesNotMatch(binary.text, /logo\.png/u);

  const crossing = commit({ "app.ts": appLines("main's own") }, base);
  const solved = commit({ "app.ts": appLines("both") }, reviewed, crossing);
  push(crossing, solved);
  const conflict = await read(solved);
  assert.deepEqual(conflict.conflicted, ["app.ts"]);
  assert.match(conflict.text, /^-<<<<<<< /mu);
  // git merges the third file by itself; the other two are the author's to solve.
  const pages = commit({ "one.ts": appLines("one"), "two.ts": appLines("two"), "three.ts": appLines("three") }, base);
  const ours = commit({ "one.ts": appLines("one, reviewed"), "two.ts": appLines("two, reviewed"), "three.ts": appLines("three, reviewed") }, pages);
  const theirs = commit({ "one.ts": appLines("one, main"), "two.ts": appLines("two, main"), "three.ts": appLines("three", "main's end") }, pages);
  gitIn(repo, ["checkout", "--quiet", "--detach", ours]);
  assert.throws(() => gitIn(repo, ["merge", "--quiet", "--no-edit", theirs]), "a real merge stops here");
  for (const name of ["one", "two"]) writeFileSync(join(repo, `${name}.ts`), appLines(`${name}, both`));
  gitIn(repo, ["add", "--all"]);
  gitIn(repo, ["commit", "--quiet", "-m", "solved"]);
  const both = gitIn(repo, ["rev-parse", "HEAD"]).trim();
  push(theirs, both);
  const twoFiles = await read(both, { reviewed: ours, mergeBase: pages });
  assert.deepEqual([twoFiles.conflicted, twoFiles.files], [["one.ts", "two.ts"], ["one.ts", "two.ts"]]);

  const picture = commit({ "logo.png": "\0reviewed" }, reviewed);
  const pictureOnMain = commit({ "logo.png": "\0main" }, base);
  const pictureSolved = commit({}, picture, pictureOnMain);
  push(pictureOnMain, pictureSolved);
  await assert.rejects(read(pictureSolved, { reviewed: picture }), /cannot show this conflict as text: CONFLICT \(binary\) in logo\.png/u);

  await assert.rejects(read(pictureSolved, { reviewed: "f".repeat(40) }), /git.* fetch .*f{40}/u);
  const older = commit({ "app.ts": appLines("reviewed", "repaired") }, base);
  push(main, older);
  await assert.rejects(read(older, { mergeBase: main }), /older place/u);
  push(older, older);
  await assert.rejects(read(older), /already in main/u);
});

void test("a repair in a checkout of a fork is read through the remote of the pull request's repository", posix, async context => {
  const { scratch, openAdmission } = await approachGateway(context, () => assert.fail("The round's other gateway was asked"));
  const gemini = await geminiGateway(context, scratch, ({ body }, response) =>
    void response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(body.model, "REPAIR: PASS")));
  const { repo, commit, push } = repairCheckout(scratch, "fork");
  const fork = `git@${BACKUP_GITHUB_SSH_HOST}:Someone/Repo.git`;
  gitIn(repo, ["remote", "rename", "origin", "upstream"]);
  gitIn(repo, ["remote", "add", "origin", fork]);
  gitIn(repo, ["config", `url.${join(scratch, "no-fork")}.insteadOf`, fork]);
  gitIn(repo, ["remote", "add", "elsewhere", join(scratch, "elsewhere")]);
  const base = commit({ "app.ts": appLines("start") });
  const reviewed = commit({ "app.ts": appLines("reviewed") });
  const head = commit({ "app.ts": appLines("reviewed", "repaired") });
  push(base, head);
  const ask: RepairAsk = operation => Promise.resolve(operation.name === "review_repair_record" ? { receipt: { result: "pass" } }
    : { result: "ready", reviewed, mergeBase: base, targetBranch: "main", findings: [], reviewDigest: "", models: ["gemini-4-neon"] });
  const run = async (id: string, repository: string) => {
    const printed: string[] = [];
    await runReviewRepairCommand(["--pr", "7", "--pr-repo", repository, "--head", head, "--repo", repo, "--request-id", id, "--author", "claude-opus-5-6"],
      text => printed.push(text), { openAdmission, ask });
    return JSON.parse(printed[0]!) as { result: string; cause?: string };
  };
  const checked = await run("repair-of-fork", "owner/repo");
  assert.equal(checked.result, "pass", checked.cause);
  assert.match(JSON.stringify(gemini.requests[0]?.body.messages), /\+repaired/u);
  const other = await run("repair-no-remote", "owner/other");
  assert.deepEqual([other.result, other.cause], ["not-checked", "no remote of this checkout is owner/other: origin is someone/repo"]);
  assert.equal(gemini.requests.length, 1, "a refused checkout asks no model");
});

void test("a repair check stores one answer of a model that isn't the author, and a repeated call after a lost answer starts none", posix, async context => {
  const { scratch, stderr, database, openAdmission } = await approachGateway(context, () => assert.fail("The round's other gateway was asked"));
  let reply: string | undefined = "Read.", stepped = false;
  const later: string[] = [];
  const gemini = await geminiGateway(context, scratch, ({ body }, response) => {
    if (reply === undefined) return void response.writeHead(400).end();
    if (stepped) context.mock.timers.tick(2_000);
    response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(body.model, reply));
    reply = later.shift() ?? reply;
  });
  const { repo, commit, push } = repairCheckout(scratch, "repair");
  const base = commit({ "app.ts": appLines("start"), "caller.ts": "call\n" });
  const reviewed = commit({ "app.ts": appLines("reviewed") });
  const head = commit({ "app.ts": appLines("reviewed", "repaired"), "pnpm-lock.yaml": "locked\n" });
  push(base, head);
  const databasePath = join(scratch, "reviews", "reviews.db");
  createReviewHistory(databasePath);
  const writer = openReviewRoundWriter({ databasePath, environment: {} });
  context.after(() => writer.close());
  let lost = false, rival: string | undefined, meanwhile: (() => Promise<unknown>) | undefined;
  const ask: RepairAsk = async operation => {
    if (operation.name === "review_repair_record") {
      const change = meanwhile;
      meanwhile = undefined;
      await change?.();
    }
    if (rival !== undefined && operation.name === "review_repair_record") {
      const text = rival;
      rival = undefined;
      await ask({ ...operation, arguments: { ...operation.arguments, text } });
    }
    if (lost && operation.name === "review_repair_record") throw new Error("the host is away");
    const reader = openReviewHistory({ databasePath, environment: {} });
    try {
      const answer = dispatchReviewHistoryTool(operation, { ...reader, write: request =>
        writer.writeWithReceipt({ callerNodeId: "one", operationId: "operationId" in operation ? operation.operationId! : "" }, request) });
      const told = answer.outcome === "tool-result" ? answer.result.content[0]!.text as string : assert.fail(answer.outcome);
      if (answer.outcome === "tool-result" && answer.result.isError === true) throw new ReviewStoreRefusal(told);
      return JSON.parse(told) as unknown;
    } finally { reader.close(); }
  };
  const seat = (seatId: string) => ({ seatId, askedModel: seatId, cannotRunHere: false, votes: true, status: "reviewed", text: "VERDICT: SHIP", startedAt: "2026-12-28T00:00:00.000Z", durationMs: 1 });
  const store = (name: string, sent: object) => ask({ name, operationId: `${name}-${"correlationId" in sent ? String(sent.correlationId) : ""}`, arguments: sent } as ReviewHistoryOperation);
  await store("review_run_record", { version: 1, runId: "panel-run-1", repository: "owner/repo", commit: reviewed, tree: base, targetBranch: "main", targetCommit: base, mergeBase: base,
    changedFiles: ["app.ts"], filesNotInPatch: [], cleanBefore: true, cleanAfter: true, complete: true, stopCode: null, brief: { text: "Review", bytes: 6, sha256: "d".repeat(64) },
    seats: [seat("codex-gpt-6.2-sol"), seat("sonnet")], setUp: [{ seatId: "sonnet", state: "set-up" }] });
  const review = (correlationId: string, ...ids: string[]) => store("review_record", { correlationId, repo: "owner/repo", pr: 7, targetRef: reviewed, changedFiles: ["app.ts"], runs: [{ machine: "one", runId: "panel-run-1" }],
    census: [{ seatId: "sonnet", outcome: { status: "reviewed", text: "Read.", usage: null }, inspected: [] }],
    findings: ids.map((id, index) => ({ id, summary: `${id} breaks`, severity: "high", locations: ["app.ts:1"], foundBy: "sonnet", corroboratedBy: [], critical: false, touches: [],
      assessment: index === 2 ? "false_positive" : "accepted" })) });
  await review("round-one", "F-1", "F-2", "F-3");
  const run = async (id: string, ...more: string[]) => {
    const printed: string[] = [];
    const exit = await runReviewRepairCommand(["--pr", "7", "--pr-repo", "Owner/Repo", "--head", head, "--repo", repo, "--request-id", id,
      "--author", "claude-opus-5-6", "--author", "claude-sonnet-5-6", "--moved", "F-2=ABC-1", ...more], text => printed.push(text), { openAdmission, ask });
    const answer = JSON.parse(printed[0]!) as { result: string; cause?: string; text?: string; receipt?: { text: string } };
    const asked = gemini.requests.splice(0);
    return { exit, ...answer, asked: asked.map(({ body }) => body.model), prompt: JSON.stringify(asked[0]?.body.messages) };
  };
  assert.throws(() => parseRepairOptions(["--pr", "7", "--pr-repo", "owner/repo", "--head", head, "--request-id", "no-author"]), /--author is required/u);
  assert.match((await run("other-origin", "--pr-repo", "owner/other")).cause!, /origin is owner\/repo/u);

  const vague = await run("repair-vague");
  assert.deepEqual([vague.exit, vague.result, new Set(vague.asked)], [2, "not-checked", new Set(["gemini-4-neon"])], JSON.stringify(vague) + stderr.join(""));
  assert.match(vague.cause!, /without exactly one valid closing line: Read\./u);
  reply = "REPAIR: FAIL unrelated caller.ts";
  assert.match((await run("repair-elsewhere")).cause!, /valid closing line/u, "a file outside the difference");
  reply = "REPAIR: PASS\nOr rather:\nREPAIR: FAIL not-fixed F-1";
  assert.match((await run("repair-both")).cause!, /exactly one valid closing line/u);
  reply = undefined;
  const silent = await run("repair-silent");
  assert.equal(silent.result, "not-checked");
  assert.deepEqual([...new Set(silent.asked)].slice(0, 2), ["gemini-4-neon", "gemini-helium"], "the next one tries only when one gave no answer");

  const kept = async () => (await ask({ name: "review_run_read", arguments: { repository: "owner/repo", commit: head } }) as { repair: { result: string } }).repair.result;
  lost = true;
  reply = "REPAIR: PASS";
  const outdated = await run("repair-outdated");
  assert.deepEqual([outdated.exit, outdated.result, outdated.asked], [2, "not-checked", ["gemini-4-neon"]], "an answer the host doesn't have never reads as pass");
  assert.match(outdated.cause!, /"REPAIR: PASS" was not stored: the host is away\. Repeat the same request to store it; no model runs again\./u);
  assert.equal((await run("repair-outdated")).result, "not-checked", "the host is still away");
  lost = false;
  await review("round-two", "F-4");
  const replayed = await run("repair-outdated");
  assert.deepEqual([replayed.exit, replayed.result, replayed.asked], [2, "not-checked", []], "the findings changed, so the old answer isn't used");
  assert.match(replayed.cause!, /Request ID was used for a different review/u);
  assert.equal(await kept(), "not-checked");

  lost = true;
  stderr.splice(0);
  reply = "F-1 is still open.\nREPAIR: FAIL new-fault caller.ts:1";
  context.mock.timers.enable({ apis: ["setInterval"] });
  stepped = true;
  const first = await run("repair-kept");
  assert.deepEqual([first.exit, first.result, first.asked], [2, "not-checked", ["gemini-4-neon"]], JSON.stringify(first));
  stepped = false;
  context.mock.timers.reset();
  const steps = stderr.join("").split("\n").filter(line => line.startsWith("Repair check: ")).map(line => line.replace(/\d+s/u, "0s"));
  const reads = "Repair check: gemini-4-neon reads the repair, 0s elapsed";
  assert.deepEqual(steps, ["Repair check: reading the pull request from GitHub, 0s elapsed", "Repair check: preparing the files, 0s elapsed", reads, reads], "the step is shown again after 2 seconds");
  for (const status of ["F1 [high; open]", "F2 [high; closed, moved to ABC-1]", "F3 [high; closed, declared wrong: no reason recorded]", "+repaired"]) assert.ok(first.prompt.includes(status), status);
  assert.match(first.prompt, /<<<FILES [\w-]+\\n\[\\"pnpm-lock\.yaml\\"\]\\nFILES [\w-]+>>>/u, "file names are material too");
  lost = false;
  const second = await run("repair-kept");
  assert.deepEqual([second.exit, second.result, second.asked], [3, "fail", []], "the same request stores the answer and prints it");
  assert.equal(await kept(), "fail");
  const again = await run("repair-again");
  assert.deepEqual([again.exit, again.result, again.asked], [3, "fail", []], "a head with an answer is not checked again");

  const next = commit({ "app.ts": appLines("reviewed", "repaired again") });
  push(base, next);
  reply = "REPAIR: PASS";
  rival = "REPAIR: FAIL not-fixed F1";
  const beaten = await run("repair-beaten", "--head", next);
  assert.deepEqual([beaten.exit, beaten.result, beaten.receipt?.text, beaten.asked], [3, "fail", "REPAIR: FAIL not-fixed F1", ["gemini-4-neon"]], "the host already keeps a fail");

  const last = commit({ "app.ts": appLines("reviewed", "repaired at last") });
  push(base, last);
  meanwhile = () => review("round-three", "F-5");
  const refused = await run("repair-refused", "--head", last);
  assert.deepEqual([refused.exit, refused.result], [2, "not-checked"]);
  assert.match(refused.cause!, /"REPAIR: PASS" was not stored: the host refused: the review or its findings changed after the check\. Start again with a new request ID\.$/u);

  // A computer that restarted during the check leaves a recorded run without output.
  lost = true;
  await run("repair-cut-off", "--head", last);
  lost = false;
  const admissions = new DatabaseSync(database.location()!);
  context.after(() => admissions.close());
  assert.equal(admissions.prepare("UPDATE requests SET exit_code = 2, stdout = '', stderr = 'The caller ended' WHERE id = 'repair-cut-off'").run().changes, 1);
  const cutOff = await run("repair-cut-off", "--head", last);
  assert.deepEqual([cutOff.exit, cutOff.result, cutOff.asked], [2, "not-checked", []]);
  assert.match(cutOff.cause!, /^the check was cut off: The caller ended\. A new request ID starts it again\.$/u);

  reply = "F1 still happens.\nREPAIR: FAIL not-fixed F9";
  later.push("REPAIR: FAIL not-fixed F1");
  const corrected = await run("repair-corrected", "--head", last);
  assert.deepEqual([corrected.exit, corrected.result, corrected.asked.length], [3, "fail", 2], JSON.stringify(corrected));
  assert.equal(corrected.text, "F1 still happens.\n\nREPAIR: FAIL not-fixed F1", "the corrected closing line is the only one");
});

void test("cairn review-repair handles own-review heads, moved grounds, and oversized older differences without cutting them", posix, async context => {
  const { scratch, openAdmission } = await approachGateway(context, () => assert.fail("The round's other gateway was asked"));
  let reply = "REPAIR: PASS";
  const gemini = await geminiGateway(context, scratch, ({ body }, response) =>
    void response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(body.model, reply)));
  const { repo, commit, push } = repairCheckout(scratch, "earlier-diff");
  const base = commit({ "app.ts": appLines("start"), "huge.ts": "base\n" });
  const earlier = commit({ "app.ts": appLines("earlier") }, base);
  const hugeContent = `// HUGE_MARKER\n${"const padded = '0123456789abcdef0123456789abcdef';\n".repeat(3_500)}`;
  const reviewed = commit({ "app.ts": appLines("reviewed"), "huge.ts": hugeContent }, earlier);
  const head = commit({ "app.ts": appLines("reviewed", "fixed") }, reviewed);
  push(base, head);

  const parsed = parseRepairOptions(["--pr", "7", "--pr-repo", "owner/repo", "--head", head, "--target-branch", "release",
    "--author", "claude-opus-5-6", "--moved", "F1=CAI-1:old", "--moved", "F2=CAI-2:not-live", "--moved", "F3=CAI-3:low", "--request-id", "opt-check-1"]);
  assert.ok(parsed !== "help");
  assert.equal(parsed.targetBranch, "release");
  assert.deepEqual(parsed.moved, [
    { finding: "F1", ticket: "CAI-1", ground: "old" },
    { finding: "F2", ticket: "CAI-2", ground: "not-live" },
    { finding: "F3", ticket: "CAI-3", ground: "low" },
  ]);
  assert.throws(() => parseRepairOptions(["--pr", "7", "--pr-repo", "owner/repo", "--head", head, "--author", "person",
    "--moved", "F1=CAI-1:bogus", "--request-id", "opt-check-2"]), /--moved ground must be old, not-live or low/u);
  const parsedUrls = parseRepairOptions(["--pr", "7", "--pr-repo", "owner/repo", "--head", head, "--author", "person",
    "--moved", "F1=https://localhost/issue/1", "--moved", "F2=http://localhost:8080/issues?id=7",
    "--moved", "F3=https://localhost/issue/1:old", "--request-id", "opt-check-3"]);
  assert.ok(parsedUrls !== "help");
  assert.deepEqual(parsedUrls.moved, [
    { finding: "F1", ticket: "https://localhost/issue/1" },
    { finding: "F2", ticket: "http://localhost:8080/issues?id=7" },
    { finding: "F3", ticket: "https://localhost/issue/1", ground: "old" },
  ]);
  assert.throws(() => parseRepairOptions(["--pr", "7", "--pr-repo", "owner/repo", "--head", head, "--author", "person",
    "--moved", "F1=https://localhost/issue/1:bogus", "--request-id", "opt-check-4"]), /--moved ground must be old, not-live or low/u);

  const runWithReady = async (id: string, ready: object, extraArgs: string[] = []) => {
    const printed: string[] = [];
    const ask: RepairAsk = operation => Promise.resolve(operation.name === "review_repair_record"
      ? { receipt: { result: reply.includes("PASS") ? "pass" : "fail" } } : ready);
    const exit = await runReviewRepairCommand(["--pr", "7", "--pr-repo", "owner/repo", "--head", head, "--repo", repo,
      "--request-id", id, "--author", "claude-opus-5-6", ...extraArgs], text => printed.push(text), { openAdmission, ask });
    const asked = gemini.requests.splice(0);
    return { exit, answer: JSON.parse(printed[0]!) as { result: string; cause?: string }, prompt: JSON.stringify(asked[0]?.body.messages) };
  };

  // 1. Oversized older difference is omitted whole with an explicit note, and a moved serious finding stays open and can fail not-fixed.
  reply = "Ground is wrong.\nREPAIR: FAIL not-fixed F1";
  const oversized = await runWithReady("older-oversized", {
    result: "ready", reviewed, mergeBase: base, targetBranch: "main", reviewDigest: "d1", models: ["gemini-4-neon"],
    findings: [{ name: "F1", commit: earlier, round: "r1", id: "S-1", severity: "high", places: ["app.ts:1"], summary: "Old security bug", state: "open", serious: true }],
  }, ["--moved", "F1=CAI-9:old"]);
  assert.deepEqual([oversized.exit, oversized.answer.result], [3, "fail"], JSON.stringify(oversized.answer));
  assert.ok(oversized.prompt.includes("F1 [high; open, ticket CAI-9 (old: old and out of scope)]"), oversized.prompt);
  assert.ok(oversized.prompt.includes(`The difference since earlier commit ${earlier} (for F1) was left out`), oversized.prompt);
  assert.ok(!oversized.prompt.includes("HUGE_MARKER"), "oversized older difference is not cut into the prompt");

  // 1b. A small older difference that fits whole is included in its own section.
  const smallEarlier = commit({ "app.ts": appLines("small-earlier") }, base);
  const smallReviewed = commit({ "app.ts": appLines("small-reviewed") }, smallEarlier);
  const smallHead = commit({ "app.ts": appLines("small-reviewed", "small-fixed") }, smallReviewed);
  push(base, smallHead);
  reply = "REPAIR: PASS";
  const smallPrinted: string[] = [];
  const smallAsk: RepairAsk = operation => Promise.resolve(operation.name === "review_repair_record" ? { receipt: { result: "pass" } } : {
    result: "ready", reviewed: smallReviewed, mergeBase: base, targetBranch: "main", reviewDigest: "d-small", models: ["gemini-4-neon"],
    findings: [{ name: "F1", commit: smallEarlier, round: "r1", id: "S-1", severity: "high", places: ["app.ts:1"], summary: "Small earlier bug", state: "open", serious: true }],
  });
  const smallExit = await runReviewRepairCommand(["--pr", "7", "--pr-repo", "owner/repo", "--head", smallHead, "--repo", repo,
    "--request-id", "older-fits-whole", "--author", "claude-opus-5-6"], text => smallPrinted.push(text), { openAdmission, ask: smallAsk });
  const smallPrompt = JSON.stringify(gemini.requests.splice(0)[0]?.body.messages);
  assert.equal(smallExit, 0, smallPrinted.join(""));
  assert.ok(smallPrompt.includes(`<<<OLDER DIFFERENCE ${smallEarlier}`), smallPrompt);
  push(base, head);

  // 1c. An unread older commit puts its git error text inside <<<OLDER ERROR ...>>>, and a non-serious finding moved with :low stays closed and refuses not-fixed.
  reply = "REPAIR: FAIL not-fixed F2";
  const missingOlder = "f".repeat(40);
  const leftOutErr = await runWithReady("older-error-and-ns-ground", {
    result: "ready", reviewed, mergeBase: base, targetBranch: "main", reviewDigest: "d-err", models: ["gemini-4-neon"],
    findings: [
      { name: "F1", commit: missingOlder, round: "r1", id: "M-1", severity: "high", places: ["app.ts:1"], summary: "Missing commit bug", state: "open", serious: true },
      { name: "F2", commit: reviewed, round: "r2", id: "N-1", severity: "medium", places: ["app.ts:2"], summary: "Non-serious bug", state: "open", serious: false },
    ],
  }, ["--moved", "F2=CAI-22:low"]);
  assert.deepEqual([leftOutErr.exit, leftOutErr.answer.result], [2, "not-checked"], JSON.stringify(leftOutErr.answer));
  assert.match(leftOutErr.answer.cause!, /without exactly one valid closing line/u, "non-serious finding moved with :low refuses not-fixed");
  assert.ok(leftOutErr.prompt.includes("F2 [medium; closed, moved to CAI-22]"), leftOutErr.prompt);
  assert.match(leftOutErr.prompt, /<<<OLDER ERROR [\w-]+\\n[\s\S]*\\nOLDER ERROR [\w-]+>>>/u, leftOutErr.prompt);

  // 2. Head with its own passed review gets no difference to judge and refuses new-fault.
  reply = "REPAIR: FAIL new-fault app.ts:1";
  const ownBad = await runWithReady("own-head-bad", {
    result: "ready", reviewed: head, mergeBase: base, targetBranch: "main", reviewDigest: "d2", models: ["gemini-4-neon"],
    findings: [{ name: "F1", commit: earlier, round: "r1", id: "S-1", severity: "high", places: ["app.ts:1"], summary: "Old security bug", state: "open", serious: true }],
  });
  assert.deepEqual([ownBad.exit, ownBad.answer.result], [2, "not-checked"], JSON.stringify(ownBad.answer));
  assert.match(ownBad.answer.cause!, /without exactly one valid closing line/u);
  assert.ok(ownBad.prompt.includes("There is no difference to judge"), ownBad.prompt);
  assert.ok(!ownBad.prompt.includes("<<<DIFFERENCE"), "own-review head includes no difference block");
});
