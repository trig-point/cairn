import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { RETIRED_AGENT_CREDENTIALS_KEY, type CairnConfigInput } from "@cairn/contract/config";
import { parseMachineCredential, type MachineCredential } from "@cairn/contract/fleet";
import { MEMBER_INSTALL_SERVICE_PREFIX, resolveMemberInstallPaths, resolveSetupAnswersPath } from "@cairn/contract/install-config";
import { herdrServerArguments, readDarwinJobArguments } from "@cairn/host-service";
import { launchdInventory } from "./install-inventory.mts";
import { checked, execute } from "./install-macos-host-guest.mts";
import { bootOutSidecar, launchdJobGone } from "./install-sidecar-swap.mts";

import type { AdoptMode } from "../../../ci/installed-product.mts";

type Cli = (name: string, args: string[]) => Promise<{ code: number | null; text: string }>;
export type AdoptedMember = { mode: AdoptMode; domain: string; credential: MachineCredential; legacyCredential: string; retained: ReadonlyMap<string, string>; herdrPid: string | undefined };

const LEGACY_LABELS = { connector: "legacy-cairn-connector", herdr: "legacy-cairn-herdr" } as const;
const MANAGED_LABELS = { connector: `${MEMBER_INSTALL_SERVICE_PREFIX}connector`, herdr: `${MEMBER_INSTALL_SERVICE_PREFIX}herdr` } as const;
const ADOPT_HINT = "Existing connector found. Rerun with --adopt-connector <label> --adopt-herdr <label>.";
const JOB_WAIT_MS = 60_000;

/** The M5's shape: the connector beside an inert host fleet stanza and the retired key, reading a credential outside the member folder. */
export function legacyMemberConfig(text: string, credentialPath: string, connectorLabel: string): string {
  const config = JSON.parse(text) as CairnConfigInput;
  if (config.connector === undefined) throw new Error("Installed member connector config is missing");
  delete config.corpus?.authoringRoot;
  delete config.corpus?.databasePath;
  if (config.corpus?.canonicalNodeId === config.daemon.nodeId) delete config.corpus.canonicalNodeId;
  config.connector.uplink.credentialPath = credentialPath;
  config.connector.supervisor = { kind: "launchd", label: connectorLabel };
  config.sidecar.fleet = { machines: [{ nodeId: config.daemon.nodeId, credentialPath }] };
  return `${JSON.stringify({ [RETIRED_AGENT_CREDENTIALS_KEY]: {}, ...config }, null, 2)}\n`;
}

export function legacyHerdrArguments(managed: readonly string[], session?: string): string[] {
  const binary = managed[0];
  if (binary === undefined || !isAbsolute(binary)) throw new Error("The installed Herdr job has no absolute server program");
  return [binary, ...herdrServerArguments(session)];
}

export function requireCredentialIdentity(text: string, expected: MachineCredential): void {
  const actual = credentialFromText(text);
  if (actual.nodeId !== expected.nodeId || actual.secret !== expected.secret) throw new Error("Member credential identity changed");
}

function credentialFromText(text: string): MachineCredential {
  try { return parseMachineCredential(JSON.parse(text)); }
  catch { throw new Error("Member credential is unreadable"); }
}

export function launchdServicePath(output: string): string | undefined {
  const environment = /^\tenvironment = \{\r?\n((?:\t\t[^\r\n]*\r?\n)*)\t\}\r?$/mu.exec(output)?.[1];
  return environment === undefined ? undefined : /^\t\tPATH => ([^\r\n]+)\r?$/mu.exec(environment)?.[1];
}

/** Names of the snapshot entries that differ; an absent file and a missing job are values too. */
function changedEntries(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter(key => before.get(key) !== after.get(key)).sort();
}

const hashed = (bytes: Buffer | undefined) => bytes === undefined ? "absent" : createHash("sha256").update(bytes).digest("hex");
const readOptional = (path: string) => readFile(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
  return undefined;
});

async function jobPid(domain: string, label: string): Promise<string | undefined> {
  const result = await execute("/bin/launchctl", ["print", `${domain}/${label}`], { timeoutMs: 15_000 });
  if (launchdJobGone({ code: result.code ?? 1, output: result.stdout + result.stderr })) return undefined;
  return /^\s*state = running$/mu.test(result.stdout) ? /^\s*pid = (\d+)$/mu.exec(result.stdout)?.[1] ?? "running" : "loaded";
}

async function waitForJobs(domain: string, labels: readonly string[]): Promise<void> {
  const deadline = Date.now() + JOB_WAIT_MS;
  for (;;) {
    const pids = await Promise.all(labels.map(label => jobPid(domain, label)));
    if (pids.every(pid => pid !== undefined && /^\d+$/u.test(pid))) return;
    if (Date.now() >= deadline) throw new Error(`launchd jobs not running: ${labels.join(", ")}`);
    await wait(1000);
  }
}

