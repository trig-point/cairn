import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { GITHUB_ACCESS_PATH, GITHUB_ACCESS_REVISION_HEADER } from "@cairn/contract";
import { AgentPage } from "../pages/agent.mts";
import { SpawnPage } from "../pages/spawn.mts";
import { harnessRoot } from "./driver-entry.mts";
import { PRELOAD_SOURCE, fixtureIdentity, preloadEnvironment, startFixtureProxy } from "./install-fixture-identity.mts";
import { withSwappedSidecar, type SwapOptions } from "./install-sidecar-swap.mts";
import { loopbackSignIn } from "./loopback-sign-in.mts";
import { runOneComputerPullRequest, type Ask, type Runner } from "./one-computer-pull-request.mts";
import { dayParts, type Part } from "./one-computer.mts";

/** Each wait of the day ends with this, and the day's work ends after it. */
const DAY_CEILING_MS = 15 * 60_000;
/** Each git or gh command has its own, so that cleanup still runs after the day's limit. */
const COMMAND_CEILING_MS = 2 * 60_000;
const KEY_OWNER = "trig-point";

/** `pullRequest` calls `startAgent` once, then asks twice; the second ask means that the commit was the expected one. */
export type DayActions = Readonly<{
  openPage: () => Promise<void>; saveKey: () => Promise<void>; startAgent: () => Promise<Ask>;
  pullRequest: (startAgent: () => Promise<Ask>, opened: () => void) => Promise<void>;
}>;

/** Runs the day in order. The step under way when something throws is the failed one, and the later ones stay untested. */
export async function runDaySteps(actions: DayActions, secrets: readonly string[] = []): Promise<{ parts: Part[]; failure?: Error }> {
  const parts = dayParts();
  let step = "page opened", asks = 0;
  const mark = (outcome: Part["outcome"]) => {
    const found = parts.find(({ part }) => part === step);
    if (found) found.outcome = outcome;
  };
  const passed = (next: string) => {
    mark("passed");
    step = next;
  };
  try {
    await actions.openPage();
    // "GitHub key entered in Settings" isn't built, so the run goes on to the route.
    passed("GitHub key saved");
    await actions.saveKey();
    // The repository's and the key's checks and the clone still belong to "GitHub key saved".
    await actions.pullRequest(async () => {
      passed("agent started on the page");
      const ask = await actions.startAgent();
      passed("file changed and committed");
      return (wanted, prompt) => {
        if (++asks === 2) passed("pull request opened");
        return ask(wanted, prompt);
      };
    }, () => passed(""));
    return { parts };
  } catch (error) {
    mark("failed");
    const where = step ? `at the step "${step}"` : "after its last step";
    return { parts, failure: new Error(`The day failed ${where}: ${describe(error, secrets)}`, { cause: error }) };
  }
}

/** The drivers print only a failure's message, so it carries every cause, without the secrets. */
function describe(error: unknown, secrets: readonly string[]): string {
  const messages: string[] = [];
  const read = (value: unknown) => {
    messages.push(value instanceof Error ? value.message : String(value));
    if (value instanceof AggregateError) value.errors.forEach(read);
    else if (value instanceof Error && value.cause !== undefined) read(value.cause);
  };
  read(error);
  return secrets.filter(Boolean).reduce((text, secret) => text.replaceAll(secret, "[redacted]"), messages.join("; "));
}

type Recorded = Readonly<{ actions: DayActions; record: (parts: Part[]) => Promise<void>; removeKey: () => Promise<void>; secrets: readonly string[] }>;

