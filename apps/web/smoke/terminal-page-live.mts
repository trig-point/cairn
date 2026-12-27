#!/usr/bin/env node
/**
 * Drives the plain terminal page against a real shell. It starts its own sidecar and connector in a
 * temporary folder, on this machine's installed Herdr (it never restarts it), and closes only its own terminal.
 *
 *   pnpm install --frozen-lockfile
 *   pnpm turbo run build
 *   pnpm --filter @cairn/web exec playwright install chromium
 *   node apps/web/smoke/terminal-page-live.mts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { recordFirstHost } from "@cairn/contract/host-record";

const repository = resolve(import.meta.dirname, "../../..");
const windows = process.platform === "win32";
const built = (path: string) => join(repository, "packages", path);

const freePort = () => new Promise<number>((done) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    server.close(() => done(port));
  });
});

// Read as it is written: the web app's packages do not import the config reader.
const installed = JSON.parse(await readFile(join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "cairn", "config.json"), "utf8")) as
  Readonly<{ daemon: { stateFeedUrl: string }; connector?: { daemon: object } }>;
if (installed.connector === undefined) throw new Error("This machine's Cairn config has no connector section");
const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-terminal-page-")));
const [port, uplinkPort, connectorPort] = [await freePort(), await freePort(), await freePort()];
const origin = `http://127.0.0.1:${port}`;
const passphrase = `live-${randomUUID()}`;
const credential = { nodeId: "page-smoke", secret: randomUUID() };
const credentialPath = join(root, "credential.json");
await writeFile(credentialPath, JSON.stringify(credential), { mode: 0o600 });
await writeFile(join(root, "lines.txt"), Array.from({ length: 200 }, (_, index) => `file-line-${index + 1}`).join("\n"));

const daemon = installed.connector.daemon;
const config = (nodeId: string, extra: object) => ({
  daemon: { nodeId, baseUrl: "http://127.0.0.1:8420", stateFeedUrl: installed.daemon.stateFeedUrl },
  sidecar: { bindHost: "127.0.0.1", port, helloTimeoutMilliseconds: 5_000, allowedOrigins: [origin], authToken: passphrase,
    webBuildDirectory: join(repository, "apps", "web", "dist") },
  lease: { ttlMilliseconds: 60_000 },
  attach: { maxQueueBytes: 262_144, stalledSendTimeoutMilliseconds: 10_000, maxFrameRingBytes: 524_288, rebaselineTimeoutMilliseconds: 5_000 },
  input: { daemonCallDeadlineMilliseconds: 2_000, maxReplyFrameBytes: 65_536, deliveryTimeoutMilliseconds: 5_000, pollIntervalMilliseconds: 50, observationLines: 40 },
  spawn: { startTimeoutMilliseconds: 120_000, readinessTimeoutMilliseconds: 120_000, daemonCallTimeoutMilliseconds: 10_000 },
  kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
  feed: { heartbeatSilenceMilliseconds: 10_000, heartbeatIntervalMilliseconds: 2_000 },
  paths: { sessionRoot: join(root, nodeId, "sessions"), corpusRoot: join(root, nodeId, "corpus"), spawnRoot: root },
  corpus: { authoringRoot: join(root, nodeId, "authoring"), databasePath: join(root, nodeId, "corpus.db") },
  tunnel: { name: "cairn-member-no-tunnel" },
  ...extra,
});
const children: ChildProcess[] = [];
const output: string[] = [];
async function start(name: string, entry: string, body: object): Promise<void> {
  await mkdir(join(root, name, "cairn"), { recursive: true });
  await writeFile(join(root, name, "cairn", "config.json"), JSON.stringify(body), { mode: 0o600 });
  // Its own home too, so nothing it writes lands in the user's.
  const home = join(root, name);
  const child = spawn(process.execPath, [built(entry)], {
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_STATE_HOME: join(home, "state") },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk) => output.push(`${name}: ${String(chunk)}`));
  children.push(child);
}

let failures = 0;
let browser: Browser | undefined;
let first: Page | undefined;
async function check(name: string, act: () => Promise<void>): Promise<void> {
  try {
    await act();
    console.log(`PASS ${name}`);
  } catch (error: unknown) {
    failures += 1;
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    await first?.screenshot({ path: join(tmpdir(), `terminal-page-fail-${failures}.png`) }).catch((cause: unknown) => console.log("screenshot failed", cause));
  }
}
const shows = (page: Page, pattern: RegExp) => page.getByLabel("Terminal output").getByText(pattern).last().waitFor();
const run = async (page: Page, command: string) => { await page.keyboard.type(command, { delay: 60 }); await page.keyboard.press("Enter"); };
const clear = windows ? "cls; " : "clear; ";
let measured = 0;
// Each reading has its own name, so an earlier line still on screen is never taken for it.
const width = async (page: Page): Promise<string> => {
  const name = `cols${++measured}`;
  await run(page, windows ? `${clear}"${name}=$([Console]::WindowWidth)"` : `${clear}echo ${name}=$(tput cols)`);
  const line = new RegExp(`^${name}=(\\d+)`, "mu");
  await shows(page, line);
  return (await page.getByLabel("Terminal output").innerText()).match(line)![1]!;
};
async function open(viewport: { width: number; height: number }) {
  const page = await browser!.newPage({ viewport });
  page.setDefaultTimeout(45_000);
  await page.goto(origin);
  await page.getByLabel("Passphrase", { exact: true }).fill(passphrase);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((location) => location.pathname === "/");
  return page;
}

try {
  const host = config("page-smoke-host", {});
  await recordFirstHost("page-smoke-host", { HOME: join(root, "sidecar"), XDG_STATE_HOME: join(root, "sidecar", "state") });
  await start("sidecar", "sidecar/dist/bin.js", { ...host, sidecar: { ...host.sidecar,
    fleet: { machines: [{ nodeId: credential.nodeId, credentialPath }], statePath: join(root, "fleet.json"), uplink: { bindHost: "127.0.0.1", port: uplinkPort } } } });
  await start("connector", "connector/dist/bin.js", config(credential.nodeId, { connector: {
    paths: { stateRoot: join(root, "connector-state"), spawnRoot: root },
    uplink: { url: `ws://127.0.0.1:${uplinkPort}/connector`, bindHost: "127.0.0.1", port: connectorPort, credentialPath,
      helloTimeoutMilliseconds: 5_000, keepaliveIntervalMilliseconds: 25_000, keepaliveTimeoutMilliseconds: 10_000,
      reconnectInitialDelayMilliseconds: 250, reconnectMaxDelayMilliseconds: 4_000 },
    daemon,
    session: { defaultGeometryWidth: 120, defaultGeometryHeight: 40, maxPendingFrames: 256, maxPendingBytes: 1_048_576,
      reobserveBudget: 64, reobserveWindowMilliseconds: 60_000, baselineTimeoutMilliseconds: 10_000 },
  } }));
  // Ready when it answers. A process that exited says why in its output, printed below.
  const deadline = Date.now() + 60_000;
  while (!(await fetch(`${origin}/healthz`).then(() => true, () => false))) {
    if (Date.now() > deadline || children.some((child) => child.exitCode !== null)) throw new Error("The sidecar did not start");
    await new Promise((next) => setTimeout(next, 250));
  }
  browser = await chromium.launch({ headless: true });
  await check("open a terminal from the form", async () => {
    first = await open({ width: 1280, height: 800 });
    await first.goto(`${origin}/agents/new`);
    await first.getByRole("button", { name: "Terminal", exact: true }).click();
    await first.getByRole("region", { name: "Open terminal" }).locator("select").selectOption(credential.nodeId);
    await first.locator("#terminal-folder").fill(".");
    await first.getByLabel("label (optional)").fill("page-smoke");
    await first.getByRole("button", { name: "Open terminal", exact: true }).click();
    await first.getByRole("link", { name: /^page-smoke/u }).click();
    await first.locator('[data-terminal-state="attached"]').waitFor();
    await first.getByLabel("Terminal output").click();
  });
  if (failures > 0) throw new Error("No terminal to check");
  await check("a command", async () => { await run(first!, `${clear}echo typed-${windows ? "$(6*7)" : "$((6*7))"}`); await shows(first!, /^typed-42/u); });
  await check("a paste of three lines", async () => {
    await first!.locator(".xterm-helper-textarea").evaluate((textarea) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "echo paste-one\necho paste-two\necho paste-three\n");
      textarea.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
    await shows(first!, /^paste-three/u);
  });
  await check("Ctrl+Enter", async () => {
    await first!.keyboard.type(`${clear}echo ctrl-enter-done`, { delay: 60 });
    await first!.keyboard.press("Control+Enter");
    await shows(first!, /^ctrl-enter-done/u);
  });
  await check("Ctrl+C on a running program", async () => {
    await run(first!, windows ? "ping -t 127.0.0.1" : "ping 127.0.0.1");
    await shows(first!, /127\.0\.0\.1/u);
    await first!.keyboard.press("Control+c");
    await run(first!, `${clear}echo after-interrupt`);
    await shows(first!, /^after-interrupt/u);
  });
  await check("a full-screen program (more)", async () => {
    await run(first!, `${clear}more lines.txt`);
    await shows(first!, /^file-line-1\s*$/u);
    await first!.keyboard.press("Space");
    await shows(first!, /^file-line-50\s*$/u);
    await first!.keyboard.press("q");
    await run(first!, `${clear}echo after-more`);
    await shows(first!, /^after-more/u);
  });
  await check("a click takes the size back", async () => {
    const wide = await width(first!);
    const second = await open({ width: 800, height: 500 });
    await second.goto(first!.url());
    await second.locator('[data-terminal-state="attached"]').waitFor();
    await second.getByLabel("Terminal output").click();
    const narrow = await width(second);
    if (narrow === wide) throw new Error(`the second tab did not take the size (${wide})`);
    await first!.getByLabel("Terminal output").click();
    await first!.waitForTimeout(3_000);
    const back = await width(first!);
    await second.close();
    if (back !== wide) throw new Error(`columns ${back} after the click, ${wide} before`);
  });
  await check("close", async () => {
    await first!.getByRole("button", { name: "Close page-smoke", exact: true }).click();
    await first!.getByRole("button", { name: "Close", exact: true }).click();
    await first!.getByRole("link", { name: /^page-smoke/u }).waitFor({ state: "detached" });
  });
} catch (error: unknown) {
  failures += 1;
  console.log("FAIL setup", error);
} finally {
  await browser?.close();
  for (const child of children) child.kill();
  console.log(failures === 0 ? "ALL PASSED" : `${failures} FAILED`);
  if (failures > 0) console.log(output.join("").slice(-4_000), `\nfolder kept: ${root}`);
  else await rm(root, { recursive: true, force: true, maxRetries: 10 });
  process.exitCode = failures === 0 ? 0 : 1;
}
