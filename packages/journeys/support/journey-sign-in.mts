import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseToml } from "smol-toml";
import { privateAccessFile, privateDirectory, writePrivateNewFile } from "./install-access.mts";
import { configureStandIn, STAND_IN_PORT, STAND_IN_TOKEN } from "./stand-in-model.mts";
import { journeySignInEvidence, parseSignInEvidenceBatch, record, signInHistoryDirectory, signInSecrets } from "./journey-sign-in-evidence.mts";
import { journeySignInStatus, type JourneyAgent, type SignInOutput } from "./journey-sign-in-status.mts";

type SignInStage = "stand-in" | "deployed";
type Environment = Readonly<NodeJS.ProcessEnv>;
type Launch = Readonly<{ account: string; environment: Environment; cwd?: string }>;
type Cli = (args: string[], environment: Environment, input?: string) => Promise<SignInOutput>;
type SignInOptions = Readonly<{
  agent: JourneyAgent;
  accountHome: string;
  account: string;
  environment: Environment;
  privateRunDirectory: string;
  codex: Cli;
  claude: Cli;
  readClaudeKeychain?: () => Promise<string>;
  mask: (command: string) => void;
  privateCodexAuthFile?: string;
}>;
type Snapshot = readonly (string | null)[];
const statusArgs = { claude: ["auth", "status", "--json"], codex: ["login", "status"] };
const nativeHome = process.platform === "win32" ? "USERPROFILE" : "HOME";
const envOverride = /^(?:ANTHROPIC_|CLAUDE_CODE_OAUTH_TOKEN$|CLAUDE_CODE_USE_|CLAUDE_CODE_SKIP_|OPENAI_|CODEX_API_KEY$|CODEX_HOME$|CODEX_SQLITE_HOME$|CLAUDE_CONFIG_DIR$)/iu;
const standInResidue = new RegExp(`${STAND_IN_TOKEN}|"stand-?in"|(?:127\\.0\\.0\\.1|localhost):${STAND_IN_PORT}`, "iu");
const digest = (bytes: Buffer | null) => bytes === null ? null : createHash("sha256").update(bytes).digest("hex");
const refuse = (reason: string): never => { throw new Error(`JOURNEY_SIGN_IN_REFUSED ${reason}`); };

function checkedCredential(credential: string | undefined): string {
  return credential === undefined || standInResidue.test(credential) ? refuse("credential-unavailable") : credential;
}