/** Runs the steps, records them, and removes the saved key, however the steps ended. */
export async function runRecordedDay({ actions, record, removeKey, secrets }: Recorded): Promise<{ parts: Part[]; failure?: Error }> {
  let day: Awaited<ReturnType<typeof runDaySteps>>;
  let removal: Error | undefined;
  try {
    day = await runDaySteps(actions, secrets);
    await record(day.parts);
  } finally {
    await removeKey().catch((error: unknown) => {
      removal = new Error(`The saved GitHub key was not removed: ${describe(error, secrets)}`, { cause: error });
    });
  }
  if (removal === undefined) return day;
  return { parts: day.parts, failure: day.failure ? new AggregateError([day.failure, removal], `${day.failure.message}; ${removal.message}`) : removal };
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

/** Removes the saved key through the same route; does nothing when none is saved. */
export async function removeGitHubKey({ url, origin, assertion, signal }: Omit<KeySave, "key">, send: typeof fetch = fetch): Promise<void> {
  const headers = { "cf-access-jwt-assertion": assertion, origin };
  const listed = await send(`${url}${GITHUB_ACCESS_PATH}`, { headers, signal });
  const revision = listed.headers.get(GITHUB_ACCESS_REVISION_HEADER);
  if (!listed.ok || revision === null) throw new Error(`Settings did not list GitHub access (HTTP ${listed.status})`);
  const { rows } = await listed.json() as { rows: { owner: string }[] };
  if (!rows.some(row => row.owner === KEY_OWNER)) return;
  const removed = await send(`${url}${GITHUB_ACCESS_PATH}`, { method: "POST", signal,
    headers: { ...headers, "content-type": "application/json", [GITHUB_ACCESS_REVISION_HEADER]: revision },
    body: JSON.stringify({ operation: "remove", owner: KEY_OWNER }) });
  if (!removed.ok) throw new Error(`Settings did not remove GitHub access (HTTP ${removed.status})`);
}

/** Runs one git or gh command of the run under a time limit of its own. */
export const commandRunner = (limit: () => AbortSignal = () => AbortSignal.timeout(COMMAND_CEILING_MS)): Runner => async (program, args, env) =>
  (await promisify(execFile)(program, args, { env: { ...process.env, ...env }, signal: limit(), windowsHide: true })).stdout;

/** The key, taken out of its file at once; undefined when the run carried none. */
async function takeKeyFile(file: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  await rm(file);
  return text.trim();
}

type Day = Readonly<{ keyFile: string; configFile: string; answersFile: string; spawnDirectory: string; swap: SwapOptions; record: (parts: Part[]) => Promise<void> }>;

/** The day on an installed Mac, against the swapped copy of the sidecar that trusts this run's operator. */
export async function runOneComputerDay(day: Day): Promise<{ parts: Part[]; failure?: Error }> {
  const key = await takeKeyFile(day.keyFile);
  if (!key) {
    const parts = dayParts("no key");
    if (key === "") parts.find(({ part }) => part === "GitHub key saved")!.outcome = "failed";
    await day.record(parts);
    return { parts, ...key === "" ? { failure: new Error("The test repository's key file is empty") } : {} };
  }
  const repository = Number(process.env.CAIRN_ONE_COMPUTER_REPOSITORY_ID);
  if (!Number.isSafeInteger(repository) || repository <= 0) throw new Error("Set CAIRN_ONE_COMPUTER_REPOSITORY_ID to the test repository's numeric id");
  const { answers } = JSON.parse(await readFile(day.answersFile, "utf8")) as { answers: { nodeId: string } };
  const { sidecar } = JSON.parse(await readFile(day.configFile, "utf8")) as { sidecar: { authToken?: string; allowedOrigins: string[]; access?: { teamDomain?: string; audienceTag?: string } } };
  const passphrase = sidecar.authToken, origin = sidecar.allowedOrigins[0];
  const run = process.env.GITHUB_RUN_ID;
  if (!passphrase || !origin || !run) throw new Error("The installed sidecar or the run is missing a setting");
  const identity = fixtureIdentity(sidecar.access?.teamDomain ?? "", sidecar.access?.audienceTag ?? "", (DAY_CEILING_MS + 20 * 60_000) / 1000);
  const folder = join(day.spawnDirectory, "one-computer"), name = `nightly-${run}-web-day`;
  await mkdir(folder, { recursive: true, mode: 0o700 });
  let proxyPort: number | undefined;
  return withSwappedSidecar(day.swap, async copy => {
    const preload = join(copy, "fixture-preload.mjs");
    await writeFile(preload, PRELOAD_SOURCE, { mode: 0o600 });
    return { nodeArguments: ["--import", pathToFileURL(preload).href], environment: preloadEnvironment(identity), secrets: [identity.assertion, key] };
  }, async swapped => {
    await swapped.recordLanes([name]);
    const proxy = await startFixtureProxy({ upstreamPort: swapped.port, allowedOrigin: origin, assertion: identity.assertion });
    proxyPort = Number(new URL(proxy.url).port);
    const signal = AbortSignal.timeout(DAY_CEILING_MS);
    // The built drivers hold this file, and Playwright lies only beside the journeys package.
    const { chromium } = createRequire(join(harnessRoot, "packages", "journeys", "package.json"))("playwright") as typeof import("playwright");
    const browser = await chromium.launch();
    signal.addEventListener("abort", () => void browser.close(), { once: true });
    try {
      const context = await browser.newContext({ serviceWorkers: "block" });
      context.setDefaultTimeout(DAY_CEILING_MS);
      const page = await context.newPage(), agent = new AgentPage(page);
      const settings = () => ({ url: `http://127.0.0.1:${swapped.port}`, origin, assertion: identity.assertion });
      return await runRecordedDay({ record: day.record, secrets: [key, passphrase, identity.assertion],
        removeKey: () => removeGitHubKey({ ...settings(), signal: AbortSignal.timeout(60_000) }), actions: {
        openPage: () => loopbackSignIn(context, page, { cookie: `${proxy.cookie.name}=${proxy.cookie.value}`, proxyUrl: proxy.url }, passphrase),
        saveKey: () => saveGitHubKey({ ...settings(), key, signal }),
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
        pullRequest: (startAgent, opened) => runOneComputerPullRequest({ folder, settings: { id: repository, key }, run: commandRunner(), startAgent, opened }),
      } });
    } finally {
      await browser.close();
      await proxy.close();
    }
  }, () => proxyPort === undefined ? [] : [proxyPort]);
}
