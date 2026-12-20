#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { SpawnPage, spawnPageSnapshot } from "../pages/spawn.mts";
import { AgentPage } from "../pages/agent.mts";
import { BUILT_IN_LAUNCH_MODELS, isValidAgentName, type AgentStateMessage } from "@cairn/contract";
import { settleWindowsHome } from "@cairn/contract/corpus-home-policy";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { PlaneClient, redactCredentials } from "../support/client.mts";
import { browserFailureLine, browserPaneReadFailure, captureBrowserPane, forcedBrowserFailureLine, installedReadinessEvidence, waitForInstalledModelRequest } from "../support/install-access.mts";
import { reportWindowsBrowserRoot } from "../support/install-windows.mts";
import { readSwapLane } from "../support/install-sidecar-swap.mts";
import { HANG_CEILING_MS } from "../support/processes.mts";
import { MODEL_PATHS, readStandInJournal } from "../support/stand-in-model.mts";

test.use({ trace: "off", video: "off", screenshot: "off" });
let timeoutDetail = () => "Installed journey did not reach command started";
let browserRecorded = false;
// A failure before the journey's try block or during the lane stop has no stage record, so the harness would report nothing.
test.afterEach(() => {
  const info = test.info();
  if (!browserRecorded && info.errors.length > 0) browserFailureRecord(process.env.CAIRN_INSTALLED_BROWSER === "1", info.title, "test", new Error(info.errors[0]?.message ?? "no error message"));
  browserRecorded = false;
  if (info.status === "timedOut") throw new Error(timeoutDetail());
});

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`${name} is required for the installed journey`);
  return value;
}

function browserFailureRecord(enabled: boolean, title: string, stage: string, error: unknown, ...notes: (string | undefined)[]): void {
  if (!enabled || browserRecorded) return;
  browserRecorded = true;
  console.log(browserFailureLine(title, stage, error, notes.filter(Boolean).join("; ") || undefined));
}

function applyBrowserFailureControl(browser: boolean, kind: string): void {
  if (!browser || kind !== process.env.CAIRN_PRODUCT_BROWSER_FAILURE) return;
  browserRecorded = true;
  console.log(forcedBrowserFailureLine(test.info().title));
  throw new Error("forced browser control");
}

// A lane the case before did not stop is named in this case's failure record, since it may be why this case failed.
async function leftoverLane(plane: PlaneClient, nodeId: string, name: string, kind: string): Promise<string | undefined> {
  await plane.wait(message => message.type === "agent.feed.status" && message.nodeId === nodeId && message.status === "feed-available", "Installed lane feed never became available");
  const other = `${name.slice(0, -kind.length)}${kind === "claude" ? "codex" : "claude"}`;
  const { status } = readSwapLane(plane.messages, nodeId, other);
  if (status !== "running" && status !== "starting") return undefined;
  console.log(`INSTALLED_BROWSER_LEFTOVER ${other} ${status}`);
  return `leftover lane ${other} ${status}`;
}

// Reads the lane's recent rows the way the web app's agent page does, so a start or reply that never came shows what the pane was waiting on.
async function recordCliPaneTail(nodeId: string, paneId: string | undefined, connect: () => PlaneClient, redact: (value: string) => string): Promise<void> {
  let lines = ["pane unavailable: no pane in the CLI output"];
  if (paneId) {
    let reader: PlaneClient | undefined;
    try {
      reader = connect();
      await reader.connect();
      reader.send({ type: "pane.recent.read", requestId: "installed-pane", nodeId, paneId });
      const reply = await reader.wait(message => "requestId" in message && message.requestId === "installed-pane", "Installed pane read was not answered");
      lines = reply.type === "pane.recent" ? stripVTControlCharacters(reply.text).split(/\r?\n/u).map(line => line.trimEnd()).filter(Boolean).slice(-15).map(redact)
        : [`pane unavailable: ${reply.type}`];
    } catch { lines = ["pane unavailable: read failed"]; }
    finally { reader?.close(); }
  }
  console.log(`INSTALLED_CLI_PANE ${JSON.stringify({ lines })}`);
}

