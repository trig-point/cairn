import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { GITHUB_ACCESS_REVISION_HEADER } from "@cairn/contract";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AgentPage } from "../pages/agent.mts";
import { commandRunner, keepDay, removeGitHubKey, runDaySteps, runOneComputerDay, runRecordedDay, startOneComputerAgent, withBrowser, workLimit, saveGitHubKey, type DayActions } from "../support/one-computer-day.mts";
import { CHECKOUT, COMMIT_STEP, PULL_REQUEST_STEP } from "../support/stand-in-work.mts";

const STEPS = ["page opened", "GitHub key saved", "agent started on the page", "file changed and committed", "pull request opened"];

void test("each one-computer command is approved through the page before its reply", async context => {
  const browser = await chromium.launch();
  context.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<div data-chat-kind="agent" data-chat-side="left"></div>
    <textarea role="combobox" aria-label="Message to the agent"></textarea><button data-walk="agent-send">Send</button>
    <script>
      let step = 0;
      document.querySelector('[data-walk="agent-send"]').onclick = () => {
        step++;
        const box = document.createElement('section');
        box.setAttribute('role', 'region'); box.setAttribute('aria-label', 'Question');
        box.innerHTML = '<textarea aria-label="Answer question"></textarea><button>Answer</button>';
        document.body.append(box);
        box.querySelector('button').onclick = () => {
          if (box.querySelector('textarea').value !== 'Yes') return;
          box.remove(); document.querySelector('[data-chat-kind]').textContent = 'Step ' + step + ' done.';
        };
      };
    </script>`);
  const agent = new AgentPage(page);
  assert.equal(await agent.askWork(COMMIT_STEP, "first"), COMMIT_STEP.done);
  assert.equal(await agent.askWork(PULL_REQUEST_STEP, "second"), PULL_REQUEST_STEP.done);
  const withoutQuestion = await browser.newPage();
  await withoutQuestion.setContent(`<textarea role="combobox" aria-label="Message to the agent"></textarea>
    <button data-walk="agent-send">Send</button><div data-chat-kind="agent" data-chat-side="left"></div>
    <script>document.querySelector('[data-walk="agent-send"]').onclick = () => {
      document.querySelector('[data-chat-kind]').textContent = 'Step 1 done.';
    };</script>`);
  await assert.rejects(new AgentPage(withoutQuestion).askWork(COMMIT_STEP, "first"), /without a permission question/u);
});

void test("an unanswered permission fails the named step with question box evidence when its timer expires", async context => {
  const browser = await chromium.launch();
  context.after(() => browser.close());
  const page = await browser.newPage();
  const leaked = `${["github", "pat", ""].join("_")}11ABCDEFG_0123456789`;
  await page.setContent(`<textarea role="combobox" aria-label="Message to the agent"></textarea><button data-walk="agent-send">Send</button>
    <div id="notices"></div><div class="xterm-rows" style="width:640px;height:384px"><div>r1</div><div>r2</div></div>
    <script>
      document.querySelector('[data-walk="agent-send"]').onclick = () => {
        const box = document.createElement('section');
        box.setAttribute('role', 'region'); box.setAttribute('aria-label', 'Question');
        box.setAttribute('data-question-box', '');
        box.innerHTML = '<span>question</span><label>Answer question</label><textarea id="answer-q-1" aria-label="Answer question" placeholder="Type a choice from the terminal"></textarea><button>Answer</button>';
        box.querySelector('button').onclick = () => {
          document.body.dataset.answered = 'yes';
          document.getElementById('notices').innerHTML = '<span data-outcome="" role="status" title="Answer does not match an available option ' + ${JSON.stringify(leaked)} + '">Answer refused</span>';
        };
        document.body.append(box);
      };
    </script>`);
  let expire: (() => void) | undefined;
  let milliseconds = 0;
  const result = new AgentPage(page).askWork(COMMIT_STEP, "first", (callback, duration) => {
    expire = callback;
    milliseconds = duration;
    return () => undefined;
  });
  void result.catch((error: unknown) => error);
  await page.waitForFunction(() => document.body.dataset.answered === "yes");
  assert.ok(expire, "the answer timer did not start");
  assert.ok(milliseconds > 0 && milliseconds <= 60_000);
  expire();
  await assert.rejects(result, error => {
    const message = (error as Error).message;
    assert.match(message, /^Agent waits for an answer on the page during One-computer test, step 1: /u);
    assert.match(message, /id: q-1; change: same-question;/u);
    assert.match(message, /field: placeholder="Type a choice from the terminal" disabled=false/u);
    assert.match(message, /buttons: Answer \(disabled=false\)/u);
    assert.match(message, /notice: Answer refused \(Answer does not match an available option \[redacted\]\)/u);
    assert.match(message, /viewport: \d+x\d+/u);
    assert.match(message, /terminal: 640x384px rows=2/u);
    assert.ok(!message.includes(leaked), `leaked token in: ${message}`);
    return true;
  });
  await page.close();

  const blocked = await browser.newPage();
  await blocked.setContent(`<textarea role="combobox" aria-label="Message to the agent"></textarea><button data-walk="agent-send">Send</button>
    <script>
      document.querySelector('[data-walk="agent-send"]').onclick = () => {
        const box = document.createElement('section');
        box.setAttribute('role', 'region'); box.setAttribute('aria-label', 'Question');
        box.innerHTML = '<textarea aria-label="Answer question"></textarea><button disabled>Answer</button>';
        box.querySelector('button').onclick = () => { document.body.dataset.lateAnswer = 'yes'; };
        document.body.append(box);
      };
    </script>`);
  let expireBlocked: (() => void) | undefined;
  const blockedResult = new AgentPage(blocked).askWork(COMMIT_STEP, "first", callback => {
    expireBlocked = callback;
    return () => undefined;
  });
  void blockedResult.catch((error: unknown) => error);
  await blocked.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[aria-label="Answer question"]')?.value === "Yes");
  assert.ok(expireBlocked);
  expireBlocked();
  await assert.rejects(blockedResult, error => {
    const message = (error as Error).message;
    assert.match(message, /Agent waits for an answer on the page/u);
    assert.match(message, /buttons: Answer \(disabled=true\)/u);
    return true;
  });
  if (!blocked.isClosed()) {
    await blocked.getByRole("button", { name: "Answer" }).evaluate((button: HTMLButtonElement) => { button.disabled = false; });
    await blocked.waitForFunction(() => document.body.dataset.lateAnswer === "yes");
  }
  assert.equal(blocked.isClosed(), true, "the pending answer must end at the deadline");
});

void test("an unexpected question fails with its redacted text and is not answered", async context => {
  const browser = await chromium.launch();
  context.after(() => browser.close());
  const urlSecret = "invented-url-value";
  const cases = [
    { name: "queued Codex question", html: '<p>Codex has a queued question</p><button>Open</button>', expect: /Codex has a queued question/u },
    { name: "free-text question", html: `<label>Answer question</label><textarea aria-label="Answer question" placeholder="Type an answer"></textarea><button>Answer</button>`, expect: /placeholder="Type an answer"/u },
    { name: "unexpected prompt text", html: `<p>Authorize https://x-access-token:${urlSecret}@127.0.0.1/repo?</p><textarea aria-label="Answer question" placeholder="Type a choice from the terminal"></textarea><button>Answer</button>`, expect: /Authorize https:\/\/x-access-token:\[redacted\]@127\.0\.0\.1\/repo\?/u },
  ];
  for (const { name, html, expect } of cases) {
    const page = await browser.newPage();
    await page.setContent(`<textarea role="combobox" aria-label="Message to the agent"></textarea><button data-walk="agent-send">Send</button>
      <script>
        document.querySelector('[data-walk="agent-send"]').onclick = () => {
          const box = document.createElement('section');
          box.setAttribute('role', 'region'); box.setAttribute('aria-label', 'Question');
          box.innerHTML = ${JSON.stringify(html)};
          const button = box.querySelector('button');
          if (button) button.onclick = () => { document.body.dataset.clicked = 'yes'; };
          document.body.append(box);
        };
      </script>`);
    await assert.rejects(new AgentPage(page).askWork(PULL_REQUEST_STEP, "second"), error => {
      const message = (error as Error).message;
      assert.match(message, /^Unexpected question during One-computer test, step 2:/u, name);
      assert.match(message, expect, name);
      assert.ok(!message.includes(urlSecret), `${name}: leaked secret in ${message}`);
      return true;
    });
    assert.equal(await page.evaluate(() => document.body.dataset.clicked ?? "no"), "no", name);
    assert.equal(await page.evaluate(() => document.querySelector<HTMLTextAreaElement>("section textarea")?.value ?? ""), "", name);
    await page.close();
  }
});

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
    pullRequest: async (startAgent, opened) => {
      await step("checks")();
      const ask = await startAgent();
      await ask(COMMIT_STEP, "one");
      await ask(PULL_REQUEST_STEP, "two");
      opened();
      await step("removal")();
    },
  };
}

