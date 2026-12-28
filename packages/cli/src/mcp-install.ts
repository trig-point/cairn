import type { RunLock } from "@cairn/host-service";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { readFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseExistingConfig, resolveConfigFilePath, type CairnConfig } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { parseCorpusConfig, type CorpusConfig } from "@cairn/corpus-core/corpus-write-guard";
import { deriveCorpusLaunch, type CorpusLaunchInputs, type OwnedCorpusDefinition } from "./corpus-launch.ts";
import { preparePinnedMux, takeMuxInstallLock, type MuxContext } from "./mcp-mux-runtime.ts";
import { assertRegistrationTarget, claudeTarget, readRegistrationRecord, RegistrationError, type RegistrationRecord } from "./mcp-registration-record.ts";
import { claudeWriter, registerClaudeCorpus } from "./mcp-registration.ts";

export type McpInstallContext = MuxContext & ProgressContext & Readonly<{ progressClock?: Pick<AdmissionClock, "now" | "schedule"> }>;

export type InstalledCorpus = Readonly<{
  config: CairnConfig; paths: ReturnType<typeof resolveHostInstallPaths>; recordPath: string;
  record: RegistrationRecord | undefined; publisher: CorpusConfig;
}>;

const registrationRecordPath = (environment: MuxContext["environment"]) => join(resolveHostInstallPaths(environment, "").cairnState, "mcp-registration.json");

/** Reads the installed config, ownership record and publisher config; `check` runs between the record and publisher reads. */
export async function readInstalledCorpus(context: MuxContext, check: (record: RegistrationRecord | undefined) => void = () => undefined): Promise<InstalledCorpus> {
  const configPath = resolveConfigFilePath(context.environment);
  const config = parseExistingConfig(await readFile(configPath, "utf8"), configPath);
  const paths = resolveHostInstallPaths(context.environment, config.daemon.nodeId);
  const recordPath = registrationRecordPath(context.environment);
  const record = await readRegistrationRecord(recordPath);
  check(record);
  const publisher = parseCorpusConfig(await readFile(paths.publisherConfigPath, "utf8"));
  if (publisher === null) throw new RegistrationError("Corpus publisher config is invalid");
  return { config, paths, recordPath, record, publisher };
}

export function deriveInstalledCorpus(context: MuxContext, installed: InstalledCorpus, releaseSlot: string, probe?: CorpusLaunchInputs["probeNodeVersion"]): Promise<OwnedCorpusDefinition> {
  const { record } = installed;
  return deriveCorpusLaunch({ installationBase: installed.paths.home, releaseSlot, environment: context.environment, config: installed.config,
    publisher: installed.publisher, uid: process.getuid!(), platform: context.platform, architecture: context.architecture,
    knownNamespaces: [record?.owned, record?.pending?.prior, record?.pending?.proposed].filter(value => value !== undefined), ...(probe === undefined ? {} : { probeNodeVersion: probe }) });
}

export async function installClaudeCorpus(context: McpInstallContext, options: Readonly<{ executable?: string; adopt: boolean }>, heldLock?: RunLock): Promise<void> {
  const lock = await installWait(context, "Acquiring MCP install lock", context.progressClock ?? admissionClock, () => takeMuxInstallLock(context, heldLock));
  try {
    const recordPath = registrationRecordPath(context.environment);
    // An update renews a registration Cairn owns, so an older Claude Code keeps it.
    const write = await installWait(context, "Checking Claude registration command", context.progressClock ?? admissionClock, async () =>
      claudeWriter(context.environment, options.executable, (await readRegistrationRecord(recordPath))?.owned !== undefined));
    const target = claudeTarget(context.environment);
    const installed = await installWait(context, "Reading installed corpus", context.progressClock ?? admissionClock, () => readInstalledCorpus(context, found => assertRegistrationTarget(found, target)));
    await installWait(context, "Preparing MCP mux", context.progressClock ?? admissionClock, () => preparePinnedMux(context));
    const serverPath = installed.config.connector?.corpusMcpHost?.serverPath;
    if (serverPath === undefined) throw new RegistrationError("Corpus server path is missing");
    const definition = await installWait(context, "Checking corpus launch", context.progressClock ?? admissionClock, () => deriveInstalledCorpus(context, installed, dirname(dirname(dirname(dirname(serverPath))))));
    await installWait(context, "Saving Claude registration", context.progressClock ?? admissionClock, async () => {
      await mkdir(dirname(definition.namespace), { mode: 0o700 }).catch(existingDirectory);
      await mkdir(definition.namespace, { mode: 0o700 }).catch(existingDirectory);
      await registerClaudeCorpus(installed.recordPath, installed.record, { ...definition, claudeTarget: target }, options.adopt, write);
    });
  } finally { if (heldLock === undefined) lock.release(); }
}

export async function readClaudeCorpusDefinition(context: MuxContext) {
  const target = claudeTarget(context.environment);
  const installed = await readInstalledCorpus(context, found => assertRegistrationTarget(found, target));
  const serverPath = installed.config.connector?.corpusMcpHost?.serverPath;
  if (serverPath === undefined) throw new RegistrationError("Corpus server path is missing");
  return deriveInstalledCorpus(context, installed, dirname(dirname(dirname(dirname(serverPath)))));
}

function existingDirectory(error: unknown): void {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
}
