import { readFile } from "node:fs/promises";
import { resolveConfigFilePath, type ConfigEnvironment, type CairnConfigInput } from "@cairn/contract/config";
import { MEMBER_INSTALL_SERVICE_PREFIX, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { readDarwinJobArguments, type DarwinConnectorQualificationRequest } from "@cairn/host-service";
import { readInstallRecord } from "./host-install-record.ts";
import { classifyMemberHandoffConfig } from "./member-handoff-config.ts";
import { memberHandoffPath } from "./member-handoff-guard.ts";
import { runMemberHandoff } from "./member-handoff.ts";
import { retiredMemberValueSpans } from "./member-config-legacy.ts";
import { socketPath } from "./member-install-record.ts";
import { requireSetup, type SetupAnswers } from "./setup-answer-schema.ts";
import { SetupInputError } from "./setup-input-error.ts";
import { entryAt } from "./uninstall-files.ts";

export const ADOPT_HINT = "Existing connector found. Rerun with --adopt-connector <label> --adopt-herdr <label>.";
const HOST_REFUSAL = "Cannot exclude local host ownership.";
const MANAGED_LABELS = [MEMBER_INSTALL_SERVICE_PREFIX + "connector", MEMBER_INSTALL_SERVICE_PREFIX + "herdr"] as const;

export type AdoptJobs = Readonly<{ connector: string; herdr: string }>;
export type AdoptOutcome = "adopted" | "adopted with drift" | "already adopted" | "rolled back";
export type AdoptOptions = Readonly<{
  environment: ConfigEnvironment;
  platform: NodeJS.Platform;
  repositoryRoot: string;
  print: (line: string) => void;
  handoff?: typeof runMemberHandoff;
  readArguments?: (label: string) => ReturnType<typeof readDarwinJobArguments>;
}>;

export function adoptJobs(connector: string | undefined, herdr: string | undefined): AdoptJobs | undefined {
  if (connector === undefined && herdr === undefined) return undefined;
  requireSetup(connector !== undefined && herdr !== undefined && connector !== herdr, "--adopt-connector and --adopt-herdr go together.");
  return { connector, herdr };
}

async function anyPresent(paths: readonly string[]): Promise<boolean> {
  for (const path of paths) if (await entryAt(path) !== undefined) return true;
  return false;
}

/** The fresh-start host exclusion, with only fixed messages: a parse error can quote the config. */
async function classify(text: string, environment: ConfigEnvironment, nodeId: string, uplink: string) {
  try { return await classifyMemberHandoffConfig(text, environment, nodeId, uplink); }
  catch (error) { throw new SetupInputError(error instanceof Error && error.message === HOST_REFUSAL ? HOST_REFUSAL : "Cannot validate installed config."); }
}

/** A config from before guided setup: a connector beside an inert fleet stanza or the retired key, with no host path or install record on disk. */
export async function legacyConnectorOnly(text: string, environment: ConfigEnvironment): Promise<boolean> {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return false; }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const { connector, sidecar, daemon } = raw as { connector?: { uplink?: { url?: unknown } }; sidecar?: { fleet?: unknown }; daemon?: { nodeId?: unknown } };
  const uplink = connector?.uplink?.url;
  if (typeof uplink !== "string" || typeof daemon?.nodeId !== "string") return false;
  if (sidecar?.fleet === undefined && retiredMemberValueSpans(text).length === 0) return false;
  let hostPaths: readonly string[];
  try { ({ hostExclusion: { hostPaths } } = await classifyMemberHandoffConfig(text, environment, daemon.nodeId, uplink)); } catch { return false; }
  return !await anyPresent(hostPaths);
}

/** Plain setup on a legacy connector names the adopt flags instead of failing on its config; saved answers mean setup already owns it. */
export async function refuseUnadoptedConnector(text: string, environment: ConfigEnvironment, answersSaved: boolean): Promise<void> {
  if (!answersSaved && await legacyConnectorOnly(text, environment)) throw new SetupInputError(ADOPT_HINT);
}

/** Hands the named legacy jobs over to the managed connector, or recovers an interrupted handoff. Never writes a credential of its own. */
export async function adoptExistingConnector(jobs: AdoptJobs, answers: SetupAnswers, options: AdoptOptions): Promise<AdoptOutcome> {
  requireSetup(options.platform === "darwin", "--adopt-connector requires macOS.");
  requireSetup(answers.role === "member", "--adopt-connector requires a member.");
  const { environment } = options;
  const configPath = resolveConfigFilePath(environment);
  const handoff = async (qualification: Omit<DarwinConnectorQualificationRequest, "configPath" | "managedLabels">): Promise<AdoptOutcome> => {
    const outcome = await (options.handoff ?? runMemberHandoff)({
      environment, platform: options.platform, repositoryRoot: options.repositoryRoot, answers, preservedPaths: [], print: options.print,
      qualification: { ...qualification, configPath, managedLabels: MANAGED_LABELS } });
    return outcome === "committed" ? "adopted" : outcome === "committed with drift" ? "adopted with drift" : "rolled back";
  };
  if (await entryAt(memberHandoffPath(environment)) !== undefined) {
    // Recovery reads only the journal and the two labels, so nothing else may stand in its way.
    return handoff({ sockets: ["", ""], hostPaths: [],
      connector: { label: jobs.connector, programArguments: [""] }, herdr: { label: jobs.herdr, programArguments: [""] } });
  }
  requireSetup(!MANAGED_LABELS.some(label => label === jobs.connector || label === jobs.herdr), HOST_REFUSAL);
  const recordPath = resolveHostInstallPaths(environment, answers.nodeId).recordPath;
  if (await entryAt(recordPath) !== undefined) {
    const problems: string[] = [];
    const { member } = await readInstallRecord(recordPath, problems);
    requireSetup(problems.length === 0, "Cannot validate installed member record.");
    requireSetup(member !== undefined, HOST_REFUSAL);
    requireSetup(member.retainedAdmission?.legacyConnector.label === jobs.connector && (member.externalHerdr?.label ?? jobs.herdr) === jobs.herdr
      && member.nodeId === answers.nodeId && member.uplinkUrl === answers.destination.uplinkUrl
      && member.reviewResearchHostNodeId === answers.destination.reviewResearchHost, "This member is already installed.");
    return "already adopted";
  }
  let text: string;
  try { text = await readFile(configPath, "utf8"); }
  catch { throw new SetupInputError("Cannot read installed config."); }
  const { config, hostExclusion } = await classify(text, environment, answers.nodeId, answers.destination.uplinkUrl);
  requireSetup(!await anyPresent(hostExclusion.hostPaths), HOST_REFUSAL);
  const [feed, client] = socketsOf(config);
  requireSetup(feed !== undefined && client !== undefined, "Cannot read the connector sockets.");
  const read = options.readArguments ?? (label => readDarwinJobArguments(label));
  const [connectorArguments, herdrArguments] = await Promise.all([read(jobs.connector), read(jobs.herdr)]);
  requireSetup(connectorArguments !== undefined, `Cannot read job ${jobs.connector}.`);
  requireSetup(herdrArguments !== undefined, `Cannot read job ${jobs.herdr}.`);
  return handoff({ sockets: [feed, client], hostPaths: [],
    connector: { label: jobs.connector, programArguments: connectorArguments }, herdr: { label: jobs.herdr, programArguments: herdrArguments } });
}

function socketsOf(config: CairnConfigInput): (string | undefined)[] {
  return [config.daemon?.stateFeedUrl, config.connector?.daemon.clientSocketUrl].map(url => url === undefined ? undefined : socketPath(url));
}
