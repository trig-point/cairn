import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { GITHUB_ACCESS_PATH, GITHUB_ACCESS_REVISION_HEADER } from "@cairn/contract";
import { AgentPage } from "../pages/agent.mts";
import { SpawnPage } from "../pages/spawn.mts";
import { PRELOAD_SOURCE, fixtureIdentity, preloadEnvironment, startFixtureProxy } from "./install-fixture-identity.mts";
import { withSwappedSidecar, type SwapOptions } from "./install-sidecar-swap.mts";
import { loopbackSignIn } from "./loopback-sign-in.mts";
import { runOneComputerPullRequest, type Ask, type Runner } from "./one-computer-pull-request.mts";
import { dayParts, type Part } from "./one-computer.mts";

/** Each wait of the day ends with this, and so does the day as a whole. */
const DAY_CEILING_MS = 15 * 60_000;
const KEY_OWNER = "trig-point";

/** `pullRequest` calls `startAgent` once, then asks twice; the second ask means that the commit was the expected one. */
export type DayActions = Readonly<{
  openPage: () => Promise<void>; saveKey: () => Promise<void>; startAgent: () => Promise<Ask>;
  pullRequest: (startAgent: () => Promise<Ask>) => Promise<void>;
}>;

/** Runs the day in order. The step under way when something throws is the failed one, and the later ones stay untested. */
export async function runDaySteps(actions: DayActions): Promise<{ parts: Part[]; failure?: Error }> {
  const parts = dayParts();
  let step = "page opened", asks = 0;
  const passed = (next: string) => {
    parts.find(({ part }) => part === step)!.outcome = "passed";
    step = next;
  };
  try {
    await actions.openPage();
    // "GitHub key entered in Settings" isn't built, so the run goes on to the route.
    passed("GitHub key saved");
    await actions.saveKey();
    passed("agent started on the page");
    await actions.pullRequest(async () => {
      const ask = await actions.startAgent();
      passed("file changed and committed");
      return (wanted, prompt) => {
        if (++asks === 2) passed("pull request opened");
        return ask(wanted, prompt);
      };
    });
    passed("");
    return { parts };
  } catch (error) {
    parts.find(({ part }) => part === step)!.outcome = "failed";
    return { parts, failure: new Error(`The day failed at the step "${step}"`, { cause: error }) };
  }
}

type KeySave = Readonly<{ url: string; origin: string; assertion: string; key: string; signal: AbortSignal }>;

/** Saves the key through the route behind Settings. The page saves over HTTPS only, and the run's page is loopback HTTP. */
export async function saveGitHubKey({ url, origin, assertion, key, signal }: KeySave, send: typeof fetch = fetch): Promise<void> {
  const headers = { "cf-access-jwt-assertion": assertion, origin };
  const listed = await send(`${url}${GITHUB_ACCESS_PATH}`, { headers, signal });
  const revision = listed.headers.get(GITHUB_ACCESS_REVISION_HEADER);
  if (!listed.ok || revision === null) throw new Error(`Settings did not list GitHub access (HTTP ${listed.status})`);
  const saved = await send(`${url}${GITHUB_ACCESS_PATH}`, { method: "POST", signal,
    headers: { ...headers, "content-type": "application/json", [GITHUB_ACCESS_REVISION_HEADER]: revision },
    body: JSON.stringify({ operation: "add", owner: KEY_OWNER, token: key }) });
  if (!saved.ok) throw new Error(`Settings did not save GitHub access (HTTP ${saved.status})`);
  const { rows } = await saved.json() as { rows: { owner: string; status: string }[] };
  const status = rows.find(row => row.owner === KEY_OWNER)?.status;
  if (status !== "readable") throw new Error(`The saved GitHub access is ${status ?? "missing"}`);
}

async function readDayKey(file: string): Promise<string> {
  const key = (await readFile(file, "utf8")).trim();
  await rm(file);
  if (!key) throw new Error("The test repository's key file is empty");
  return key;
}