/** Replaces the managed jobs with hand-made ones and drops the setup answers and install record, keeping the receipt. */
async function plantLegacyMember(home: string, nodeId: string, domain: string): Promise<{ legacyCredential: string; plists: string[] }> {
  const environment = { ...process.env, HOME: home };
  const paths = resolveMemberInstallPaths(environment, nodeId), agents = join(home, "Library", "LaunchAgents");
  const legacyCredential = join(home, ".cairn-legacy", "credential.json");
  const configText = await readFile(paths.configPath, "utf8");
  const { daemon } = JSON.parse(configText) as CairnConfigInput;
  const managedHerdr = await readDarwinJobArguments(MANAGED_LABELS.herdr, { agentsDirectory: agents });
  const herdrArguments = legacyHerdrArguments(managedHerdr ?? [], daemon.session);
  for (const label of Object.values(MANAGED_LABELS)) await bootOutSidecar(`${domain}/${label}`);
  const plists: string[] = [];
  for (const kind of ["herdr", "connector"] as const) {
    const managed = join(agents, `${MANAGED_LABELS[kind]}.plist`), legacy = join(agents, `${LEGACY_LABELS[kind]}.plist`);
    await copyFile(managed, legacy);
    await chmod(legacy, 0o644);
    await checked("/usr/bin/plutil", ["-replace", "Label", "-string", LEGACY_LABELS[kind], legacy]);
    if (kind === "herdr") {
      // Qualification compares the loaded program and arguments with the running server.
      await checked("/usr/bin/plutil", ["-replace", "ProgramArguments", "-json", JSON.stringify(herdrArguments), legacy]);
    }
    await rm(managed);
    plists.push(legacy);
  }
  await mkdir(dirname(legacyCredential), { recursive: true, mode: 0o700 });
  await copyFile(paths.credentialPath, legacyCredential);
  await chmod(legacyCredential, 0o600);
  await rm(paths.credentialPath);
  await writeFile(paths.configPath, legacyMemberConfig(configText, legacyCredential, LEGACY_LABELS.connector), { mode: 0o600 });
  for (const path of [paths.recordPath, resolveSetupAnswersPath(environment)]) await rm(path, { force: true });
  for (const plist of plists) await checked("/bin/launchctl", ["bootstrap", domain, plist]);
  await waitForJobs(domain, Object.values(LEGACY_LABELS));
  return { legacyCredential, plists };
}

