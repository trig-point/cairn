/* The corpus tool registration and the shared pieces the host and the other two MCP packages need. */
export {registerCorpusTools, searchHealthcheck} from "./register-tools.ts";
export type {CorpusReadForwardOptions, CorpusToolDeps, PublicationReader, ReadRootResolver, ReadRootSelection} from "./register-tools.ts";
export {resolveCurrent} from "./snapshot/current-pointer.mts";
export {aidbWrite, publishStoredPrReview, SERVER_VERSION} from "./write.ts";
export {aidbUpdate} from "./update.ts";
export {PENDING_TOPIC_SUGGESTIONS_LINE} from "./topic-warning.ts";
export {isKnowledgePath} from "./inbox/knowledge-path.ts";
export type {CorpusWriteToolName, ForwardOutcome, ForwardWrite, ForwardedWrite} from "./write-forwarding.ts";
export { createBootstrapTemplate, assertBootstrapFiles, type BootstrapFile, type BootstrapTemplate } from "./bootstrap-template.ts";
export { SNAPSHOT_MARKER_FILENAME } from "./corpus-freshness.ts";
export { assertCorpusHost, assertCorpusRootIdentity } from "./corpus-write-guard.ts";
export { chunkForSearch, renderChunkHeader, SEARCH_CHUNKER_VERSION, type CharRange, type SearchChunk, type SearchChunkInput, type SearchChunkResult, type TokenCounter } from "./search-chunks.ts";
export { hashRenderedChunk, openSearchStoreReader, openSearchStoreWriter, searchIndexIdentityDigest, GenerationBuild, SEARCH_STORE_SCHEMA_VERSION, SearchStoreError, SearchStoreReader, SearchStoreWriter, type CleanupResult, type GenerationInfo, type KeywordRow, type PublishedState, type PublishResult, type PutVectorsResult, type SearchDocumentFields, type SearchDocumentInput, type SearchIndexIdentity, type SearchStoreErrorCode, type SearchVectorAdapter, type VectorCoverage, type VectorEntry } from "./search-store.ts";
export { DEFAULT_KEYWORD_SETTINGS, KEYWORD_INDEX_VERSION, buildMatchExpressions, isIdentifierShaped, type KeywordColumnWeights, type KeywordHit, type KeywordSearchSettings, type MatchExpressions } from "./search-keyword.ts";
export { KEYWORD_FRONTMATTER_POLICY_VERSION, keywordDocumentFields, type FrontmatterFieldsResult } from "./search-keyword-fields.ts";

export {bindPublishPolicy, PUBLISH_FILE_BYTE_LIMIT, PUBLISH_POLICY_FILENAME, RIGHTS_CHECK_MILLISECONDS, readBoundPublishPolicy, readDirectPublishAdmission, publishFileIdentity, readPrivatePublishFile, type PublishPolicyBinding, type PublishPrivacy, type StoredPublishPolicy} from "./publish-policy.ts";
export {redactSecrets} from "./redact.ts";
export {corpusBodyIdentity, createKeptSearchStore, keptSearchKey, KEPT_SEARCH_MAX_WAITING, KEPT_SEARCH_RETENTION_MS, KEPT_SEARCH_WAIT_MS, searchQueueFullText, STILL_SEARCHING_TEXT, type KeptSearchBackgroundErrorSource, type KeptSearchCall, type KeptSearchOptions, type KeptSearchOutcome, type KeptSearchRunResult, type KeptSearchStore, type KeptSearchTimer} from "./kept-bridge-search.ts";
export type {SuggestBridgesResult} from "./read.ts";
export {computeScopeFingerprint, CorpusSectionValidationError, createFileCorpusSectionPort, isPathInSectionScope,
	normalizeSectionScope, type CorpusSectionDefinition, type CorpusSectionDocument, type CorpusSectionListEntry,
	type CorpusSectionPort, type CorpusSectionScope, type CorpusSectionSearchHit, type CorpusSectionSearchRequest,
	type CorpusSectionSearchResult, type FileCorpusSectionOptions} from "./section-port.ts";
