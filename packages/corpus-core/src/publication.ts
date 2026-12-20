/** The corpus publication axis (CAI-2069): the one derive rule and the canonical report file. */
export {
	derivePublication,
	PUBLICATION_SAMPLE_LIMIT_MILLISECONDS,
	type PublicationNoSampleReason,
} from "./corpus-freshness.ts";
export {
	parsePublicationReport,
	PUBLICATION_REPORT_FILENAME,
	PUBLICATION_REPORT_FUTURE_TOLERANCE_MILLISECONDS,
	PUBLICATION_REPORT_SCHEMA_VERSION,
	readCanonicalPublication,
	serializePublicationReport,
	type PublicationReport,
} from "./publication-report.ts";
export { validateCorpusAuthFile, CorpusAuthFileFailure } from "./corpus-auth-file.ts";
export { corpusSshCommand, type CorpusSshIdentity } from "./corpus-ssh.ts";
