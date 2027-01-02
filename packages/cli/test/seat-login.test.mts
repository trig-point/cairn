import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { resolveSpawnRelaySocketPath, type CairnConfig } from "@cairn/contract/config";
import { deriveLaneStartKey, startSpawnRelayListener } from "@cairn/connector";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import { ReviewAdmission } from "@cairn/critic-harness";
import { calibrationPanelIdentity, runReviewPanelCommand } from "../src/review-panel/command.ts";
import { openSeatLogins, readSeatLogin, repairSeats, runReviewSeat, seatNotSetUp, type SeatLogin } from "@cairn/connector/review-seat-login";
import { type PanelEnvelope } from "../src/review-panel/panel-envelope.ts";
import { preparationGateFor } from "../src/review-panel/windows-gate.ts";
import { echoingCodex, fixtureHost, modelHost, posix, requestSandbox } from "./support/review-panel-fixtures.mts";
import { poolFixture, refusedConnection, geminiGateway } from "./support/review-panel-fixtures.mts";

void test("The shared text-only seat passes the task and uses the Windows preparation gate", posix, async context => {
  const { scratch } = requestSandbox(context);
  const cwd = join(scratch, "caller");
  const bin = join(scratch, "bin");
  const codexHome = join(scratch, "codex-home");
  for (const directory of [cwd, bin, codexHome]) mkdirSync(directory);
  writeFileSync(join(bin, "codex"), echoingCodex, { mode: 0o700 });
  writeFileSync(join(codexHome, "auth.json"), "fixture", { mode: 0o600 });
  process.env.PATH = [bin, process.env.PATH].join(delimiter);
  process.env.CODEX_HOME = codexHome;
  context.after(() => {
    if (process.env.CODEX_HOME === codexHome) delete process.env.CODEX_HOME;
  });
  const seat = repairSeats.find(candidate => candidate.kind === "codex");
  assert.ok(seat);
  const preparations: (number | undefined)[] = [];
  const deadline = Number.MAX_SAFE_INTEGER;
  const unverifiedDrain = (words?: string) => assert.fail(words ?? "Seat exit unverified");
  const preparationGate = preparationGateFor((start, role) => {
    assert.equal(role, "preparation");
    return Promise.resolve(start(pid => preparations.push(pid)));
  }, { deadline, unverifiedDrain });
  let settled = false;
  const answer = await runReviewSeat({
    seat, login: { kind: "own" }, cwd, excluded: [], view: undefined, prompt: "Check the quoted evidence.",
    round: { role: () => "Answer in one line.", ask: "Answer in one line.", followUp: "Finish.", closing: text => text.match(/VERDICT: SHIP$/u)?.[0] },
    signal: context.signal, processGate: start => Promise.resolve(start(() => {})), preparationGate, deadline, unverifiedDrain,
    onSettled: () => { settled = true; },
  });
  assert.equal(answer.exitCode, 0, answer.reason);
  assert.equal(answer.repoAccess, undefined);
  assert.equal(answer.text, "Check the quoted evidence.\n\nAnswer in one line.\nVERDICT: SHIP");
  assert.ok(preparations.some(pid => pid !== undefined), "CLI qualification must start through the supplied preparation gate");
  assert.equal(settled, true);
});

const unsetReviewSettings = () => Promise.resolve({ status: "no-cairn" as const, revision: "unset" as const, readAt: new Date().toISOString() });