void test("a day step made to fail is named as failed, and the steps after it stay not tested", async () => {
  for (const broken of [undefined, ...STEPS]) {
    const { parts, failure } = await runDaySteps(day(broken));
    const at = broken === undefined ? STEPS.length : STEPS.indexOf(broken);
    const outcomes = STEPS.map((_, index) => index < at ? "passed" : index === at ? "failed" : "not tested");
    assert.deepEqual(parts.map(({ outcome }) => outcome), [outcomes[0], "not built yet", ...outcomes.slice(1), "not built yet", "not built yet", "not built yet"], broken);
    assert.equal(failure?.message, broken && `The day failed at the step "${broken}": made to fail`);
  }
});

void test("an agent failure captures its screen before the pull request cleanup", async () => {
  const order: string[] = [];
  const actions: DayActions = {
    ...day(),
    startAgent: () => Promise.resolve(() => Promise.reject(new Error("agent waiting"))),
    captureFailure: () => Promise.resolve(void order.push("captured")),
    pullRequest: async startAgent => {
      try {
        const ask = await startAgent();
        await ask(COMMIT_STEP, "first");
      } finally {
        order.push("cleaned up");
      }
    },
  };
  const result = await runDaySteps(actions);
  assert.deepEqual(order, ["captured", "cleaned up"]);
  assert.match(result.failure!.message, /agent waiting/u);
  const outcomes: { failure: string; captures: string[]; step: string | undefined }[] = [];
  for (const failure of ["Step 1 failed.", "wrong commit", "wrong pull request"]) {
    const captures: string[] = [], actions = day();
    const failed = await runDaySteps({ ...actions,
      startAgent: failure === "Step 1 failed." ? () => Promise.resolve(wanted => Promise.resolve(wanted.failed)) : actions.startAgent,
      captureFailure: () => Promise.resolve(void captures.push("captured")),
      pullRequest: async startAgent => {
        const ask = await startAgent();
        if (await ask(COMMIT_STEP, "first") !== COMMIT_STEP.done) throw new Error(COMMIT_STEP.failed);
        if (failure === "wrong pull request") await ask(PULL_REQUEST_STEP, "second");
        throw new Error(failure);
      } });
    outcomes.push({ failure, captures, step: failed.parts.find(part => part.outcome === "failed")?.part });
    assert.match(failed.failure!.message, new RegExp(failure.replaceAll(".", "\\."), "u"));
  }
  assert.deepEqual(outcomes, [
    { failure: "Step 1 failed.", captures: ["captured"], step: "file changed and committed" },
    { failure: "wrong commit", captures: ["captured"], step: "file changed and committed" },
    { failure: "wrong pull request", captures: ["captured"], step: "pull request opened" },
  ]);
});

