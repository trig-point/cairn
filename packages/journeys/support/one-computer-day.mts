import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { GITHUB_ACCESS_PATH, GITHUB_ACCESS_REVISION_HEADER } from "@cairn/contract";
import { AgentPage } from "../pages/agent.mts";
import { SpawnPage } from "../pages/spawn.mts";
import { harnessRoot } from "./driver-entry.mts";
import { captureBrowserPane } from "./install-access.mts";
import { PRELOAD_SOURCE, fixtureIdentity, preloadEnvironment, startFixtureProxy } from "./install-fixture-identity.mts";
import { withSwappedSidecar, type SwapOptions } from "./install-sidecar-swap.mts";
import { loopbackSignIn } from "./loopback-sign-in.mts";
import { runOneComputerPullRequest, type Ask, type Runner } from "./one-computer-pull-request.mts";
import { dayParts, type Part } from "./one-computer.mts";
import { CHECKOUT } from "./stand-in-work.mts";

/** Starts the one-computer agent inside the cloned checkout so Cairn attaches its GitHub relay. */
export async function startOneComputerAgent(
  spawn: Pick<SpawnPage, "startLane">,
  agent: Pick<AgentPage, "showChat" | "askWork">,
  nodeId: string, name: string, folder: string,
): Promise<Ask> {
  await spawn.startLane(nodeId, name, true, { directory: join(folder, CHECKOUT) });
  await agent.showChat();
  return (wanted, prompt) => agent.askWork(wanted, prompt);
}

/** Each wait of the day ends with this, and the day's work ends after it. */
const DAY_CEILING_MS = 15 * 60_000;
/** Each git or gh command has its own; only the day's work also ends with the day. */
const COMMAND_CEILING_MS = 2 * 60_000;
const KEY_OWNER = "trig-point";

/** `pullRequest` calls `startAgent` once, then asks twice; the second ask means that the commit was the expected one. */
export type DayActions = Readonly<{
  openPage: () => Promise<void>; saveKey: () => Promise<void>; startAgent: () => Promise<Ask>;
  pullRequest: (startAgent: () => Promise<Ask>, opened: () => void) => Promise<void>;
  captureFailure?: () => Promise<void>;
}>;

