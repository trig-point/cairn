export const AGENT_PROFILE_DIRECTORY = ".cairn-agent-profile";

export function isAgentProfilePath(relativePath: string): boolean {
	return relativePath.split(/[\\/]/u, 1)[0]?.toLowerCase().replace(/[ .]+$/u, "") === AGENT_PROFILE_DIRECTORY;
}