void test("Claude seats take the login the config picks, and the pool listener closes however the round ends", posix, async context => {
  const { scratch, prompt, directory, repo, bin, key, config, configure, state } = await poolFixture(context);
  const panelArgs = (id: string, seats: string) => ["--prompt-file", prompt, "--request-id", id, "--repo", repo,
    "--base-remote", "fixture", "--include", seats];
  const run = async (id: string, signal?: AbortSignal, seats = "sonnet,conventions") => {
    const output: string[] = [];
    rmSync(join(bin, "launches"), { force: true });
    await runReviewPanelCommand(panelArgs(id, seats), line => output.push(line),
    { readSettings: unsetReviewSettings, openAdmission: () => ReviewAdmission.open(directory, fixtureHost()), ...(signal && { signal }) });
    const envelope = JSON.parse(output[0]!) as PanelEnvelope;
    const launches = existsSync(join(bin, "launches")) ? readFileSync(join(bin, "launches"), "utf8") : "";
    return { envelope, launches, seats: envelope.seats.map(({ outcome }) =>
      [outcome.status, outcome.routeKind, "reason" in outcome ? outcome.reason : undefined]) };
  };
  const closed = async (launches: string) => {
    const port = Number(new URL((JSON.parse(launches.split("\n")[0]!) as { env: { HTTPS_PROXY: string } }).env.HTTPS_PROXY).port);
    await refusedConnection(port);
  };
  const loginRecord = join(directory, "seat-credentials-sonnet.json");
  const both = (...seat: unknown[]) => [seat, seat];

  configure("off", JSON.stringify(config));
  assert.deepEqual((await run("switch-off")).seats, both("reviewed", "host", undefined));
  assert.equal(state.heads.length, 0);
  assert.equal(state.catalogReads, 0);
  assert.equal(existsSync(loginRecord), true);
  rmSync(loginRecord);

  config.connector!.reviewSeatsUsePool = true;
  configure("on", JSON.stringify(config));
  const pooled = await run("switch-on");
  assert.deepEqual(pooled.seats, both("reviewed", "pool", undefined));
  assert.equal(state.heads.filter(head => head.includes(`Proxy-Authorization: Bearer ${key}`)).length, state.heads.length);
  assert.equal(state.heads.filter(head => head.startsWith(`CONNECT api.${modelHost}:443 `)).length, 1);
  assert.doesNotMatch(pooled.launches + JSON.stringify(pooled.envelope), new RegExp(key, "u"));
  assert.equal(existsSync(loginRecord), false);
  await closed(pooled.launches);
  assert.deepEqual(calibrationPanelIdentity(panelArgs("calibration", "sonnet,conventions")).seats.map(seat => seat.route), ["pool", "pool"]);

  const withCodex = "sonnet,conventions,codex-gpt-6.2-sol";
  const claudeStates = (seats: unknown[][]) => seats.slice(-2).filter(seat => seat[1] === "pool").map(([state, , reason]) => [state, reason]);
  const reviewed = [["reviewed", undefined], ["reviewed", undefined]];
  // The gateway answers the pool check only once the Codex review runs: a Codex seat that waited for the check never would.
  state.onProbe = answer => { void state.codexStarted.promise.then(answer); };
  assert.deepEqual(claudeStates((await run("codex-does-not-wait", undefined, withCodex)).seats), reviewed);
  state.onProbe = undefined;

  assert.equal(state.catalogReads, 1);
  assert.match(readFileSync(join(bin, "codex-routes"), "utf8"), /base_url='http:\/\/127\.0\.0\.1:\d+\/backend-api\/codex'/u);
  const codexPort = Number(/127\.0\.0\.1:(\d+)/u.exec(readFileSync(join(bin, "codex-routes"), "utf8"))![1]);
  await refusedConnection(codexPort);
  assert.deepEqual(calibrationPanelIdentity(panelArgs("calibration", withCodex)).seats.map(seat => seat.route), ["pool", "pool", "pool"]);

  const codexOnly = "codex-gpt-6.2-sol";
  const pooledIdentity = calibrationPanelIdentity(panelArgs("calibration", codexOnly)).identity;
  config.connector!.reviewSeatsUsePool = false;
  configure("on", JSON.stringify(config));
  assert.notEqual(calibrationPanelIdentity(panelArgs("calibration", codexOnly)).identity, pooledIdentity);
  config.connector!.reviewSeatsUsePool = true;
  configure("on", JSON.stringify(config));

  state.catalogStatus = "401 Unauthorized";
  rmSync(join(bin, "codex-reviews"));
  const codexRefused = await run("codex-refused", undefined, withCodex);
  assert.deepEqual(codexRefused.seats[0], ["unavailable", "pool", "The Codex gateway refused this machine's key"]);
  assert.deepEqual(claudeStates(codexRefused.seats), reviewed);
  assert.equal(existsSync(join(bin, "codex-reviews")), false);
  state.catalogStatus = "200 OK";
  state.status = "407 Proxy Authentication Required";
  const claudeRefused = await run("claude-refused", undefined, withCodex);
  assert.deepEqual(claudeStates(claudeRefused.seats).map(([state]) => state), ["unavailable", "unavailable"]);
  assert.equal(existsSync(join(bin, "codex-reviews")), true);
  state.status = "200 Connection Established";

  state.codexStarted = Promise.withResolvers<void>();
  rmSync(join(bin, "codex-reviews"));
  rmSync(join(bin, "port"));
  writeFileSync(join(bin, "needs-listener"), "");
  assert.deepEqual(claudeStates((await run("codex-shares-loop", undefined, withCodex)).seats), reviewed);
  assert.equal(existsSync(join(bin, "codex-reviews")), true);
  rmSync(join(bin, "needs-listener"));

  rmSync(join(bin, "port"));
  const realGit = (process.env.PATH ?? "").split(delimiter).map(directory => join(directory, "git")).find(path => existsSync(path) && path !== join(bin, "git"));
  assert.ok(realGit, "fixture needs Git");
  // The snapshot's diff first needs an answer from the pool listener, which a Git run that blocks its event loop never gets.
  writeFileSync(join(bin, "git"), `#!/bin/sh
case " $* " in *" diff "*) node "${bin}/knock.cjs" || exit 1; echo ran >> "${bin}/git-knocked" ;; esac
exec "${realGit}" "$@"
`, { mode: 0o700 });
  writeFileSync(join(bin, "knock.cjs"), `const socket = require("node:net").connect(Number(require("node:fs").readFileSync(__dirname + "/port", "utf8")), "127.0.0.1",
  () => socket.write(["CONNECT", "git.invalid:1", "HTTP/1.1"].join(" ") + "\\r\\n\\r\\n"));
socket.setTimeout(8000, () => process.exit(1));
socket.once("data", () => { socket.destroy(); });
`);
  try {
    assert.deepEqual(claudeStates((await run("git-shares-loop")).seats), reviewed);
    assert.equal(existsSync(join(bin, "git-knocked")), true);
  } finally {
    rmSync(join(bin, "git"));
  }

  // A preparation gate refuses an API seat's optional tools, so reaching its credential shows it got the Git gate.
  const absentHeader = join(scratch, "absent-header");
  writeFileSync(absentHeader, "", { mode: 0o600 });
  const apiRoute = { CAIRN_REVIEW_GATEWAY_BASE_URL: "http://127.0.0.1:9/v1", CAIRN_REVIEW_GATEWAY_HEADER_FILE: absentHeader };
  const priorRoute = Object.keys(apiRoute).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, apiRoute);
  const api = await run("api-seat-beside-pool", undefined, "sonnet,qwen3.8");
  for (const [name, value] of priorRoute) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  assert.deepEqual(api.seats.find(seat => seat[1] === "gateway"), ["unavailable", "gateway", "Seat credential is missing or inaccessible"]);

  const stopOpening = new AbortController();
  state.onProbe = () => stopOpening.abort();
  assert.deepEqual(claudeStates((await run("stopped-opening", stopOpening.signal)).seats),
    both("unavailable", "Round stopped: Review panel was cancelled"));
  state.onProbe = undefined;

  const stopCatalog = new AbortController();
  state.onCatalog = () => stopCatalog.abort();
  assert.deepEqual((await run("stopped-catalog", stopCatalog.signal, codexOnly)).seats,
    [["unavailable", "pool", "Round stopped: Review panel was cancelled"]]);
  state.onCatalog = undefined;

  writeFileSync(join(bin, "signed-out"), "");
  const refused = await run("seat-refused");
  assert.deepEqual(refused.seats.map(([state]) => state), ["unavailable", "unavailable"]);
  rmSync(join(bin, "signed-out"));

  writeFileSync(join(bin, "hang"), "");
  const abort = new AbortController();
  let reviewing = 0;
  state.onReview = () => { if (++reviewing === 2) abort.abort(); };
  const aborted = await run("run-aborted", abort.signal);
  assert.deepEqual(aborted.seats.map(([state]) => state), ["no_output", "no_output"]);
  await closed(aborted.launches);
  rmSync(join(bin, "hang"));

  state.status = "407 Proxy Authentication Required";
  assert.deepEqual((await run("not-answering")).seats, both("unavailable", "pool", "The gateway answered HTTP 407"));

  configure("broken", "{");
  rmSync(join(bin, "launches"), { force: true });
  rmSync(join(bin, "codex-reviews"), { force: true });
  for (const [id, seats, count] of [["unreadable", withCodex, 3], ["unreadable-codex-only", codexOnly, 1]] as const) {
    const output: string[] = [];
    const refusals: string[] = [];
    const exitCode = await runReviewPanelCommand(panelArgs(id, seats), line => output.push(line),
      { readSettings: unsetReviewSettings, admissionDirectory: directory, openAdmission: () => assert.fail("Unavailable reviewers entered admission"),
        onRefusal: line => refusals.push(line) });
    assert.deepEqual([exitCode, output], [2, []], id);
    assert.equal(refusals.length, 1, id);
    assert.equal([...refusals[0]!.matchAll(/The Cairn config could not be read/gu)].length, count, id);
    assert.equal(existsSync(join(bin, "launches")), false, id);
    assert.equal(existsSync(join(bin, "codex-reviews")), false, id);
  }
});

