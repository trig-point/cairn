/*
 * The shapes every evaluation engine shares. They live apart from `engines.ts`, which registers the
 * engines, so an engine module can use them without importing the registry that imports it.
 */
export const RETRIEVERS = ["keyword", "semantic", "fused"] as const;
export type RetrieverName = (typeof RETRIEVERS)[number];
export type Rankings = Partial<Record<RetrieverName, readonly string[]>>;

export interface EmbeddingIdentity {
	readonly model: string;
	readonly dimension: number;
}

/** Cached documents re-embedded with the live embedder; the minimum cosine against their cached vectors. */
export interface EmbeddingProbe {
	readonly documents: number;
	readonly minCosine: number;
	readonly worstDocument: string;
}

export interface SessionEmbedding {
	readonly vectorCount: number;
	/** Every distinct vector length found in the loaded index. */
	readonly storedDimensions: readonly number[];
	readonly probe: EmbeddingProbe;
}

export interface EngineSession {
	readonly documentCount: number;
	readonly embedding: SessionEmbedding | null;
	/** Time spent building the engine's index when the session opened, for an engine that builds one in process. */
	readonly indexBuildMs?: number;
	rank(query: string): Promise<Rankings>;
	close?(): Promise<void>;
}

export interface McpServing {
	/** The `search mode:` line every `aidb_search` answer must carry. */
	readonly searchMode: "hybrid" | "keyword-only";
	/** The in-process ranking the tool's returned order must equal. */
	readonly matches: RetrieverName;
	/** Extra environment for the spawned host. */
	readonly environment: Readonly<Record<string, string>>;
}

export interface EngineConfig {
	readonly name: string;
	readonly description: string;
	readonly retrievers: readonly RetrieverName[];
	readonly embedding: EmbeddingIdentity | null;
	/** Null for an engine the MCP does not serve: the run then has no MCP leg. */
	readonly mcp: McpServing | null;
	open(corpusRoot: string): Promise<EngineSession>;
}
