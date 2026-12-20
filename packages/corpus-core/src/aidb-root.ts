import {type CairnConfig, loadCorpusDataPath, requireCorpusDataPath, resolveConfigFilePath} from "@cairn/contract/config";
import {resolve} from "node:path";
export {AGENT_PROFILE_DIRECTORY, isAgentProfilePath} from "./inbox/agent-profile-path.ts";

/** Staged entries live in `<AIDB root>/_inbox`; the publisher, the stager and the backup job share the name. */
export const INBOX_DIRECTORY_NAME = "_inbox";

export function resolveAidbRoot(env: NodeJS.ProcessEnv = process.env, config?: CairnConfig): string {
	const override = env.AIDB_ROOT?.trim();
	if (override) return resolve(override);
	// A caller's validated config must not be replaced by a second read from another location.
	if (config !== undefined) return requireCorpusDataPath(config, "authoringRoot", resolveConfigFilePath(env));
	return loadCorpusDataPath("authoringRoot", env);
}