type Day = Readonly<{ keyFile: string; configFile: string; answersFile: string; spawnDirectory: string; swap: SwapOptions }>;

/** The day on an installed Mac, against the swapped copy of the sidecar that trusts this run's operator. */
export async function runOneComputerDay(day: Day): Promise<{ parts: Part[]; failure?: Error }> {
  const { answers } = JSON.parse(await readFile(day.answersFile, "utf8")) as { answers: { nodeId: string } };
  const { sidecar } = JSON.parse(await readFile(day.configFile, "utf8")) as { sidecar: { authToken?: string; allowedOrigins: string[]; access?: { teamDomain?: string; audienceTag?: string } } };
  const passphrase = sidecar.authToken, origin = sidecar.allowedOrigins[0];
  const run = process.env.GITHUB_RUN_ID, repository = Number(process.env.CAIRN_ONE_COMPUTER_REPOSITORY_ID);
  if (!passphrase || !origin || !run) throw new Error("The installed sidecar or the run is missing a setting");
  const identity = fixtureIdentity(sidecar.access?.teamDomain ?? "", sidecar.access?.audienceTag ?? "", (DAY_CEILING_MS + 20 * 60_000) / 1000);
  const folder = join(day.spawnDirectory, "one-computer"), name = `nightly-${run}-web-day`;
  await mkdir(folder, { recursive: true, mode: 0o700 });
  return withSwappedSidecar(day.swap, async copy => {
    const preload = join(copy, "fixture-preload.mjs");
    await writeFile(preload, PRELOAD_SOURCE, { mode: 0o600 });
    return { nodeArguments: ["--import", pathToFileURL(preload).href], environment: preloadEnvironment(identity), secrets: [identity.assertion] };
  }, async swapped => {
    await swapped.recordLanes([name]);
    const proxy = await startFixtureProxy({ upstreamPort: swapped.port, allowedOrigin: origin, assertion: identity.assertion });
    const signal = AbortSignal.timeout(DAY_CEILING_MS);
    // Loaded here: the built drivers hold this file, and only the guest has Playwright.
    const browser = await (await import("playwright")).chromium.launch();
    signal.addEventListener("abort", () => void browser.close(), { once: true });
    try {
      const context = await browser.newContext({ serviceWorkers: "block" });
      context.setDefaultTimeout(DAY_CEILING_MS);
      const page = await context.newPage(), agent = new AgentPage(page);
      let key = "";
      const run: Runner = async (program, args, env) => (await promisify(execFile)(program, args, { env: { ...process.env, ...env }, signal, windowsHide: true })).stdout;
      return await runDaySteps({
        openPage: () => loopbackSignIn(context, page, { cookie: `${proxy.cookie.name}=${proxy.cookie.value}`, proxyUrl: proxy.url }, passphrase),
        saveKey: async () => {
          key = await readDayKey(day.keyFile);
          await saveGitHubKey({ url: `http://127.0.0.1:${swapped.port}`, origin, assertion: identity.assertion, key, signal });
        },
        startAgent: async () => {
          await new SpawnPage(page, new URL(page.url()).origin).startLane(answers.nodeId, name, true, { directory: folder });
          await agent.showChat();
          return async (wanted, prompt) => {
            await agent.sendPrompt(prompt);
            const said = (text: string) => page.locator('[data-chat-kind="agent"][data-chat-side="left"]').filter({ hasText: text });
            const reply = said(wanted.done).or(said(wanted.failed)).first();
            await reply.waitFor();
            return (await reply.innerText()).includes(wanted.done) ? wanted.done : wanted.failed;
          };
        },
        pullRequest: startAgent => runOneComputerPullRequest({ folder, settings: { id: repository, key }, run, startAgent }),
      });
    } finally {
      await browser.close();
      await proxy.close();
    }
  }, () => []);
}