void test("only a reviewer that is plainly not set up is called so", posix, context => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cairn-not-set-up-")));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const own: SeatLogin = { kind: "own" };
  const gemini: SeatLogin = { kind: "own", gemini: {} as NonNullable<CairnConfig["connector"]> };
  const unreadable: SeatLogin = { kind: "unreadable", reason: "fixture" };
  type Row = { name: string; kind: "codex" | "sonnet" | "muse" | "neon" | "gemini" | "gateway"; absent: boolean; login?: SeatLogin;
    programs?: string[]; files?: Record<string, string>; env?: NodeJS.ProcessEnv; codexCommand?: string; says?: RegExp };
  const pool: SeatLogin = { kind: "pool", connector: {} as NonNullable<CairnConfig["connector"]> };
  const rows: Row[] = [
    { name: "codex is not installed", kind: "codex", absent: true, says: /not installed/u },
    { name: "codex was never signed in", kind: "codex", absent: true, programs: ["codex"], says: /Nobody has signed in/u },
    { name: "a named codex command was never signed in", kind: "codex", absent: true, codexCommand: "/opt/codex", says: /Nobody has signed in/u },
    { name: "codex was signed out", kind: "codex", absent: false, programs: ["codex"], files: { ".codex/auth.lock": "" } },
    { name: "a signed-out codex is off this PATH", kind: "codex", absent: false, files: { ".codex/auth.lock": "" } },
    { name: "codex has sessions and no login", kind: "codex", absent: false, programs: ["codex"], files: { ".codex/sessions/one": "" } },
    { name: "a signed-in codex is off this PATH", kind: "codex", absent: false, files: { ".codex/auth.json": "{}" } },
    { name: "codex has a configured folder", kind: "codex", absent: false, env: { CODEX_HOME: join(scratch, "nowhere") } },
    { name: "claude was never signed in", kind: "sonnet", absent: true, programs: ["claude"], files: { ".claude.json": '{"userID":"x"}' } },
    { name: "only the onboarding flag Cairn writes", kind: "sonnet", absent: true, programs: ["claude"],
      files: { ".claude.json": '{"hasCompletedOnboarding":true}' } },
    { name: "claude was signed out", kind: "sonnet", absent: false, programs: ["claude"], files: { ".claude/projects/one": "" } },
    { name: "a signed-out claude is off this PATH", kind: "sonnet", absent: false, files: { ".claude/projects/one": "" } },
    { name: "claude has a signed-in account", kind: "sonnet", absent: false, files: { ".claude.json": '{"oauthAccount":{}}' } },
    { name: "claude's account file cannot be parsed", kind: "sonnet", absent: false, programs: ["claude"], files: { ".claude.json": "{" } },
    { name: "a pool claude needs no login here", kind: "sonnet", absent: false, programs: ["claude"], login: pool },
    { name: "a pool claude is off this PATH", kind: "sonnet", absent: false, login: pool },
    { name: "claude has a configured folder", kind: "sonnet", absent: false, env: { CLAUDE_CONFIG_DIR: scratch } },
    { name: "muse has a named auth file", kind: "muse", absent: false, env: { MUSE_AUTH_PATH: join(scratch, "auth") } },
    { name: "muse has only its data folder", kind: "muse", absent: false, files: { ".local/share/muse/one": "" } },
    { name: "a Gemini route sets up a gemini seat", kind: "gemini", absent: false, login: gemini },
    { name: "a proxy address alone", kind: "gateway", absent: false, env: { YO_PROXY_URL: "" } },
    { name: "a proxy secret alone", kind: "gateway", absent: false, env: { YO_PROXY_SECRET: "fixture" } },
    { name: "muse is not installed", kind: "muse", absent: true },
    { name: "muse is below its floor", kind: "muse", absent: false, programs: ["muse"],
      files: { "bin/.muse-version": "1.0.0\n", ".config/muse/settings.json": "{}" } },
    { name: "the config has no Gemini gateway", kind: "neon", absent: true, programs: ["agy"], says: /on the host: cairn setup --add-gateway/u },
    { name: "agy is not installed", kind: "neon", absent: false, login: gemini },
    { name: "the Gemini gateway and agy are there", kind: "neon", absent: false, programs: ["agy"], login: gemini },
    { name: "the config cannot be read", kind: "neon", absent: false, login: unreadable },
    { name: "the config cannot be read for codex", kind: "codex", absent: false, login: unreadable },
    { name: "no gateway setting", kind: "gateway", absent: true },
    { name: "the config cannot be read for a gateway", kind: "gateway", absent: false,
      login: readSeatLogin([{ kind: "gateway" }], { unreadable: "fixture" }) },
    { name: "the config has a review gateway and the environment has nothing", kind: "gateway", absent: false,
      login: readSeatLogin([{ kind: "gateway" }], { connector: { yoAdapter: {} } as NonNullable<CairnConfig["connector"]> }) },
    { name: "a gateway set up and down", kind: "gateway", absent: false,
      env: { CAIRN_REVIEW_GATEWAY_BASE_URL: "http://127.0.0.1:9/v1", CAIRN_REVIEW_GATEWAY_HEADER_FILE: join(scratch, "header") } },
    { name: "the owner was asked for a route it could not prepare", kind: "gateway", absent: false, env: { CAIRN_REVIEW_GATEWAY_BASE_URL: "" } },
    { name: "one bad gateway setting", kind: "gateway", absent: false, env: { CAIRN_REVIEW_GATEWAY_BASE_URL: "not a url" } },
  ];
  for (const [index, row] of rows.entries()) {
    const home = join(scratch, String(index));
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    for (const program of row.programs ?? []) writeFileSync(join(bin, program), "", { mode: 0o700 });
    for (const [file, body] of Object.entries(row.files ?? {})) {
      mkdirSync(dirname(join(home, file)), { recursive: true });
      writeFileSync(join(home, file), body);
    }
    const env = { PATH: bin, ...row.env };
    const reason = seatNotSetUp({ kind: row.kind }, row.login ?? own, row.codexCommand, env, home);
    assert.equal(reason !== undefined, row.absent, row.name);
    if (row.says) assert.match(reason!, row.says, row.name);
  }
});