void test("a failed check before the agent is the key step's, a failed removal of the branch is no step's, and no secret is repeated", async () => {
  const checks = await runDaySteps(day("checks"));
  assert.equal(checks.parts.find(({ outcome }) => outcome === "failed")?.part, "GitHub key saved");
  const removal = await runDaySteps(day("removal"));
  assert.deepEqual(removal.parts.filter(({ outcome }) => outcome === "passed").map(({ part }) => part), STEPS);
  assert.equal(removal.failure?.message, "The day failed after its last step: made to fail");
  const caused = { ...day(), openPage: () => Promise.reject(new Error("fill refused", { cause: new Error("made-up-key was quoted") })) };
  assert.equal((await runDaySteps(caused, ["made-up-key"])).failure?.message, 'The day failed at the step "page opened": fill refused; [redacted] was quoted');
});

void test("the steps are recorded and then the key is removed, after a pass and after a failure, and a failed removal is red", async () => {
  for (const broken of [undefined, "page opened"]) {
    const order: string[] = [];
    const record = () => Promise.resolve(void order.push("recorded"));
    const { failure } = await runRecordedDay({ actions: day(broken), record, secrets: [], removeKey: () => Promise.resolve(void order.push("removed")) });
    assert.deepEqual([order, failure === undefined], [["recorded", "removed"], broken === undefined]);
  }
  const kept = await runRecordedDay({ actions: day(), record: () => Promise.resolve(), secrets: [], removeKey: () => Promise.reject(new Error("HTTP 409")) });
  assert.equal(kept.failure?.message, "The saved GitHub key was not removed: HTTP 409");
});