// A failed start prints no agent state, so the CLI's own reply line is the only place that names the pane it opened.
function cliPane(output: string): string | undefined {
  return output.split(/\r?\n/u).map(line => /^(?:started \S+|agent may be starting) on \S+ in (\S+)/u.exec(line)?.[1]).find(Boolean);
}

// The installed sidecar's spawn diagnostics go to its stderr, which the service writes to sidecar.log.
async function recordSidecarLogTail(nodeId: string, redact: (value: string) => string): Promise<void> {
  let lines: string[];
  try {
    // The Windows runner session has no HOME; the installed CLI takes it from USERPROFILE the same way.
    const environment = { ...process.env };
    await settleWindowsHome(environment, process.platform);
    const { logDirectory } = resolveHostInstallPaths(environment, nodeId);
    const log = join(logDirectory, "sidecar.log");
    lines = [`log: ${log}`, ...stripVTControlCharacters(await readFile(log, "utf8")).split(/\r?\n/u).map(line => line.trimEnd()).filter(Boolean).slice(-40).map(row => redact(row).slice(0, 500))];
  } catch (error) { lines = [`sidecar log unavailable: ${redact(error instanceof Error ? error.message : String(error))}`]; }
  console.log(`INSTALLED_CLI_SIDECAR_LOG ${JSON.stringify({ lines })}`);
}

async function stopInstalledLane(plane: PlaneClient, nodeId: string, name: string, requiredTarget: boolean, reconnect: () => PlaneClient): Promise<void> {
  try {
    const target = plane.messages.findLast((message): message is AgentStateMessage => message.type === "agent.state" && message.nodeId === nodeId && message.name === name && message.sessionId !== null);
    if (requiredTarget) assert.ok(target, "Installed lane stop has no target");
    if (target !== undefined) {
      if (plane.signal.aborted) {
        plane.close();
        plane = reconnect();
        await plane.connect();
      }
      const requestId = "installed-kill";
      plane.send({ type: "agent.kill", requestId, nodeId, sessionId: target.sessionId!, agentId: target.agentId, occurrenceId: target.occurrenceId, paneId: target.paneId, epoch: 1, takeover: true });
      const killed = await plane.wait(message => "requestId" in message && message.requestId === requestId && ["agent.kill.report", "agent.kill.stalled", "error"].includes(message.type), "Installed lane stop was not confirmed");
      assert.ok(killed.type === "agent.kill.report" && killed.fullyRemoved, `Installed lane stop failed: ${JSON.stringify(killed)}`);
    }
  } finally { plane.close(); }
}

type Fixture = { sidecarUrl: string; proxyUrl: string; cookie: string; assertion: string; email: string };
const fixtureFromEnvironment = (): Fixture => ({ sidecarUrl: required("CAIRN_FIXTURE_SIDECAR_URL"), proxyUrl: required("CAIRN_FIXTURE_PROXY_URL"),
  cookie: required("CAIRN_FIXTURE_PROXY_COOKIE"), assertion: required("CAIRN_FIXTURE_ASSERTION"), email: required("CAIRN_FIXTURE_EMAIL") });
// The browser journey reaches the swapped copy, which trusts the fixture assertion; the CLI journey reaches the installed sidecar.
const sidecarEndpoint = (fixture: Fixture | undefined, host: string, port: number, token: string) => fixture === undefined
  ? { url: `http://${host === "::1" ? "[::1]" : host}:${port}`, secrets: [token] } : { url: fixture.sidecarUrl, secrets: [token, fixture.assertion, fixture.cookie] };
const helloOwner = (plane: PlaneClient) => plane.messages.find(message => message.type === "hello.ack")?.ownerId;

