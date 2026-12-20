import {
  definitionHasAntigravity, resolveAgentCliInLoginShell, serviceName, validAntigravityPaths,
  type AgentCliResolver, type ServiceApplyOptions, type ServiceDefinition, type ServiceInspectionOptions,
  type ServiceRendering, type ServiceSpec, type VerifiedAntigravityPaths,
} from "@cairn/host-service";
import type { InstallRecord } from "./install-shared-types.ts";
import { redactCommandText } from "./command-redaction.ts";

export async function discoverAntigravity(platform: NodeJS.Platform, problems: string[],
  resolveCli: AgentCliResolver = resolveAgentCliInLoginShell): Promise<InstallRecord["antigravityPaths"]> {
  if (platform !== "darwin" && platform !== "linux") return undefined;
  const lookup = async (command: string): Promise<string | null> => {
    const result = await resolveCli(command);
    if (result.found && result.executable !== undefined) return result.executable;
    if (!result.found && result.absent === true) return null;
    throw new Error(result.found ? `${command} lookup did not return an executable` : `${command} lookup failed: ${result.detail}`);
  };
  try {
    const binary = await lookup("agy");
    if (binary === null) return null;
    const launcher = await lookup("agy-launcher");
    const paths: VerifiedAntigravityPaths = launcher === null ? { binary } : { binary, launcher };
    if (!validAntigravityPaths(paths)) throw new Error("agy requires a valid absolute path");
    return paths;
  } catch (error) {
    problems.push(`Antigravity: ${redactCommandText(error instanceof Error ? error.message : String(error))}`);
    return undefined;
  }
}

export function antigravitySetupProblem(spec: ServiceSpec): string | undefined {
  if (spec.target.kind === "windows-task" && spec.antigravityPaths !== undefined) return "Antigravity pairing requires POSIX setup";
  return undefined;
}

export function plannedAntigravity(services: readonly Readonly<{ spec: ServiceSpec }>[]): VerifiedAntigravityPaths | null | undefined {
  const connector = services.find(({ spec }) => spec.target.kind !== "windows-task" && serviceName(spec.target).endsWith(".connector"));
  return connector === undefined ? undefined : connector.spec.antigravityPaths ?? null;
}

export function antigravityRecordMatches(record: InstallRecord, services: readonly Readonly<{ spec: ServiceSpec }>[]): boolean {
  const chosen = plannedAntigravity(services);
  return chosen === undefined || (chosen === null ? record.antigravityPaths === null
    : chosen.binary === record.antigravityPaths?.binary && chosen.launcher === record.antigravityPaths.launcher);
}

export function recordAntigravityRegistration(record: InstallRecord, services: readonly Readonly<{ spec: ServiceSpec }>[]): void {
  const paths = plannedAntigravity(services);
  if (paths !== undefined) record.antigravityPaths = paths;
}

type ServicePairing = Readonly<{
  apply?: ServiceApplyOptions;
  antigravity?: NonNullable<ServiceInspectionOptions["antigravity"]>;
}>;

export function prepareServicePairing(spec: ServiceSpec, rendered: Extract<ServiceRendering, { status: "rendered" }>,
  prior: readonly ServiceDefinition[], problems: string[]): ServicePairing | undefined {
  const paths = spec.antigravityPaths;
  if (paths === undefined) {
    const clearing = spec.target.kind !== "windows-task" && prior.some(definition => definitionHasAntigravity(definition.text));
    return clearing ? { apply: { expectedDefinitions: prior } } : {};
  }
  const path = rendered.environment?.PATH;
  if (path === undefined || rendered.revalidate === undefined) {
    problems.push(`Antigravity: ${serviceName(spec.target)} could not verify the rendered PATH`);
    return undefined;
  }
  return { antigravity: { paths, path }, apply: { expectedDefinitions: prior, revalidate: rendered.revalidate } };
}
