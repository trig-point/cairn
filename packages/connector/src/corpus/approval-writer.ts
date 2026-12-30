import { loadConfig, resolveConfigFilePath, type CairnConfig } from "@cairn/contract/config";
import { resolveAidbRoot } from "@cairn/corpus-core/aidb-root";
import { CanonicalCorpusApproval, type CorpusApprovalPort } from "./publish-approval.ts";
import { windowsPublishPrivacy } from "./windows-publish-privacy.ts";

export type { CorpusApprovalPort } from "./publish-approval.ts";

export function createCorpusApprovalWriter(options: Readonly<{
  environment: NodeJS.ProcessEnv;
  stillAllowed: (config: CairnConfig) => void;
  logPrefix: string;
  windowsRightsSignal?: () => AbortSignal;
}>): CorpusApprovalPort {
  const { environment, stillAllowed, logPrefix } = options;
  const managedConfigPath = resolveConfigFilePath(environment);
  return new CanonicalCorpusApproval({
    environment,
    managedConfigPath,
    logPrefix,
    ...(process.platform === "win32" ? { privacy: windowsPublishPrivacy(options.windowsRightsSignal) } : {}),
    async root() {
      const config = await loadConfig({ environment, configPath: managedConfigPath });
      stillAllowed(config);
      return resolveAidbRoot(environment, config);
    },
  });
}