function readOptional(path: string): Promise<Buffer | null> {
  return lstat(path).then(info => {
    if (!info.isFile() || info.nlink !== 1) return refuse("unsafe-file");
    return readFile(path).catch(() => refuse("unreadable-file"));
  }, (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : refuse("unreadable-file"));
}

async function seedFileId(path: string): Promise<string | undefined> {
  const info = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : refuse("placement"));
  if (!info) return undefined;
  if (!info.isFile() || info.ino === 0n) return refuse("placement");
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

function pathKey(path: string): string {
  return process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
}

function inside(parent: string, child: string): boolean {
  const path = relative(pathKey(parent), pathKey(child));
  return path.length > 0 && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

function scoped(options: SignInOptions) {
  const { accountHome, environment, privateRunDirectory } = options;
  const realClaude = environment.CLAUDE_CONFIG_DIR ?? join(accountHome, ".claude");
  const realCodex = environment.CODEX_HOME ?? join(accountHome, ".codex");
  const realState = join(environment.CLAUDE_CONFIG_DIR ?? accountHome, ".claude.json");
  const privateRoot = join(privateRunDirectory, "agent-sign-in");
  if (!isAbsolute(accountHome) || ![realClaude, realCodex, privateRunDirectory].every(path => isAbsolute(path) && inside(accountHome, path))
    || [realClaude, realCodex].some(path => pathKey(path) === pathKey(privateRunDirectory) || inside(path, privateRunDirectory) || inside(privateRunDirectory, path))) return refuse("home");
  const standInClaude = join(privateRoot, "claude"), standInCodex = join(privateRoot, "codex");
  const standInState = join(standInClaude, ".claude.json");
  const clean = Object.fromEntries(Object.entries(environment).filter(([name]) => !envOverride.test(name) && name.toUpperCase() !== nativeHome));
  return {
    privateRoot, realClaude, realCodex, realState, standInClaude, standInCodex, standInState,
    standIn: { ...clean, [nativeHome]: accountHome, CLAUDE_CONFIG_DIR: standInClaude, CODEX_HOME: standInCodex },
    deployed: { ...clean, [nativeHome]: accountHome, CLAUDE_CONFIG_DIR: environment.CLAUDE_CONFIG_DIR, CODEX_HOME: realCodex },
  };
}

/** A member install's gateway default, and nothing but Cairn's own keys between its marks. */
const gatewayBlock = /# >>> cairn model gateway >>>\r?\n(?:(?:model_provider='cairn-gateway-default'|model_providers\.cairn-gateway-default\.(?:name|base_url|wire_api|supports_websockets|auth\.command|auth\.args)=.*)\r?\n)+# <<< cairn model gateway <<<\r?\n/u;

async function assertRealFiles(options: SignInOptions, paths: ReturnType<typeof scoped>, files: readonly (Buffer | null)[]) {
  const texts = files.map(bytes => bytes?.toString("utf8") ?? "");
  if (texts.some(text => standInResidue.test(text))) refuse("stand-in-residue");
  try {
    const settings: unknown = texts[1] ? JSON.parse(texts[1]) : {};
    if (!record(settings) || (settings.env !== undefined && (!record(settings.env) || Object.keys(settings.env).some(name => envOverride.test(name))))) refuse("claude-provider-override");
    if (options.agent === "codex") {
      const config = parseToml((texts[4] ?? "").replace(gatewayBlock, ""));
      if (config.cli_auth_credentials_store !== "file" || config.model_provider !== undefined && config.model_provider !== "openai"
        || config.model_providers !== undefined || config.profile !== undefined || config.profiles !== undefined) refuse("codex-provider-override");
    }
  } catch { return refuse("unqualified-config"); }
  for (const path of [paths.realClaude, paths.realCodex]) {
    const actual = await realpath(path).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? path : refuse("home"));
    if (pathKey(actual) !== pathKey(path)) refuse("home");
  }
}

function checkLaunch(expected: Environment, { agent, account, accountHome }: SignInOptions, actual: Launch): void {
  const relevant = Object.entries(actual.environment).filter(([name, value]) => value !== undefined && envOverride.test(name));
  if (actual.account !== account || relevant.some(([name, value]) => value === undefined || !isAbsolute(value) || !expected[name] || pathKey(value) !== pathKey(expected[name]))
    || ["CLAUDE_CONFIG_DIR", "CODEX_HOME"].some(name => expected[name] !== undefined && actual.environment[name] === undefined)) refuse("installed-home");
  if (agent === "claude" && expected.CLAUDE_CONFIG_DIR === undefined) {
    const home = actual.environment[nativeHome] ?? (process.platform === "win32"
      ? Object.entries(actual.environment).find(([name]) => name.toUpperCase() === nativeHome)?.[1] : undefined);
    if (!home || !isAbsolute(home) || pathKey(home) !== pathKey(accountHome)) refuse("installed-home");
  }
}

async function atomicPrivateWrite(path: string, bytes: Buffer): Promise<void> {
  const temporary = `${path}.${randomUUID()}.partial`;
  try {
    await writePrivateNewFile(temporary, bytes);
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

async function claudeProjectKey(cwd: string | undefined): Promise<string> {
  if (!cwd || !isAbsolute(cwd)) return refuse("corpus-registration");
  const start = await realpath(cwd).catch(() => refuse("corpus-registration"));
  for (let directory = start; ; directory = dirname(directory)) {
    const found = await lstat(join(directory, ".git")).then(() => true,
      (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? false : refuse("corpus-registration"));
    if (found) return directory;
    if (dirname(directory) === directory) return start;
  }
}

function localCorpusRegistration(bytes: Buffer | null, projectKey: string | undefined): unknown {
  if (!bytes || projectKey === undefined) return undefined;
  try {
    const config: unknown = JSON.parse(bytes.toString("utf8"));
    if (!record(config)) return refuse("corpus-registration");
    if (config.projects === undefined) return undefined;
    if (!record(config.projects)) return refuse("corpus-registration");
    const project = config.projects[projectKey] ?? config.projects[projectKey.replaceAll("\\", "/")];
    if (project === undefined) return undefined;
    if (!record(project)) return refuse("corpus-registration");
    if (project.mcpServers === undefined) return undefined;
    if (!record(project.mcpServers)) return refuse("corpus-registration");
    return project.mcpServers["cairn-corpus"];
  } catch { return refuse("corpus-registration"); }
}

function corpusRegistration(agent: JourneyAgent, bytes: Buffer | null) {
  try {
    const text = bytes?.toString("utf8") ?? "";
    const config: unknown = text === "" ? {} : agent === "claude" ? JSON.parse(text) : parseToml(text);
    if (!record(config)) return refuse("corpus-registration");
    const key = agent === "claude" ? "mcpServers" : "mcp_servers";
    const { [key]: servers, ...otherSettings } = config;
    if (servers !== undefined && !record(servers)) return refuse("corpus-registration");
    const { "cairn-corpus": entry, ...otherServers } = servers ?? {};
    return { entry, otherServers, otherSettings };
  } catch { return refuse("corpus-registration"); }
}

function cliAuthFailure(agent: JourneyAgent, output: SignInOutput): boolean {
  const authMessage = /^(?:Not logged in(?: · Please run \/login)?[.!]?|(?:API Error: )?401(?: Unauthorized|\s+\{.*\})?|ERROR: .*\b(?:401 Unauthorized|invalid_api_key|authentication_error)\b.*)$/iu;
  const codexUnauthorized = /^unexpected status 401 Unauthorized(?:$|[:\s])/iu;
  if (output.exitCode !== 0 && output.stderr.split(/\r?\n/u).some(line => authMessage.test(line.trim()))) return true;
  return output.stdout.split(/\r?\n/u).some(line => {
    try {
      const event: unknown = JSON.parse(line);
      if (!record(event)) return false;
      if (agent === "claude") return event.type === "result" && event.is_error === true
        && [event.result, ...(Array.isArray(event.errors) ? event.errors as unknown[] : [])].some(message => typeof message === "string" && authMessage.test(message.trim()));
      return (event.type === "error" || event.type === "turn.failed")
        && [event.message, record(event.error) ? event.error.message : undefined].some(message => typeof message === "string"
          && (authMessage.test(message.trim()) || codexUnauthorized.test(message.trim())));
    } catch { return false; }
  });
}

export function deployedSignInOutcome(agent: JourneyAgent, output: SignInOutput): "complete" | "sign-in-refused" | "failed" {
  return cliAuthFailure(agent, output) ? "sign-in-refused" : output.exitCode === 0 ? "complete" : "failed";
}

/** The lifecycle driver supplies account and home readback from the installed service's launch session. */
export function journeySignIn(options: SignInOptions) {
  const paths = scoped(options);
  const files = [
    join(paths.realClaude, ".credentials.json"), join(paths.realClaude, "settings.json"), paths.realState,
    join(paths.realCodex, "auth.json"), join(paths.realCodex, "config.toml"),
  ];
  const backup = join(paths.privateRoot, "recovery");
  const checkedBackup = join(paths.privateRoot, "recovery-checked");
  const manifest = join(backup, "manifest.json");
  const restored = join(paths.privateRoot, "restored");
  const drifted = join(backup, "isolation-failed");
  const standInLaunch = join(paths.privateRoot, "stand-in-launch");
  const corpusVerified = join(paths.privateRoot, "corpus-verified");
  const tokenHistory = signInHistoryDirectory(options.privateRunDirectory);
  const harvestPending = join(tokenHistory, "harvest-pending");
  const authFile = join(paths.realCodex, "auth.json");
  const seedIntent = join(paths.privateRoot, "codex-seed.target");
  const seedPending = join(paths.privateRoot, "codex-seed.pending");
  const seedActive = join(paths.privateRoot, "codex-seed.active");
  const target = JSON.stringify({ account: options.account, runDirectory: options.privateRunDirectory, authFile });
  const recoverSeed = async () => {
    const intent = await readOptional(seedIntent);
    if (intent === null) return;
    if (intent.toString() !== target) return refuse("placement");
    const active = (await readOptional(seedActive))?.toString();
    if (active !== undefined) {
      const current = await seedFileId(authFile);
      if (current !== undefined && current !== active) return refuse("seed-ownership");
      if (current !== undefined) await rm(authFile);
      await rm(seedActive);
    }
    await recoverPendingSeed(seedPending, authFile);
    await rm(seedIntent);
  };
  const withCodexSeed = async <Result,>(action: (recordReplacement?: () => Promise<void>) => Promise<Result>): Promise<Result> => {
    if (options.agent !== "codex") return action();
    if (!options.privateCodexAuthFile || await readOptional(authFile) !== null) return action();
    const source = await readWindowsCodexSignIn(options.privateCodexAuthFile).catch(() => refuse("placement"));
    await atomicPrivateWrite(seedIntent, Buffer.from(target));
    try {
      await writePrivateNewFile(seedPending, source);
      await link(seedPending, authFile);
      const originalId = await seedFileId(seedPending) ?? refuse("placement");
      await atomicPrivateWrite(seedActive, Buffer.from(originalId));
      await rm(seedPending);
      return await action(async () => {
        const replacement = await seedFileId(authFile);
        if (replacement !== undefined && replacement !== originalId) await atomicPrivateWrite(seedActive, Buffer.from(replacement));
      });
    } finally { await recoverSeed(); }
  };
  const snapshots = () => Promise.all(files.map(readOptional));
  const claudeEvidence = <Result,>(inspect: (credential: string) => Result) => inspectClaudeKeychain(options.readClaudeKeychain, inspect);
  const keychainDigest = async () => options.agent === "claude" ? claudeEvidence(credential => digest(Buffer.from(credential))) : null;
  const evidence = journeySignInEvidence(async () => {
    const values = options.agent === "claude"
      ? await claudeEvidence(credential => signInSecrets("claude", credential))
      : signInSecrets("codex", checkedCredential((await readOptional(files[3]!))?.toString("utf8")));
    const ambient = options.agent === "claude" ? options.environment.ANTHROPIC_API_KEY : options.environment.OPENAI_API_KEY;
    return ambient ? [...values, ambient] : values;
  }, options.mask, {
    read: () => readSignInEvidenceHistory(tokenHistory, true),
    save: async tokens => {
      await privateDirectory(tokenHistory);
      await atomicPrivateWrite(join(tokenHistory, `${randomUUID()}.json`), Buffer.from(JSON.stringify(tokens)));
    },
  });
  const probe = async () => {
    const output = await options[options.agent]([...statusArgs[options.agent]], paths.deployed).catch(() => refuse("probe-failed"));
    const status = journeySignInStatus(options.agent, output);
    if (status.status !== "signed-in") return refuse(status.status === "signed-out" ? "absent" : "probe-failed");
    if (options.agent === "claude" ? status.method !== "claude.ai" : !["chatgpt", "api-key"].includes(status.method ?? "")) refuse("source");
  };
  const withHarvest = async <Result,>(run: () => Promise<Result>, recordReplacement?: () => Promise<void>, beforeRun?: () => Promise<void>): Promise<Result> => {
    await evidence.refresh();
    await beforeRun?.();
    await writePrivateNewFile(harvestPending, Buffer.alloc(0));
    const result = await run();
    await evidence.refresh();
    await recordReplacement?.();
    await rm(harvestPending);
    return result;
  };
  const verifyLaunch = (stage: SignInStage, actual: Launch) => checkLaunch(stage === "stand-in" ? paths.standIn : paths.deployed, options, actual);
  const realCorpus = options.agent === "claude" ? paths.realState : files[4]!;
  const projectFor = (actual: Launch) => options.agent === "claude" ? claudeProjectKey(actual.cwd) : Promise.resolve(undefined);
  const corpusProof = (project: string | undefined, entry: unknown) => JSON.stringify({ account: options.account, project,
    registration: digest(Buffer.from(JSON.stringify(entry))) });
  const verifyCorpusProof = async (actual: Launch) => {
    const project = await projectFor(actual), current = await readOptional(realCorpus);
    const local = localCorpusRegistration(current, project);
    const effective = local === undefined ? corpusRegistration(options.agent, current).entry : local;
    if (!record(effective) || (await readOptional(corpusVerified))?.toString() !== corpusProof(project, effective)) refuse("corpus-registration");
  };
  const finishRestore = async (restoredAccount: string | undefined) => {
    if (restoredAccount !== options.account) {
      if (restoredAccount) return refuse("backup");
      await atomicPrivateWrite(restored, Buffer.from(options.account));
    }
    await rename(backup, checkedBackup);
    await rm(checkedBackup, { recursive: true });
  };
  return {
    environment: { "stand-in": paths.standIn, deployed: paths.deployed },
    evidence,
    tokenHistory,
    async verifyStandIn(actual: Launch): Promise<void> {
      verifyLaunch("stand-in", actual);
      if (await readOptional(manifest) === null) return refuse("backup");
      await writeFile(standInLaunch, options.account, { flag: "wx", mode: 0o600, flush: true });
    },
    async prepareStandIn(actual: Launch): Promise<void> {
      verifyLaunch("deployed", actual);
      await privateDirectory(paths.privateRoot);
      if (options.agent === "codex") await recoverSeed();
      await assertRealFiles(options, paths, await snapshots());
      if (await readOptional(restored) !== null) refuse("already-restored");
      await withCodexSeed(async recordReplacement => {
        if (options.agent === "codex" && await readOptional(authFile) === null) {
          await probe();
          return refuse("credential-unavailable");
        }
        const failure = await withHarvest(() => probe().then(() => undefined,
          (error: unknown) => error instanceof Error ? error : new Error("JOURNEY_SIGN_IN_REFUSED probe-failed")), recordReplacement);
        if (failure) throw failure;
      });
      const saved = await snapshots();
      const keychain = await keychainDigest();
      await assertRealFiles(options, paths, saved);
      if (await lstat(backup).then(() => true, (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? false : refuse("backup"))) refuse("backup");
      await privateDirectory(backup);
      for (const [index, bytes] of saved.entries()) {
        if (bytes !== null) await writePrivateNewFile(join(backup, String(index)), bytes);
      }
      const hashes = saved.map(digest);
      if (!isDeepStrictEqual(hashes, (await snapshots()).map(digest)) || keychain !== await keychainDigest()) refuse("changed-after-probe");
      await atomicPrivateWrite(manifest, Buffer.from(JSON.stringify({ account: options.account, files, hashes, keychain })));
      await configureStandIn(paths.standInCodex, paths.standInClaude, paths.standInState, async () =>
        (await options.codex(["login", "--with-api-key"], paths.standIn, `${STAND_IN_TOKEN}\n`).catch(() => refuse("stand-in-login"))).exitCode === 0, true);
      const auth = await readOptional(join(paths.standInCodex, "auth.json"));
      if (auth === null || !signInSecrets("codex", auth.toString("utf8")).every(token => token === STAND_IN_TOKEN)) refuse("stand-in-login");
      if (await readOptional(join(paths.standInClaude, ".credentials.json")) !== null) refuse("stand-in-claude-credentials");
    },
    async restoreAfterStandIn(quiesce: () => Promise<void>): Promise<void> {
      await quiesce().catch(() => refuse("quiesce"));
      await privateDirectory(paths.privateRoot);
      if (options.agent === "codex") await recoverSeed();
      let saved: unknown;
      const manifestBytes = await readOptional(manifest);
      const restoredAccount = (await readOptional(restored))?.toString();
      if (manifestBytes === null && restoredAccount === options.account) {
        await rm(checkedBackup, { recursive: true, force: true });
        return;
      }
      try { saved = manifestBytes && JSON.parse(manifestBytes.toString("utf8")); } catch { return refuse("backup"); }
      if (!record(saved) || saved.account !== options.account || !isDeepStrictEqual(saved.files, files) || !Array.isArray(saved.hashes)
        || saved.hashes.length !== files.length || !saved.hashes.every(hash => hash === null || typeof hash === "string" && /^[a-f\d]{64}$/u.test(hash))) return refuse("backup");
      const hashes: Snapshot = saved.hashes;
      const bytes = await Promise.all(hashes.map(async (hash, index) => hash === null ? null : readOptional(join(backup, String(index)))));
      if (!isDeepStrictEqual(hashes, bytes.map(digest))) return refuse("backup");
      const actual = (await snapshots()).map(digest);
      const changed = !isDeepStrictEqual(hashes, actual);
      if (changed && await readOptional(drifted) === null) await writeFile(drifted, "files", { flag: "wx", mode: 0o600, flush: true });
      for (const [index, file] of files.entries()) {
        if (actual[index] === hashes[index]) continue;
        const original = bytes[index]!;
        if (original === null) await rm(file);
        else {
          await mkdir(dirname(file), { recursive: true, mode: 0o700 });
          const temporary = join(backup, `${randomUUID()}.restore`);
          await writePrivateNewFile(temporary, original);
          await rename(temporary, file);
        }
      }
      if (!isDeepStrictEqual(hashes, (await snapshots()).map(digest))) return refuse("restore-readback");
      if (saved.keychain !== await keychainDigest()) {
        if (await readOptional(drifted) === null) await writeFile(drifted, "keychain", { flag: "wx", mode: 0o600, flush: true });
        return refuse("stand-in-changed-keychain");
      }
      if (await readOptional(drifted) !== null) refuse("stand-in-changed-real-files");
      await finishRestore(restoredAccount);
    },
    async deployed(actual: Launch, run: () => Promise<SignInOutput>): Promise<ReturnType<typeof deployedSignInOutcome>> {
      verifyLaunch("deployed", actual);
      if ((await readOptional(restored))?.toString() !== options.account || await readOptional(manifest) !== null) return refuse("restore-pending");
      if ((await readOptional(standInLaunch))?.toString() !== options.account) return refuse("stand-in-launch-unverified");
      if (options.agent === "codex") await recoverSeed();
      await assertRealFiles(options, paths, await snapshots());
      const output = await withCodexSeed(recordReplacement =>
        withHarvest(() => run().catch(() => refuse("deployed-cli-failed")), recordReplacement, () => verifyCorpusProof(actual)));
      return deployedSignInOutcome(options.agent, output);
    },
    async verifyCorpusRegistration(actual: Launch, register: (environment: Environment) => Promise<void>): Promise<void> {
      verifyLaunch("deployed", actual);
      if ((await readOptional(restored))?.toString() !== options.account || await readOptional(manifest) !== null) return refuse("restore-pending");
      const isolated = options.agent === "claude" ? paths.standInState : join(paths.standInCodex, "config.toml");
      const expected = corpusRegistration(options.agent, await readOptional(isolated)).entry;
      const projectKey = await projectFor(actual);
      const original = await readOptional(realCorpus);
      const { entry: existing, ...before } = corpusRegistration(options.agent, original);
      const local = localCorpusRegistration(original, projectKey);
      const effective = local === undefined ? existing : local;
      if (!record(expected) || effective !== undefined && !isDeepStrictEqual(effective, expected)) return refuse("corpus-registration");
      if (effective === undefined) await register(paths.deployed).catch(() => refuse("corpus-registration"));
      const current = await readOptional(realCorpus);
      const { entry, ...after } = corpusRegistration(options.agent, current);
      const localAfter = localCorpusRegistration(current, projectKey);
      const effectiveAfter = localAfter === undefined ? entry : localAfter;
      if (!isDeepStrictEqual(effectiveAfter, expected) || !isDeepStrictEqual(after, before)) refuse("corpus-registration");
      await atomicPrivateWrite(corpusVerified, Buffer.from(corpusProof(projectKey, effectiveAfter)));
    },
    async cleanStandIn(): Promise<void> {
      if ((await readOptional(restored))?.toString() !== options.account) return refuse("restore-pending");
      await rm(paths.standInClaude, { recursive: true });
      await rm(paths.standInCodex, { recursive: true });
    },
  };
}

async function readWindowsCodexSignIn(source: string): Promise<Buffer> {
  const { bytes } = await privateAccessFile(source, false);
  signInSecrets("codex", checkedCredential(bytes.toString("utf8")));
  return bytes;
}

async function recoverPendingSeed(pendingPath: string, authFile: string): Promise<void> {
  const pending = await seedFileId(pendingPath);
  if (!pending) return;
  if (await seedFileId(authFile) === pending) await rm(authFile);
  await rm(pendingPath);
}

/** Reads the private token history on the runner that will publish evidence. */
export async function readSignInEvidenceHistory(path: string, internal = false): Promise<string[]> {
  try {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : refuse("evidence-history"));
    if (info === null && internal) return [];
    if (!info?.isDirectory()) return refuse("evidence-history");
    await privateDirectory(path);
    const entries = await readdir(path);
    if (!internal && entries.some(name => !/^[a-f\d-]{36}\.json$/u.test(name))) return refuse("evidence-history");
    const names = entries.filter(name => /^[a-f\d-]{36}\.json$/u.test(name));
    if (names.length === 0 && !internal) return refuse("evidence-history");
    const batches = await Promise.all(names.map(async name => parseSignInEvidenceBatch((await privateAccessFile(join(path, name))).bytes)));
    return [...new Set(batches.flat())];
  } catch { return refuse("evidence-history"); }
}

async function inspectClaudeKeychain<Result>(override: SignInOptions["readClaudeKeychain"], inspect: (credential: string) => Result): Promise<Result> {
  if (override !== undefined) return inspect(checkedCredential(await override()));
  let evidence: Result | undefined;
  await readTartClaudeSignIn(credential => { evidence = inspect(checkedCredential(credential)); });
  return evidence ?? refuse("credential-unavailable");
}

/** Tart's desktop replica keeps Claude's OAuth item in its unlocked login keychain. */
function readTartClaudeSignIn(inspect: (credential: string) => void): Promise<void> {
  if (process.platform !== "darwin") return Promise.reject(new Error("JOURNEY_SIGN_IN_REFUSED keychain"));
  return new Promise((settle, reject) => {
    execFile("/usr/bin/security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
      { timeout: 15_000, maxBuffer: 65_536, windowsHide: true }, (error, stdout) => {
        if (error) { reject(new Error("JOURNEY_SIGN_IN_REFUSED keychain")); return; }
        try {
          const saved = stdout.trim();
          const decoded = /^(?:[a-f\d]{2})+$/iu.test(saved) ? Buffer.from(saved, "hex").toString("utf8") : saved;
          if (!decoded.startsWith("{")) return reject(new Error("JOURNEY_SIGN_IN_REFUSED keychain"));
          inspect(decoded);
        } catch (failure) {
          reject(failure instanceof Error ? failure : new Error("JOURNEY_SIGN_IN_REFUSED keychain"));
          return;
        }
        settle();
      });
  });
}