/** Plants the legacy member, then proves the hint, the adoption, a settled rerun and the ownership control. */
export async function adoptLegacyMember(home: string, nodeId: string, answersFile: string, mode: AdoptMode, cli: Cli): Promise<AdoptedMember> {
  const environment = { ...process.env, HOME: home };
  const paths = resolveMemberInstallPaths(environment, nodeId), savedAnswers = resolveSetupAnswersPath(environment);
  const chosen = (JSON.parse(await readFile(answersFile, "utf8")) as { answers: { agents: string[]; destination: { modelGatewayMachine: unknown } } }).answers;
  if (chosen.agents.length !== 2) throw new Error("Adoption needs both agent CLIs on the member guest");
  if (typeof chosen.destination.modelGatewayMachine !== "string") throw new Error("The paired host offers no model gateway to adopt into");
  const domain = `gui/${process.getuid!()}`;
  const { legacyCredential, plists } = await plantLegacyMember(home, nodeId, domain);
  const credential = credentialFromText(await readFile(legacyCredential, "utf8"));
  if (credential.nodeId !== nodeId) throw new Error("The legacy credential names another member");
  const files = [paths.configPath, paths.recordPath, savedAnswers, paths.credentialPath, legacyCredential, ...plists,
    ...Object.values(MANAGED_LABELS).map(label => join(home, "Library", "LaunchAgents", `${label}.plist`))];
  const snapshot = async () => {
    const entries = new Map([["launchd", launchdInventory(await checked("/bin/launchctl", ["list"])).join(",")]]);
    for (const path of files) entries.set(path, hashed(await readOptional(path)));
    for (const label of [...Object.values(MANAGED_LABELS), ...Object.values(LEGACY_LABELS)]) entries.set(label, await jobPid(domain, label) ?? "absent");
    return entries;
  };
  const requireSame = async (before: ReadonlyMap<string, string>, what: string) => {
    const changed = changedEntries(before, await snapshot());
    if (changed.length > 0) throw new Error(`${what}: ${changed.map(entry => entry.startsWith(home) ? `~${entry.slice(home.length)}` : entry).join(", ")}`);
  };

  const legacy = await snapshot();
  const plain = await cli("adopt-hint", ["setup", "--answers", answersFile]);
  if (plain.code === 0 || !plain.text.includes(ADOPT_HINT)) throw new Error(`Plain setup did not name the adopt flags (exit ${plain.code})`);
  await requireSame(legacy, "Plain setup changed the legacy member");

  // Answers saved before adoption list the same agents in another order; the handoff must not read that as a change.
  await mkdir(dirname(savedAnswers), { recursive: true, mode: 0o700 });
  await writeFile(savedAnswers, `${JSON.stringify({ ...chosen, agents: [...chosen.agents].reverse() }, null, 2)}\n`, { mode: 0o600 });
  const adopt = ["setup", "--adopt-connector", LEGACY_LABELS.connector, "--adopt-herdr", LEGACY_LABELS.herdr, "--answers", answersFile];
  const adopted = await cli("adopt", adopt);
  if (adopted.code !== 0 || !adopted.text.includes("Connector adopted.")) throw new Error(`Adoption failed (exit ${adopted.code})`);
  for (const path of [paths.credentialPath, legacyCredential]) {
    requireCredentialIdentity(await readFile(path, "utf8"), credential);
  }
  const servicePath = launchdServicePath(await checked("/bin/launchctl", ["print", `${domain}/${MANAGED_LABELS.connector}`]));
  const claude = servicePath === undefined ? undefined : await execute("/usr/bin/env", ["-i", `PATH=${servicePath}`, `HOME=${home}`, "claude", "--version"], { timeoutMs: 60_000 });
  if (claude?.code !== 0) throw new Error("The managed connector's PATH does not run claude");

  const settled = await snapshot();
  const rerun = await cli("adopt-rerun", adopt);
  if (rerun.code !== 0 || !rerun.text.includes("Connector already adopted.")) throw new Error(`Adoption rerun failed (exit ${rerun.code})`);
  const plainRerun = await cli("setup-rerun", ["setup", "--answers", answersFile]);
  if (plainRerun.code !== 0) throw new Error(`Plain setup rerun failed (exit ${plainRerun.code})`);
  await requireSame(settled, "A settled rerun changed the adopted member");
  const other = await cli("adopt-other", [...adopt.slice(0, 4), "legacy-cairn-other", ...adopt.slice(5)]);
  if (other.code === 0 || !other.text.includes("This member is already installed.")) throw new Error("Adoption under another Herdr job did not refuse");

  const record = JSON.parse(await readFile(paths.recordPath, "utf8")) as { member?: { retainedAdmission?: { preservedPaths?: unknown } } };
  const preserved = record.member?.retainedAdmission?.preservedPaths;
  // Setup passes no preserved paths of its own; the handoff adds only its config backup.
  if (!Array.isArray(preserved) || preserved.length !== 1 || typeof preserved[0] !== "string" || !preserved[0].startsWith(`${paths.configPath}.`)) {
    throw new Error("Adopted record preserves more than the handoff's config backup");
  }
  if (mode === "stopped") {
    await bootOutSidecar(`${domain}/${LEGACY_LABELS.herdr}`);
  }
  const backup = preserved[0];
  const retained = new Map(await Promise.all([...plists, backup].map(async path => [path, hashed(await readFile(path))] as const)));
  if (retained.get(backup) !== legacy.get(paths.configPath)) throw new Error("Adopted config backup differs from the legacy config");
  return { mode, domain, credential, legacyCredential, retained, herdrPid: settled.get(LEGACY_LABELS.herdr) };
}

/** After uninstall: the managed connector is gone, the legacy files and credential stay, and external Herdr is as it was. */
export async function adoptedUninstallProblems(member: AdoptedMember, uninstallOutput: string, nodeId: string, readJob = jobPid): Promise<string[]> {
  const problems: string[] = [];
  if (uninstallOutput.split(/\r?\n/u).includes(`Registry revoked: ${nodeId}`)) problems.push("Uninstall revoked the retained admission");
  if (await readJob(member.domain, MANAGED_LABELS.connector) !== undefined) problems.push("The managed connector is still loaded");
  for (const [path, before] of member.retained) {
    const bytes = await readOptional(path);
    if (bytes === undefined) problems.push(`Retained file removed: ${path}`);
    else if (hashed(bytes) !== before) problems.push(`Retained file changed: ${path}`);
  }
  try { requireCredentialIdentity(await readFile(member.legacyCredential, "utf8"), member.credential); }
  catch { problems.push("The legacy credential is unreadable or changed"); }
  const herdr = await readJob(member.domain, LEGACY_LABELS.herdr);
  if (member.mode === "running" ? herdr !== member.herdrPid : herdr !== undefined) problems.push(`External Herdr changed: ${herdr ?? "absent"}`);
  return problems;
}

/** Leftover lines the verify step may ignore: the external Herdr job and its process, kept running on purpose. */
export function expectedLeftover(member: AdoptedMember | undefined, line: string): boolean {
  return member?.mode === "running" && (line === `Cairn service still loaded: ${LEGACY_LABELS.herdr}`
    || member.herdrPid !== undefined && line.startsWith(`Cairn process still running: ${member.herdrPid} `));
}
