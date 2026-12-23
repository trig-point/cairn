export const KNOWLEDGE_DIRECTORY = "_knowledge";

export const KNOWLEDGE_PATH_REFUSAL = `${KNOWLEDGE_DIRECTORY}/ is reserved for the knowledge log`;

export function isKnowledgePath(relativePath: string): boolean {
	return relativePath.split(/[\\/]/u, 1)[0]?.toLowerCase().replace(/[ .]+$/u, "") === KNOWLEDGE_DIRECTORY;
}
