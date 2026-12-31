import type { CairnConfigInput } from "@cairn/contract/config";
import { readAgentVersion } from "@cairn/connector";
import { MEMBER_INSTALL_SERVICE_PREFIX } from "@cairn/contract/install-config";
import { resolveServiceAgentCli, serviceName, type DarwinConnectorQualification, type ServiceManager } from "@cairn/host-service";
import { memberConnectorService } from "./member-connector-service.ts";
import type { MemberPaths } from "./member-install-materials.ts";
import { socketPath, validMemberMetadata } from "./member-install-record.ts";
import type { InstallRecord } from "./install-shared-types.ts";
import type { MemberInstallMetadata, ResolvedMemberContext } from "./member-install-types.ts";
import { canonicalAgentKinds } from "./installed-agent-commands.ts";
import { requiredAgentKinds } from "./setup-agent-types.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";

type Qualified = Extract<DarwinConnectorQualification, { status: "qualified" }>;
type AdoptedRecordInput = Readonly<{
  paths: MemberPaths;
  context: Pick<ResolvedMemberContext, "repositoryRoot" | "nodeProgram" | "connectorDigest" | "phases">;
  manager: ServiceManager;
  config: CairnConfigInput;
  answers: SetupAnswers;
  evidence: Pick<Qualified, "connector" | "herdr" | "sockets">;
  receiptPath: string;
  sourceCredentialPath: string;
  preservedPaths: readonly string[];
}>;

export async function prepareAdoptedMemberRecord(input: AdoptedRecordInput) {
  const { answers, config, context, manager, paths } = input;
  if (answers.role !== "member" || !answers.agents.includes("claude") || !answers.agents.includes("codex")) {
    throw new Error("Adoption requires both agent CLIs.");
  }

  const metadata = adoptedMetadata(input, answers.destination.uplinkUrl);
  const problems: string[] = [];
  const connector = memberConnectorService(config, paths, { ...context, platform: "darwin", servicePrefix: MEMBER_INSTALL_SERVICE_PREFIX }, requiredAgentKinds(answers.agents), problems);
  if (problems.length !== 0) throw new Error(problems.join("\n"));
  const { spec } = connector;
  const label = serviceName(spec.target);
  if (label === metadata.externalHerdr.label || label === metadata.retainedAdmission.legacyConnector.label
    || metadata.externalHerdr.label === metadata.retainedAdmission.legacyConnector.label) {
    throw new Error("Managed job ownership is ambiguous.");
  }
  const rendered = await manager.render(spec);
  if (rendered.status === "refused") throw new Error(rendered.message);
  const { definitions, environment } = rendered;
  if (definitions.length !== 1 || environment === undefined) {
    throw new Error("Cannot render the managed connector.");
  }
  const versions = await Promise.all(connector.agentKinds.map(async kind => ({
    kind, reading: await readAgentVersion(kind, { env: environment, cwd: spec.workingDirectory,
      resolveCli: command => Promise.resolve(resolveServiceAgentCli(command, environment)) }),
  })));
  for (const { kind, reading } of versions) {
    if (reading.status !== "read") throw new Error(`member-agent-version-unreadable: ${kind} (${reading.reason})`);
  }

  const record: InstallRecord = {
    version: 1,
    releaseRoot: context.repositoryRoot,
    pendingRestarts: [],
    tunnelDigest: null,
    agentKinds: connector.agentKinds,
    services: { [label]: { target: spec.target, recorded: rendered.definitions, pending: null, adopted: false, appliedDigest: connector.digest } },
    memberApplication: { configDigest: connector.configDigest, pending: false, pendingCleanup: [] },
    member: metadata,
    receiptPath: input.receiptPath,
  };
  return { record, spec, definition: rendered.definitions[0]!, answers: { ...answers, agents: canonicalAgentKinds(answers.agents) } };
}

function adoptedMetadata({ answers, config, evidence, paths, sourceCredentialPath, preservedPaths }: AdoptedRecordInput, uplinkUrl: string) {
  const { connector, herdr, sockets } = evidence;
  const urls = [config.daemon.stateFeedUrl, config.connector?.daemon.clientSocketUrl];
  const metadata = {
    nodeId: answers.nodeId,
    uplinkUrl,
    reviewResearchHostNodeId: answers.destination.reviewResearchHost,
    credentialPath: paths.credentialPath,
    adopted: true,
    retainedAdmission: {
      sourceCredentialPath, preservedPaths, legacyConnector: { label: connector.label, plistPath: connector.plistPath },
    },
    externalHerdr: {
      label: herdr.label, plistPath: herdr.plistPath, programPath: herdr.program, definitionDigest: herdr.plistDigest,
      sockets: urls.map((url) => {
        const qualified = url === undefined ? undefined : sockets.find(({ path }) => path === socketPath(url));
        if (url === undefined || qualified === undefined) throw new Error("Herdr socket ownership changed.");
        return { url, device: qualified.device, inode: qualified.inode };
      }),
    },
  } satisfies MemberInstallMetadata;
  if (!validMemberMetadata(metadata)) throw new Error("Invalid retained ownership.");
  return metadata;
}
