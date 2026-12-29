import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { TestContext } from "node:test";
import type { PanelRunWrite } from "@cairn/contract/review-history-tools";
import { provisionReviewAdmission, ReviewAdmission, reviewBootIdentity } from "@cairn/critic-harness";
import { runReviewPanelCommand } from "../../src/review-panel/command.ts";
import type { PanelSend } from "../../src/review-request.ts";
import { gitIn } from "./backup-sandbox.mts";

export { gitIn };

export const posix = { skip: process.platform !== "darwin" && process.platform !== "linux" };
export const fixtureBirth = "fixture-process";

export function fixtureHost(now = () => 100, inspect = () => fixtureBirth) {
  return { boot: reviewBootIdentity(), wall: () => 100, now, inspect };
}

export async function admissionFixture(context: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-review-admission-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "admission");
  await provisionReviewAdmission("review-fixture", directory);
  return directory;
}

// On macOS /usr/bin/git only looks up and starts the real one, which doubles the cost of every Git call in this file.
const gitFolders = process.platform === "darwin" ? [gitIn(tmpdir(), ["--exec-path"]).trim()] : [];

export function requestSandbox(context: TestContext) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cairn-review-request-")));
  const prior = { state: process.env.XDG_STATE_HOME, billing: process.env.CRITIC_BILLING, path: process.env.PATH, config: process.env.XDG_CONFIG_HOME, home: process.env.HOME, codex: process.env.CODEX_HOME };
  process.env.XDG_STATE_HOME = scratch;
  process.env.XDG_CONFIG_HOME = scratch;
  // A Claude seat with no sign-in on record is not set up, so the stand-ins get one, not this machine's.
  process.env.HOME = join(scratch, "signed-in-home");
  mkdirSync(join(process.env.HOME, ".claude"), { recursive: true });
  writeFileSync(join(process.env.HOME, ".claude", ".credentials.json"), "{}", { mode: 0o600 });
  process.env.PATH = [dirname(process.execPath), ...gitFolders, "/usr/bin", "/bin"].join(delimiter);
  delete process.env.CRITIC_BILLING;
  delete process.env.CODEX_HOME;
  context.after(() => {
    if (prior.codex !== undefined) process.env.CODEX_HOME = prior.codex;
    if (prior.state === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = prior.state;
    if (prior.billing !== undefined) process.env.CRITIC_BILLING = prior.billing;
    if (prior.config === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prior.config;
    if (prior.path === undefined) delete process.env.PATH; else process.env.PATH = prior.path;
    if (prior.home === undefined) delete process.env.HOME; else process.env.HOME = prior.home;
    rmSync(scratch, { recursive: true, force: true });
  });
  const prompt = join(scratch, "focus.md");
  writeFileSync(prompt, "Check the committed change.");
  const args = (id: string) => ["--prompt-file", prompt, "--request-id", id, "--repo", scratch, "--base-remote", "fixture", "--include", "qwen3.8"];
  return { scratch, prompt, args };
}

// Answers with the prompt it was given, so a case can read what a reviewer was told.
export const echoingCodex = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("codex-cli 0.179.0");
else if (args.includes("login")) console.log("Logged in using ChatGPT");
else if (args[0] === "debug") console.log(JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }, { slug: "gpt-6.1-terra" }] }));
else require("node:stream/consumers").text(process.stdin).then(prompt => {
  fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ review: prompt + "\\nVERDICT: SHIP" }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 11, output_tokens: 7 } }));
});
`;

// Joined so the config guard does not read a fixture tunnel target as a configured host.
export const modelHost = ["anthropic", "com"].join(".");

// Answers auth status only after a request through its proxy, which a check that blocks the event loop cannot get.
export const poolClaude = `#!/usr/bin/env node
const fs = require("node:fs");
const options = process.argv.slice(2);
const proxy = process.env.HTTPS_PROXY;
const emit = value => console.log(JSON.stringify(value));
const tunnel = (name, next) => {
  const head = ["CONNECT", [name, 443].join(":"), "HTTP/1.1"].join(" ") + "\\r\\n\\r\\n";
  const socket = require("node:net").connect(Number(new URL(proxy).port), "127.0.0.1",
    () => socket.write(head));
  socket.once("data", () => next(socket));
};
if (options[0] === "--version") console.log("2.1.333 (Claude Code)");
else if (options[0] === "auth") {
  if (proxy) fs.writeFileSync(__dirname + "/port", new URL(proxy).port);
  const report = () => emit({
    loggedIn: !fs.existsSync(__dirname + "/signed-out") && (Boolean(proxy) || !fs.existsSync(__dirname + "/no-own-login")),
    authMethod: proxy ? "oauth_token" : ["claude", "ai"].join("."), apiProvider: "firstParty" });
  if (proxy) tunnel("auth.${modelHost}", socket => { socket.destroy(); report(); });
  else report();
} else {
  fs.appendFileSync(__dirname + "/launches", JSON.stringify({ options, env: process.env }) + "\\n");
  process.stdin.resume().on("end", () => {
    const model = options[options.indexOf("--model") + 1];
    const tools = options.indexOf("--allowedTools");
    const finish = () => {
      emit({ type: "system", subtype: "init", tools: tools < 0 ? [] : options[tools + 1].split(","),
        mcp_servers: tools < 0 ? [] : [{ name: "committed_view", status: "connected" }], plugins: [], skills: [] });
      emit({ type: "result", is_error: false, result: model.includes("opus") ? "APPROVE" : "No findings. The supplied commit evidence holds an empty tree, so there is no changed line to cite and nothing that could regress at run time.",
        modelUsage: { [model]: { inputTokens: 1, outputTokens: 1 } } });
    };
    if (proxy && fs.existsSync(__dirname + "/hang")) tunnel("review.${modelHost}", () => {});
    else finish();
  });
}
`;

export async function storedRunFixture(context: TestContext) {
  const { scratch, prompt } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const repo = join(scratch, "checkout");
  mkdirSync(repo);
  const commit = () => {
    gitIn(repo, ["add", "-A"]);
    gitIn(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "change"]);
    return gitIn(repo, ["rev-parse", "HEAD"]).trim();
  };
  gitIn(repo, ["init", "-q"]);
  writeFileSync(join(repo, "kept.txt"), "kept row\n");
  const base = commit();
  gitIn(repo, ["update-ref", "refs/remotes/fixture/main", base]);
  gitIn(repo, ["config", "remote.fixture.url", "http://127.0.0.1:1/cairn-github/Owner/Repo"]);
  writeFileSync(join(repo, "kept.txt"), "changed row\n");
  writeFileSync(join(repo, "generated.txt"), "generated row\n");
  const head = commit();
  const codexHome = process.env.CODEX_HOME;
  context.after(() => { if (codexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = codexHome; });
  process.env.CODEX_HOME = join(scratch, "authority");
  mkdirSync(process.env.CODEX_HOME);
  writeFileSync(join(process.env.CODEX_HOME, "auth.json"), "fixture", { mode: 0o600 });
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), echoingCodex, { mode: 0o700 });
  process.env.PATH = [bin, process.env.PATH].join(delimiter);
  const errors: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { errors.push(String(chunk)); return true; });
  let answer: Awaited<ReturnType<PanelSend>> = { kind: "stored" };
  let beforeSend: ((runId: string) => void) | undefined;
  const sent: { operationId?: string; arguments: PanelRunWrite }[] = [];
  const unsentRoot = join(scratch, "cairn", "review-unsent");
  const execution = { openAdmission: () => ReviewAdmission.open(directory, fixtureHost()), isRunStored: () => Promise.resolve(false),
    beforeDelivery: () => { for (const name of beforeSend ? unsent() : []) beforeSend!(name.slice(0, -".json".length)); },
    sendPanelRun: ((operation) => { sent.push(operation as never); return Promise.resolve(answer); }) as PanelSend };
  const run = async (id: string, ...more: string[]) => {
    const output: string[] = [];
    const exitCode = await runReviewPanelCommand(["--prompt-file", prompt, "--request-id", id, "--repo", repo, "--base-remote", "fixture",
      "--include", "codex-gpt-6.2-sol", ...more], line => output.push(line), execution);
    return { exitCode, output };
  };
  const store = async (id: string) => {
    const output: string[] = [];
    const exitCode = await runReviewPanelCommand(["store", id], line => output.push(line), execution);
    return { exitCode, output };
  };
  const unsent = () => { try { return readdirSync(unsentRoot).sort(); } catch { return []; } };
  // Runs inside the stand-in seat, before it answers.
  const seatAlso = (code: string) => writeFileSync(join(bin, "codex"), echoingCodex.replace('fs.writeFileSync(args[args.indexOf("-o") + 1]',
    `${code}\n  fs.writeFileSync(args[args.indexOf("-o") + 1]`), { mode: 0o700 });
  return { repo, prompt, base, head, commit, run, store, sent, errors, unsent, unsentRoot, execution, seatAlso,
    answers: (next: typeof answer, before?: typeof beforeSend) => { answer = next; beforeSend = before; } };
}

export const repoAnswer = (state: "nobody" | "worker" | "not-known", reason?: string) =>
  ({ kind: "answer" as const, repository: "owner/repo", number: 5, state, agents: [], ...reason === undefined ? {} : { reason } });