// The same swapped sidecar, reached with the passphrase alone, must refuse the start: the fixture assertion is what makes the operator.
async function passphraseOnlyRefusal(fixture: Fixture, origin: string, token: string, start: { nodeId: string; name: string; kind: string; directory: string }, watcher: PlaneClient, signal: AbortSignal): Promise<void> {
  const red = new PlaneClient(fixture.sidecarUrl, signal, undefined, { origin, token });
  try {
    await red.connect();
    assert.notEqual(helloOwner(red), fixture.email, "A passphrase-only socket got the fixture operator");
    red.send({ type: "agent.spawn.managed", requestId: "red-control", name: start.name, kind: start.kind, workingDirectory: start.directory, parentAgentId: null,
      placement: { version: "1", mode: "explicit", startId: randomUUID(), nodeId: start.nodeId } });
    const reply = await red.wait(message => "requestId" in message && message.requestId === "red-control", "Passphrase-only start was not answered");
    assert.ok(reply.type === "agent.spawn.placement" && reply.status === "reusable" && "message" in reply && reply.message === "Start identity unavailable", `Passphrase-only start was not refused: ${JSON.stringify(reply)}`);
    assert.ok(!watcher.messages.some(message => message.type === "agent.state" && message.nodeId === start.nodeId && message.name === start.name), "The refused passphrase-only start left a pane");
    console.log(`INSTALLED_RED_CONTROL refused="Start identity unavailable"`);
  } finally { red.close(); }
}

// The page is served on loopback, so the web app asks for the passphrase; the proxy adds the fixture assertion only after that login socket opens.
async function loopbackSignIn(context: BrowserContext, page: Page, fixture: Fixture, passphrase: string): Promise<void> {
  const split = fixture.cookie.indexOf("=");
  await context.addCookies([{ name: fixture.cookie.slice(0, split), value: fixture.cookie.slice(split + 1), url: fixture.proxyUrl, httpOnly: true, sameSite: "Strict" }]);
  await page.goto(fixture.proxyUrl);
  const disclosure = page.locator('[data-walk="login-passphrase-disclosure"]'), field = page.locator('[data-walk="login-passphrase"]');
  const signInAgain = page.getByRole("button", { name: "Sign in again" });
  await signInAgain.or(disclosure).or(field).first().waitFor({ state: "visible" });
  if (await signInAgain.isVisible()) await signInAgain.click();
  await disclosure.or(field).first().waitFor({ state: "visible" });
  if (await disclosure.isVisible()) await disclosure.click();
  await field.fill(passphrase);
  await page.locator('[data-walk="login-submit"]').click();
  await field.waitFor({ state: "hidden" });
}

// Each agent.spawn.managed the page sends is paired with the owner its own socket's hello.ack named.
function managedSpawnOwners(page: Page): () => string[] {
  const owners: string[] = [];
  const read = (payload: string | Buffer): { type?: unknown; ownerId?: unknown } => { try { return JSON.parse(String(payload)) as { type?: unknown }; } catch { return {}; } };
  page.on("websocket", socket => {
    let owner = "(no hello.ack)";
    socket.on("framereceived", frame => { const message = read(frame.payload); if (message.type === "hello.ack" && typeof message.ownerId === "string") owner = message.ownerId; });
    socket.on("framesent", frame => { if (read(frame.payload).type === "agent.spawn.managed") owners.push(owner); });
  });
  return () => owners;
}

// The fields the copy's start check depends on, per feed row for the lane, so a start that is never confirmed shows why (CAI-4493).
function logLaneRows(plane: PlaneClient, nodeId: string, name: string, kind: string): void {
  const short = (value: string | null | undefined) => value == null ? null : value.slice(0, 8);
  const occurrences = new Set(plane.messages.flatMap(message => message.type === "agent.state" && message.nodeId === nodeId && message.name === name ? [message.occurrenceId] : []));
  const rows = plane.messages.flatMap((message): Record<string, unknown>[] => {
    if (message.type === "agent.state" && message.nodeId === nodeId && message.name === name) {
      return [{ type: "state", at: message.changedAt, occurrence: short(message.occurrenceId), pane: message.paneId, state: message.state, kind: message.agentKind, harness: message.harness,
        session: short(message.sessionId), identity: message.cairnAgentIdStatus, identityBound: message.cairnAgentId != null, inputReady: message.inputReady,
        unknownReason: message.unknownReason, launchSource: message.launchSource, permission: message.livePermissionMode }];
    }
    return message.type === "agent.gone" && occurrences.has(message.occurrenceId) ? [{ type: "gone", occurrence: short(message.occurrenceId), pane: message.paneId, reason: message.reason }] : [];
  });
  console.log(`INSTALLED_LANE_ROWS ${JSON.stringify({ kind, rows: rows.slice(-15) })}`);
}