/** Runs the day in order. The step under way when something throws is the failed one, and the later ones stay untested. */
export async function runDaySteps(actions: DayActions, secrets: readonly string[] = []): Promise<{ parts: Part[]; failure?: Error }> {
  const parts = dayParts();
  let step = "page opened", asks = 0, agentStarted = false;
  let capture: Promise<void> | undefined;
  const captureFailure = () => capture ??= Promise.resolve().then(() => actions.captureFailure?.());
  const mark = (outcome: Part["outcome"]) => {
    const found = parts.find(({ part }) => part === step);
    if (found) found.outcome = outcome;
  };
  const passed = (next: string) => {
    mark("passed");
    step = next;
  };
  const agentWork = async <Value,>(work: () => Promise<Value>): Promise<Value> => {
    try { return await work(); }
    catch (error) {
      try { await captureFailure(); }
      catch (captureError) { throw new AggregateError([error, captureError], "Agent failed and its screen could not be saved"); }
      throw error;
    }
  };
  try {
    await actions.openPage();
    // "GitHub key entered in Settings" isn't built, so the run goes on to the route.
    passed("GitHub key saved");
    await actions.saveKey();
    // The repository's and the key's checks and the clone still belong to "GitHub key saved".
    await actions.pullRequest(async () => {
      passed("agent started on the page");
      agentStarted = true;
      const ask = await agentWork(actions.startAgent);
      passed("file changed and committed");
      return (wanted, prompt) => {
        if (++asks === 2) passed("pull request opened");
        return agentWork(() => ask(wanted, prompt));
      };
    }, () => passed(""));
    return { parts };
  } catch (error) {
    mark("failed");
    const where = step ? `at the step "${step}"` : "after its last step";
    let failure = error;
    if (agentStarted && capture === undefined) {
      try { await captureFailure(); }
      catch (captureError) { failure = new AggregateError([error, captureError], "Agent failed and its screen could not be saved"); }
    }
    return { parts, failure: new Error(`The day failed ${where}: ${describe(failure, secrets)}`, { cause: failure }) };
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

type DayResult = { parts: Part[]; failure?: Error };
type WriteParts = (parts: Part[]) => Promise<void>;
type Recorded = Readonly<{ actions: DayActions; record: WriteParts; removeKey: () => Promise<void>; secrets: readonly string[] }>;

/** One error whose message names every one of them. */
function joined(failures: readonly Error[]): Error | undefined {
  return failures.length < 2 ? failures[0] : new AggregateError(failures, failures.map(({ message }) => message).join("; "));
}

/** Runs the steps, records them, and removes the saved key, however the steps ended. */
export async function runRecordedDay({ actions, record, removeKey, secrets }: Recorded): Promise<DayResult> {
  const day = await runDaySteps(actions, secrets);
  const failures = day.failure ? [day.failure] : [];
  const failed = (what: string) => (error: unknown) => void failures.push(new Error(`${what}: ${describe(error, secrets)}`, { cause: error }));
  await record(day.parts).catch(failed("The day's steps were not written"));
  await removeKey().catch(failed("The saved GitHub key was not removed"));
  const failure = joined(failures);
  return { parts: day.parts, ...failure && { failure } };
}

/** Writes the steps with the failed one named, whatever fails in `work`; `keep` holds what the steps found against a later failure. */
export async function keepDay(record: WriteParts, secrets: readonly string[], work: (record: WriteParts, keep: (day: DayResult) => void) => Promise<DayResult>): Promise<DayResult> {
  let written: Part[] | undefined, kept: DayResult | undefined;
  try {
    return await work(async parts => { await record(parts); written = parts; }, day => { kept = day; });
  } catch (error) {
    const later = new Error(`${kept?.failure ? "" : "The day failed: "}${describe(error, secrets)}`, { cause: error });
    const failures = kept?.failure ? [kept.failure, later] : [later];
    let parts = written ?? kept?.parts;
    if (!parts) {
      parts = dayParts();
      parts.find(({ part }) => part === "page opened")!.outcome = "failed";
    }
    if (!written) await record(parts).catch((unwritten: unknown) => failures.push(new Error(`The day's steps were not written: ${describe(unwritten, secrets)}`, { cause: unwritten })));
    return { parts, failure: joined(failures)! };
  }
}

/** Starts the proxy and then the browser, and closes whatever started, however `work` or a start ends. */
export async function withBrowser<Proxy extends { close(): Promise<unknown> }, Browser extends { close(): Promise<unknown> }, Value>(
  startProxy: () => Promise<Proxy>, launch: () => Promise<Browser>, work: (proxy: Proxy, browser: Browser) => Promise<Value>): Promise<Value> {
  const proxy = await startProxy();
  try {
    const browser = await launch();
    try { return await work(proxy, browser); }
    finally { await browser.close(); }
  } finally {
    await proxy.close();
  }
}

/** The limit of a command that does the day's work: its own, or the day's end if that comes first. */
export const workLimit = (day: AbortSignal, ceiling = COMMAND_CEILING_MS) => () => AbortSignal.any([day, AbortSignal.timeout(ceiling)]);

type KeySave = Readonly<{ url: string; origin: string; assertion: string; key: string; signal: AbortSignal }>;

/** Uses the fixture's Access assertion and configured origin to save the key through Settings. */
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

/** Removes the saved key through the same route. None listed is fine only when this day saved none: a locked keychain reads as empty. */
export async function removeGitHubKey({ url, origin, assertion, signal, saved }: Omit<KeySave, "key"> & Readonly<{ saved: boolean }>, send: typeof fetch = fetch): Promise<void> {
  const headers = { "cf-access-jwt-assertion": assertion, origin };
  const listed = await send(`${url}${GITHUB_ACCESS_PATH}`, { headers, signal });
  const revision = listed.headers.get(GITHUB_ACCESS_REVISION_HEADER);
  if (!listed.ok || revision === null) throw new Error(`Settings did not list GitHub access (HTTP ${listed.status})`);
  const { rows } = await listed.json() as { rows: { owner: string }[] };
  if (!rows.some(row => row.owner === KEY_OWNER)) {
    if (saved) throw new Error("Settings does not list the key this day saved");
    return;
  }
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
  const secrets = [key];
  return keepDay(day.record, secrets, (record, keep) => keyedDay({ ...day, record }, key, secrets, keep));
}

async function keyedDay(day: Day, key: string, secrets: string[], keep: (result: DayResult) => void): Promise<DayResult> {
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
  secrets.push(passphrase, identity.assertion);
  let proxyPort: number | undefined;
  return withSwappedSidecar(day.swap, async copy => {
    const preload = join(copy, "fixture-preload.mjs");
    await writeFile(preload, PRELOAD_SOURCE, { mode: 0o600 });
    return { nodeArguments: ["--import", pathToFileURL(preload).href], environment: preloadEnvironment(identity), secrets: [identity.assertion, key] };
  }, async swapped => {
    await swapped.recordLanes([name]);
    const signal = AbortSignal.timeout(DAY_CEILING_MS);
    // The built drivers hold this file, and Playwright lies only beside the journeys package.
    const { chromium } = createRequire(join(harnessRoot, "packages", "journeys", "package.json"))("playwright") as typeof import("playwright");
    return withBrowser(() => startFixtureProxy({ upstreamPort: swapped.port, allowedOrigin: origin, assertion: identity.assertion }), () => chromium.launch(), async (proxy, browser) => {
      proxyPort = Number(new URL(proxy.url).port);
      const context = await browser.newContext({ serviceWorkers: "block" });
      context.setDefaultTimeout(DAY_CEILING_MS);
      const page = await context.newPage(), agent = new AgentPage(page);
      const settings = () => ({ url: `http://127.0.0.1:${swapped.port}`, origin, assertion: identity.assertion });
      let saved = false;
      let capture: Promise<void> | undefined;
      const captureFailure = () => capture ??= captureBrowserPane({ ...process.env,
        CAIRN_INSTALLED_HERDR_TOOLS: join(homedir(), ".local", "share", "cairn", "tools"),
        CAIRN_INSTALLED_HERDR_CONFIG_HOME: day.swap.environment.XDG_CONFIG_HOME,
        CAIRN_INSTALLED_PANES_LOG: join(day.swap.stateDirectory, "panes-one-computer.log") }, { name, kind: "claude" }, undefined, secrets);
      const onAbort = () => {
        void captureFailure().catch((error: unknown) => console.error("Agent screen capture failed", error))
          .finally(() => browser.close()).catch((error: unknown) => console.error("Browser close failed", error));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const result = await runRecordedDay({ record: day.record, secrets,
        removeKey: () => removeGitHubKey({ ...settings(), saved, signal: AbortSignal.timeout(60_000) }), actions: {
        captureFailure,
        openPage: () => loopbackSignIn(context, page, { cookie: `${proxy.cookie.name}=${proxy.cookie.value}`, proxyUrl: proxy.url }, passphrase),
        saveKey: async () => {
          await saveGitHubKey({ ...settings(), key, signal });
          saved = true;
        },
        startAgent: () => startOneComputerAgent(new SpawnPage(page, new URL(page.url()).origin), agent, answers.nodeId, name, folder),
        pullRequest: (startAgent, opened) => runOneComputerPullRequest({ folder, settings: { id: repository, key }, run: commandRunner(workLimit(signal)), cleanup: commandRunner(), startAgent, opened }),
      } }).finally(() => signal.removeEventListener("abort", onAbort));
      keep(result);
      return result;
    });
  }, () => proxyPort === undefined ? [] : [proxyPort]);
}