void test("the saved key is removed with the listed revision, and nothing is sent when none is saved", async () => {
  for (const [rows, bodies] of [[[{ owner: "trig-point" }], [JSON.stringify({ operation: "remove", owner: "trig-point" })]], [[], []]] as const) {
    const sent: unknown[] = [];
    await removeGitHubKey({ url: "http://127.0.0.1:1", origin: "http://127.0.0.1:2", assertion: "made-up-assertion", saved: false, signal: new AbortController().signal }, (_url, init) => {
      if (init?.method === "POST") sent.push(init.body);
      return Promise.resolve(Response.json({ rows }, { headers: { [GITHUB_ACCESS_REVISION_HEADER]: "listed" } }));
    });
    assert.deepEqual(sent, bodies);
  }
  const unlisted = () => Promise.resolve(Response.json({ rows: [] }, { headers: { [GITHUB_ACCESS_REVISION_HEADER]: "listed" } }));
  await assert.rejects(removeGitHubKey({ url: "http://127.0.0.1:1", origin: "http://127.0.0.1:2", assertion: "made-up-assertion", saved: true, signal: new AbortController().signal }, unlisted),
    { message: "Settings does not list the key this day saved" });
});

void test("a failure outside the steps is written with the first step failed, and a later failure hides no earlier one", async () => {
  const written: string[] = [];
  const record = (parts: { part: string; outcome: string }[]) => Promise.resolve(void written.push(parts.filter(({ outcome }) => outcome === "failed").map(({ part }) => part).join()));
  const early = await keepDay(record, ["made-up-key"], () => Promise.reject(new Error("made-up-key would not start")));
  assert.deepEqual([written, early.failure?.message], [["page opened"], "The day failed: [redacted] would not start"]);
  const late = await keepDay(record, [], async (keptRecord, keep) => {
    keep(await runRecordedDay({ actions: day("agent started on the page"), record: keptRecord, secrets: [], removeKey: () => Promise.resolve() }));
    throw new Error("the restore failed");
  });
  assert.deepEqual([written.slice(1), late.failure?.message], [["agent started on the page"], 'The day failed at the step "agent started on the page": made to fail; the restore failed']);
  const unwritten = await runRecordedDay({ actions: day(), secrets: [], record: () => Promise.reject(new Error("disk full")), removeKey: () => Promise.reject(new Error("HTTP 409")) });
  assert.equal(unwritten.failure?.message, "The day's steps were not written: disk full; The saved GitHub key was not removed: HTTP 409");
});

void test("the proxy is closed when the browser does not start, and both are closed after the work fails", async () => {
  const closed: string[] = [];
  const started = (name: string) => () => Promise.resolve({ close: () => Promise.resolve(void closed.push(name)) });
  await assert.rejects(withBrowser(started("proxy"), () => Promise.reject(new Error("no browser")), () => Promise.resolve()), { message: "no browser" });
  assert.deepEqual(closed.splice(0), ["proxy"]);
  await assert.rejects(withBrowser(started("proxy"), started("browser"), () => Promise.reject(new Error("day"))), { message: "day" });
  assert.deepEqual(closed, ["browser", "proxy"]);
});

void test("a command of the day's work has ended once the day has", () => {
  const ending = new AbortController(), limit = workLimit(ending.signal);
  assert.equal(limit().aborted, false);
  ending.abort();
  assert.equal(limit().aborted, true);
});

