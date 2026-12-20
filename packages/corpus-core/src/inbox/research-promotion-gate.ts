export type ResearchClusterState =
	| "never-checked"
	| "failed"
	| "needs-human-open"
	| "single-origin"
	| "judge-not-run"
	| "judge-rejected"
	| "judge-ambiguous"
	| "judge-declined"
	| "judge-failed";

export type ResearchJudgeVerdict =
	| {kind: "ruled"; verdict: "supported" | "unsupported" | "ambiguous"; rationale: string}
	| {kind: "declined"; reason: "low_confidence" | "unratable_claim"; rationale: string}
	| {kind: "failed"; reason: "transport" | "unparseable" | "refusal"; detail: string};

type GatedClusterImportance = "vital" | "okay" | "unlabelled" | "untupled";

type ResearchUnavailableReason =
	| "store-read-failure"
	| "missing-importance"
	| "unrecognized-kind"
	| "attachment-missing"
	| "lineage-mismatch";

interface RunReference {
	sessionId: string;
	runId: string;
}

export interface ResearchAttachmentFingerprint {
	documentId: string;
	fanout: RunReference | null;
	verification: RunReference | null;
	ledger: RunReference | null;
}

export interface ResearchAttachmentEvidence {
	documentId: string;
	fanoutSessionId: string;
	fanoutRunId: string;
	verificationSessionId: string | null;
	verificationRunId: string | null;
	ledgerSessionId: string | null;
	ledgerRunId: string | null;
	/** Null for an attachment recorded before content hashes were stored. */
	contentSha256: string | null;
}

export interface ResearchClaimEvidence {
	ordinal: number;
	identityKey: string;
	provider: string;
}

export interface ResearchRunEvidence {
	sessionId: string;
	runId: string;
	kind: string;
	status: string;
	fanoutSessionId: string | null;
	fanoutRunId: string | null;
}

export interface ResearchClusterEvidence {
	clusterId: string;
	claimIds: string[];
	origins: string[];
	importance: string | null;
}

export interface UntupledClaimEvidence {
	claimId: string;
	reason: string;
}

export interface ResearchVerificationEvidence {
	ordinal: number;
	identityKey: string;
	provider: string;
	outcome: string;
	/** Optional keeps older in-memory readers source-compatible; the real reader supplies null explicitly. */
	judgeVerdict?: ResearchJudgeVerdict | null;
	fanoutSessionId: string | null;
	fanoutRunId: string | null;
	resolution: string | null;
}

export interface ResearchEvidenceBundle {
	documentId: string;
	attachment: ResearchAttachmentEvidence | null;
	fanoutRun: ResearchRunEvidence | null;
	fanoutClaims: ResearchClaimEvidence[];
	ledgerRun: ResearchRunEvidence | null;
	ledgerResultPresent: boolean;
	clusters: ResearchClusterEvidence[];
	untupled: UntupledClaimEvidence[];
	verificationRun: ResearchRunEvidence | null;
	verificationOutcomes: ResearchVerificationEvidence[];
}

export interface ResearchEvidenceReader {
	read(documentId: string): Promise<ResearchEvidenceBundle>;
}

export interface ResearchClusterReport {
	clusterId: string;
	claimIds: string[];
	origins: string[];
	importance: GatedClusterImportance;
	states: ResearchClusterState[];
}

interface ResearchEvaluationRecord {
	fingerprint: ResearchAttachmentFingerprint;
	clusters: ResearchClusterReport[];
	contentBound: boolean;
}

export type ResearchPromotionVerdict =
	| {kind: "not-research"}
	| {kind: "allow"; evaluation: ResearchEvaluationRecord}
	| {kind: "block"; fingerprint: ResearchAttachmentFingerprint; clusters: ResearchClusterReport[]}
	| {
			kind: "unavailable";
			reason: ResearchUnavailableReason;
			waivable: boolean;
			detail: string;
			fingerprint: ResearchAttachmentFingerprint;
			clusters: ResearchClusterReport[];
	  };

/** Thrown when a reader confirms that the research store does not exist. */
export class ResearchStoreAbsentError extends Error {
	constructor(storePath: string) {
		super(`no research run store at ${storePath}`);
		this.name = "ResearchStoreAbsentError";
	}
}