void test("no seat opens a gateway route while this machine's connector says the gateways move", posix, async context => {
  const { scratch } = requestSandbox(context);
  await geminiGateway(context, scratch, () => assert.fail("No model request is made"));
  const good = (JSON.parse(readFileSync(join(scratch, "cairn", "config.json"), "utf8")) as CairnConfig).connector!;
  const root = await realpath(await mkdtemp(join(tmpdir(), "c7407-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const credentialPath = join(root, "credential.json");
  await writeFile(credentialPath, JSON.stringify({ nodeId: "machine", secret: "made-up-machine-secret" }), { mode: 0o600 });
  const connector = { ...good, uplink: { ...good.uplink, credentialPath }, paths: { ...good.paths, stateRoot: root } };
  const listener = await startSpawnRelayListener({ socketPath: resolveSpawnRelaySocketPath(root), key: deriveLaneStartKey("made-up-machine-secret"),
    relay: () => Promise.reject(new Error("unused")), gatewaysMoving: () => true });
  context.after(() => listener.close());
  const seats = [{ kind: "gemini" }, { kind: "claude" }];
  const logins = openSeatLogins({ kind: "pool", connector, gemini: connector }, seats, context.signal);
  context.after(() => logins.release());
  for (const seat of seats) assert.deepEqual(await logins.for(seat), { refusal: "Gateways are moving" });
});