void test("each command has a limit of its own, so one that ran out does not stop the cleanup", async () => {
  const limits = [AbortSignal.abort(), new AbortController().signal];
  const run = commandRunner(() => limits.shift()!);
  await assert.rejects(run(process.execPath, ["-e", ""], {}), { name: "AbortError" });
  assert.equal(await run(process.execPath, ["-e", "process.stdout.write('removed')"], {}), "removed");
});

void test("a run without a key file starts nothing and says so, and an empty one or an unset repository fails", async context => {
  const folder = await mkdtemp(join(tmpdir(), "one-computer-nokey-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const recorded: string[] = [], keyFile = join(folder, "one-computer.key"), missing = join(folder, "not-read");
  const run = () => runOneComputerDay({ keyFile, configFile: missing, answersFile: missing, spawnDirectory: missing, swap: { configPath: missing, environment: {}, stateDirectory: missing },
    record: parts => Promise.resolve(void recorded.push(parts.map(({ outcome, detail }) => `${outcome} ${detail ?? ""}`).join(","))) });
  assert.equal((await run()).failure, undefined);
  assert.match(recorded[0]!, /^not tested no key,not built yet CAI-7554,not tested no key,/u);
  await writeFile(keyFile, "\n");
  assert.equal((await run()).failure?.message, "The test repository's key file is empty");
  await writeFile(keyFile, "made-up-key");
  const before = process.env.CAIRN_ONE_COMPUTER_REPOSITORY_ID;
  delete process.env.CAIRN_ONE_COMPUTER_REPOSITORY_ID;
  context.after(() => { if (before !== undefined) process.env.CAIRN_ONE_COMPUTER_REPOSITORY_ID = before; });
  assert.equal((await run()).failure?.message, "The day failed: Set CAIRN_ONE_COMPUTER_REPOSITORY_ID to the test repository's numeric id");
  assert.match(recorded.at(-1)!, /^failed /u);
  await assert.rejects(readFile(keyFile), { code: "ENOENT" });
});

void test("the key is saved with the listed revision by the run's operator, and a refusal never repeats it", async () => {
  const sent: { url: string; init: RequestInit }[] = [], key = "made-up-key";
  const answer = (status: number, saved = "readable"): typeof fetch => (url, init) => {
    sent.push({ url: url as string, init: init! });
    return Promise.resolve(init?.method === "POST" ? Response.json({ rows: [{ owner: "trig-point", status: saved }] }, { status })
      : Response.json({ rows: [] }, { headers: { [GITHUB_ACCESS_REVISION_HEADER]: "listed" } }));
  };
  const save = { url: "http://127.0.0.1:1", origin: "http://127.0.0.1:2", assertion: "made-up-assertion", key, signal: new AbortController().signal };
  await saveGitHubKey(save, answer(200));
  const headers = sent[1]!.init.headers as Record<string, string>;
  assert.deepEqual([headers.origin, headers["cf-access-jwt-assertion"], sent[1]!.init.body],
    ["http://127.0.0.1:2", "made-up-assertion", JSON.stringify({ operation: "add", owner: "trig-point", token: key })]);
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

void test("the one-computer agent starts inside the cloned checkout so Cairn attaches its GitHub relay", async () => {
  const seen: { nodeId: string; name: string; settled: boolean; directory: string | undefined; showedChat: boolean } = {
    nodeId: "", name: "", settled: false, directory: undefined, showedChat: false,
  };
  const spawn = { startLane: (nodeId: string, name: string, settled = true, options: { directory?: string } = {}) => {
    seen.nodeId = nodeId; seen.name = name; seen.settled = settled; seen.directory = options.directory;
    return Promise.resolve();
  } };
  const agent = { showChat: () => { seen.showedChat = true; return Promise.resolve(); }, askWork: (wanted: { done: string }) => Promise.resolve(wanted.done) };
  const ask = await startOneComputerAgent(spawn, agent, "node-1", "nightly-1-web-day", "/work/one-computer");
  assert.deepEqual(seen, { nodeId: "node-1", name: "nightly-1-web-day", settled: true, directory: join("/work/one-computer", CHECKOUT), showedChat: true });
  assert.equal(await ask(COMMIT_STEP, "first"), COMMIT_STEP.done);
});