const browserJourney = process.env.CAIRN_INSTALLED_BROWSER === "1";
const confirmModelRequest = !browserJourney && process.env.CAIRN_INSTALLED_STAND_IN === "1";
const modelWaitAllowance = confirmModelRequest ? HANG_CEILING_MS : 0;
const deadlineMargin = browserJourney ? 40_000 : 30_000;
const otherAgentSelected = (kind: string) => process.env.CAIRN_INSTALLED_AGENT !== undefined && process.env.CAIRN_INSTALLED_AGENT !== kind;
async function observeInstalledModel(lane: string, kind: keyof typeof MODEL_PATHS): Promise<(() => Promise<void>) | undefined> {
  if (!confirmModelRequest) return undefined;
  const endpoint = MODEL_PATHS[kind];
  const counts = await readStandInJournal().catch(() => undefined);
  if (counts === undefined) throw new Error(`Lane ${lane} could not read the stand-in journal for ${endpoint}`);
  return () => waitForInstalledModelRequest(lane, endpoint, counts[endpoint] ?? 0, readStandInJournal);
}

// Each browser case reports its own result, so a failed Claude case must not skip the Codex one (CAI-4514).
test.describe.configure({ mode: browserJourney ? "default" : "serial" });
for (const kind of ["claude", "codex"] as const) {
void test(browserJourney ? `installed browser: start a ${kind} lane and read its fresh reply @smoke` : `installed spawn: the installed CLI starts a real ${kind} lane and submits its brief @smoke`, async ({ playwright }) => {
  test.skip(otherAgentSelected(kind), "Selected installed agent");
  const nodeId = required("CAIRN_REPLICA_NODE");
  // Herdr names stop at 32 characters and the spawn form cuts longer ones, so the page would show a different name.
  const name = `nightly-${required("GITHUB_RUN_ID")}-${browserJourney ? "web-" : ""}${kind}`;
  if (!isValidAgentName(name)) throw new Error(`Installed lane name is not a valid agent name: ${name}`);
  const directory = join(required("CAIRN_REPLICA_SPAWN_DIRECTORY"), name);
  const brief = join(directory, "brief.txt");
  const readiness = installedReadinessEvidence(directory, kind, browserJourney);
  let sidecar: { authToken?: string; allowedOrigins?: string[]; bindHost?: string; port?: number } | undefined;
  try { sidecar = (JSON.parse(await readFile(required("CAIRN_REPLICA_CONFIG"), "utf8")) as { sidecar?: typeof sidecar }).sidecar; }
  catch { throw new Error("Installed sidecar config is unreadable"); }
  const token = sidecar?.authToken, origin = sidecar?.allowedOrigins?.[0];
  if (!token?.trim() || !origin || !["127.0.0.1", "::1"].includes(sidecar?.bindHost ?? "") || !sidecar?.port) throw new Error("Installed loopback sidecar settings are missing");
  const fixture = browserJourney ? fixtureFromEnvironment() : undefined;
  const { url: sidecarUrl, secrets } = sidecarEndpoint(fixture, sidecar.bindHost!, sidecar.port, token);
  const redact = (value: string) => secrets.reduce((text, secret) => redactCredentials(text, secret), value);
  test.setTimeout(test.info().timeout + modelWaitAllowance);
  const signal = AbortSignal.timeout(test.info().timeout - deadlineMargin);
  const client = (until: AbortSignal) => new PlaneClient(sidecarUrl, until, fixture?.assertion, { origin, token });
  const plane = client(signal);
  let output = "";
  let confirmModel: (() => Promise<void>) | undefined;
  let collected = "", lastStep = "command not started";
  const mark = (step: string) => { lastStep = step; console.log(`INSTALLED step=${step}`); };
  timeoutDetail = () => redact(`Installed journey timed out; last step: ${lastStep}\n${collected}`);
  let failure: Error | undefined;
  let directoryCreated = false;
  let browser: Browser | undefined;
  let browserStage = "spawn form", pendingWait = "none", page: Page | undefined, snapshot: string | undefined, leftover: string | undefined;
  const keepEvidence = async () => {
    let browserPaneExpected = false;
    if (fixture !== undefined) {
      const paneId = plane.messages.findLast((message): message is AgentStateMessage => message.type === "agent.state" && message.nodeId === nodeId && message.name === name)?.paneId;
      browserPaneExpected = Boolean(paneId) || browserStage !== "spawn form";
      if (browserPaneExpected) await captureBrowserPane(process.env, { name, kind, paneId }).catch(() => console.error(browserPaneReadFailure(kind)));
      logLaneRows(plane, nodeId, name, kind);
    }
    await readiness.finish(failure !== undefined, browserPaneExpected);
    if (failure === undefined) return;
    if (browserJourney || lastStep === "command not started") return;
    await recordCliPaneTail(nodeId, cliPane(collected), () => client(AbortSignal.timeout(4_000)), redact);
    await recordSidecarLogTail(nodeId, redact);
  };
  // The snapshot is bounded so a hung renderer still lets the close release page waits before lane cleanup.
  const closeBrowser = () => {
    const reading = page === undefined ? Promise.resolve(undefined) : spawnPageSnapshot(page, pendingWait).catch(() => "page snapshot unavailable");
    const bound = new Promise<string>(resolveBound => { AbortSignal.timeout(5_000).addEventListener("abort", () => resolveBound("page snapshot timed out"), { once: true }); });
    void Promise.race([reading, bound]).then(value => { snapshot = value; }).finally(() => browser?.close());
  };
  try {
    await mkdir(directory, { mode: 0o700 });
    directoryCreated = true;
    await writeFile(brief, "Reply with READY in one short sentence. Do not use tools.\n", { mode: 0o600, flag: "wx" });
    await plane.connect();
    if (fixture !== undefined) {
      assert.equal(helloOwner(plane), fixture.email, "The socket carrying the fixture assertion is not the fixture operator");
      leftover = await leftoverLane(plane, nodeId, name, kind);
      await passphraseOnlyRefusal(fixture, origin, token, { nodeId, name, kind, directory }, plane, signal);
      browser = await playwright.chromium.launch();
      await reportWindowsBrowserRoot(browser);
      // Closing on the deadline, after reading the page, releases page waits before lane cleanup.
      signal.addEventListener("abort", closeBrowser, { once: true });
      signal.throwIfAborted();
      const context = await browser.newContext({ serviceWorkers: "block" });
      context.setDefaultTimeout(0);
      page = await context.newPage();
      const spawnOwners = managedSpawnOwners(page);
      await loopbackSignIn(context, page, fixture, token);
      const spawn = new SpawnPage(page, new URL(page.url()).origin), agent = new AgentPage(page);
      await spawn.startLane(nodeId, name, true, { kind, directory, onSubmitted: () => { browserStage = "lane running"; }, onWait: wait => { pendingWait = wait; readiness.start(); } });
      applyBrowserFailureControl(browserJourney, kind);
      assert.deepEqual([...new Set(spawnOwners())], [fixture.email], "The browser's managed start did not go on a fixture-operator socket");
      mark("browser shows the agent running and ready");
      await agent.showChat();
      browserStage = "reply streamed"; pendingWait = "agent reply";
      const marker = `reply-${randomUUID()}`;
      await agent.sendPrompt(`Reply with exactly ${marker}. Do not use tools.`);
      await agent.waitForAgentReply(marker);
      mark("fresh agent reply observed in chat");
    } else {
      const environment = { ...process.env };
      delete environment.HERDR_PANE_ID;
      const launcher = process.platform === "win32" ? join(required("LOCALAPPDATA"), "Cairn", "bin", "cairn.cmd") : join(homedir(), ".local", "bin", "cairn");
      await readFile(launcher);
      confirmModel = await observeInstalledModel(name, kind);
      readiness.start();
      const result = await new Promise<{ code: string | number | null | undefined; output: string }>(resolve => {
        const model = kind === "claude" ? "sonnet" : BUILT_IN_LAUNCH_MODELS.codex[0];
        const args = ["lane", "start", name, "--machine", nodeId, "--kind", kind, "--cwd", directory, "--model", model, "--effort", "medium", "--brief", brief];
        const program = process.platform === "win32" ? "powershell.exe" : launcher;
        const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
        const commandArgs = process.platform === "win32" ? ["-NoProfile", "-NonInteractive", "-Command", `& ${[launcher, ...args].map(quote).join(" ")}; exit $LASTEXITCODE`] : args;
        const child = execFile(program, commandArgs,
          { env: environment, signal, windowsHide: true }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : error.code, output: stdout + stderr }));
        child.once("spawn", () => mark("command started"));
        for (const stream of [child.stdout!, child.stderr!]) {
          stream.on("data", (chunk: Buffer) => { collected += chunk.toString("utf8"); });
          createInterface({ input: stream }).on("line", line => {
            console.log(redact(line));
            if (line.startsWith(`started ${name} on ${nodeId} in `)) mark("started line seen");
            if (line === "brief submitted") mark("brief submitted seen");
          });
        }
      });
      output = redact(result.output);
      // Check the raw lines: redaction blanks any 32-character run, which can include the node ID.
      const lines = result.output.split(/\r?\n/u);
      assert.equal(result.code, 0, `Installed CLI exited ${result.code}: ${output}`);
      assert.ok(lines.some(line => line.startsWith(`started ${name} on ${nodeId} in `)), output);
      assert.ok(lines.includes("brief submitted"), output);
    }
    await plane.wait(message => message.type === "agent.state" && message.nodeId === nodeId && message.name === name && message.sessionId !== null, `Installed lane never reported a session: ${output}`);
    await readiness.stop();
    mark("plane shows the agent's session");
    await confirmModel?.();
  } catch (error) {
    failure = new Error(redact(`${error instanceof Error ? error.message : String(error)}\n${output}`));
    browserFailureRecord(browserJourney, test.info().title, browserStage, error, snapshot, leftover);
  }
  finally {
    await keepEvidence().catch((error: unknown) => {
      const detail = redact(error instanceof Error ? error.message : "Installed evidence failed");
      failure = new Error([failure?.message, detail].filter(Boolean).join("\n"));
      browserFailureRecord(browserJourney, test.info().title, browserStage, new Error(detail), snapshot, leftover);
    });
    try {
      await stopInstalledLane(plane, nodeId, name, browserJourney || output.split(/\r?\n/u).includes("brief submitted"),
        () => client(AbortSignal.timeout(25_000)));
      mark("agent stopped");
    } catch (error) { failure = new Error(redact([failure?.message, error instanceof Error ? error.message : String(error)].filter(Boolean).join("\n"))); }
    finally {
      plane.close(); signal.removeEventListener("abort", closeBrowser);
      try { await browser?.close(); } finally {
        // A folder still held after a failed stop is evidence for that stop, so its error joins the failure instead of replacing it.
        if (directoryCreated) await rm(directory, { recursive: true, force: true }).catch((error: unknown) => {
          failure = new Error([failure?.message, `Lane folder ${directory} was not removed: ${redact(error instanceof Error ? error.message : String(error))}`].filter(Boolean).join("\n"));
        });
      }
    }
  }
  if (failure !== undefined) throw failure;
  if (browserJourney) console.log(`INSTALLED browser=${kind} running=observed reply=observed stopped=confirmed`);
  else console.log(`INSTALLED journey=installed-spawn node=${nodeId} agent=${kind} brief=submitted stopped=confirmed`);
});
}
