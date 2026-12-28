import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GITHUB_ACCESS_REVISION_HEADER } from "@cairn/contract";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runDaySteps, saveGitHubKey, type DayActions } from "../support/one-computer-day.mts";
import { COMMIT_STEP, PULL_REQUEST_STEP } from "../support/stand-in-work.mts";

const STEPS = ["page opened", "GitHub key saved", "agent started on the page", "file changed and committed", "pull request opened"];

/** A day whose `broken` step throws; the pull request asks twice, as the real one does. */
function day(broken?: string): DayActions {
  const step = (name: string) => () => name === broken ? Promise.reject(new Error("made to fail")) : Promise.resolve();
  return {
    openPage: step("page opened"), saveKey: step("GitHub key saved"),
    startAgent: async () => {
      await step("agent started on the page")();
      return async wanted => {
        await step(wanted === COMMIT_STEP ? "file changed and committed" : "pull request opened")();
        return wanted.done;
      };
    },
    pullRequest: async startAgent => {
      const ask = await startAgent();
      await ask(COMMIT_STEP, "one");
      await ask(PULL_REQUEST_STEP, "two");
    },
  };
}

void test("a day step made to fail is named as failed, and the steps after it stay not tested", async () => {
  for (const broken of [undefined, ...STEPS]) {
    const { parts, failure } = await runDaySteps(day(broken));
    const at = broken === undefined ? STEPS.length : STEPS.indexOf(broken);
    const outcomes = STEPS.map((_, index) => index < at ? "passed" : index === at ? "failed" : "not tested");
    assert.deepEqual(parts.map(({ outcome }) => outcome), [outcomes[0], "not built yet", ...outcomes.slice(1), "not built yet", "not built yet", "not built yet"], broken);
    assert.equal(failure?.message, broken && `The day failed at the step "${broken}"`);
  }
});

void test("the key is saved with the listed revision by the run's operator, and a refusal never repeats it", async () => {
  const sent: { url: string; init: RequestInit }[] = [], key = "made-up-key";
  const answer = (status: number, saved = "readable"): typeof fetch => (url, init) => {
    sent.push({ url: url as string, init: init! });
    return Promise.resolve(init?.method === "POST" ? Response.json({ rows: [{ owner: "trig-point", status: saved }] }, { status })
      : Response.json({ rows: [] }, { headers: { [GITHUB_ACCESS_REVISION_HEADER]: "listed" } }));
  };
  const save = { url: "http://127.0.0.1:1", origin: "https://cairn.example", assertion: "made-up-assertion", key, signal: new AbortController().signal };
  await saveGitHubKey(save, answer(200));
  const headers = sent[1]!.init.headers as Record<string, string>;
  assert.deepEqual([headers.origin, headers["cf-access-jwt-assertion"], sent[1]!.init.body],
    ["https://cairn.example", "made-up-assertion", JSON.stringify({ operation: "add", owner: "trig-point", token: key })]);
  assert.ok(Object.values(headers).includes("listed"));
  for (const [send, reason] of [[answer(403), "Settings did not save GitHub access (HTTP 403)"], [answer(200, "denied"), "The saved GitHub access is denied"]] as const) {
    await assert.rejects(saveGitHubKey(save, send), { message: reason });
  }
});

void test("each driver takes the key out of its environment first, and Windows evidence holding it is refused", async context => {
  const folder = await mkdtemp(join(tmpdir(), "one-computer-key-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const probe = join(folder, "probe.mjs");
  await writeFile(probe, `process.on("exit", () => process.stdout.write("key in environment: " + ("CAIRN_ONE_COMPUTER_GITHUB_KEY" in process.env)));\n`);
  const env = { PATH: process.env.PATH, HOME: folder, USERPROFILE: folder, CAIRN_ONE_COMPUTER_GITHUB_KEY: "made-up-key" };
  const support = (name: string) => new URL(`../support/${name}`, import.meta.url);
  for (const driver of ["install-macos-host-guest.mts", "install-windows.mts"]) {
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(probe).href, fileURLToPath(support(driver)), "pair-release"], { encoding: "utf8", windowsHide: true, env });
    assert.equal(result.stdout, "key in environment: false", `${driver}: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /made-up-key/u);
  }
  // In a process of its own, so that no sign-in of this computer is read.
  const refused = spawnSync(process.execPath, ["--input-type=module", "-e",
    `const { windowsAccountEvidenceSecrets } = await import("${support("install-windows.mts").href}"); process.stdout.write(JSON.stringify(await windowsAccountEvidenceSecrets()));`],
    { encoding: "utf8", windowsHide: true, env });
  assert.equal(refused.stdout, '["made-up-key"]', refused.stderr);
});
