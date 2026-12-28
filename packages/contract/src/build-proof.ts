// What a build's proof file says. No imports, so release scripts load it from a checkout with no node_modules.
export const BUILD_PROOF_VERSION = 1;

type ProofRun = Readonly<{ id: number; attempt: number }>;
/** What a machine must have, or accept, to run the build. */
export type BuildNeeds = Readonly<{ node: string; herdr: string; connectorProtocolMin: number; reviewHistorySchema: number }>;
/** The build the update started from, and whether that build had passed or failed itself. */
export type UpdatedFrom = Readonly<{ updatedFrom?: string; updatedFromOutcome?: "passed" | "failed" }>;
export type BuildProof = UpdatedFrom & Readonly<{
  schemaVersion: typeof BUILD_PROOF_VERSION;
  commit: string;
  /** How many commits main has up to this build: the higher number is the newer build. */
  commitCount: number;
  archiveSha256: string;
  bootstrapSha256: string;
  runs: Readonly<{ ci: ProofRun; install: ProofRun; startAndUpdate: ProofRun }>;
  provenAt: string;
  needs: BuildNeeds;
}>;

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const COMMIT = /^[0-9a-f]{40}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const VERSION = /^\d+\.\d+\.\d+$/u;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

export function buildProofName(commit: string): string {
  if (!COMMIT.test(commit)) throw new Error(`Not a full commit SHA: ${commit}`);
  return `cairn-${commit}.proof.json`;
}

/** The commit a proof file is named after, or undefined for any other file. */
export function buildProofCommit(name: string): string | undefined {
  return /^cairn-([0-9a-f]{40})\.proof\.json$/u.exec(name)?.[1];
}

export function parseBuildNeeds(value: unknown): BuildNeeds | undefined {
  if (!record(value)) return undefined;
  const { node, herdr, connectorProtocolMin, reviewHistorySchema } = value;
  return matches(node, VERSION) && matches(herdr, VERSION) && positive(connectorProtocolMin) && positive(reviewHistorySchema)
    ? { node, herdr, connectorProtocolMin, reviewHistorySchema } : undefined;
}

/** Only what the value states: these fields inform a reader and never decide whether a proof counts. */
export function parseUpdatedFrom({ updatedFrom, updatedFromOutcome: outcome }: Record<string, unknown>): UpdatedFrom {
  if (!matches(updatedFrom, COMMIT)) return {};
  return outcome === "passed" || outcome === "failed" ? { updatedFrom, updatedFromOutcome: outcome } : { updatedFrom };
}

function parseRun(value: unknown): ProofRun | undefined {
  return record(value) && positive(value.id) && positive(value.attempt) ? { id: value.id, attempt: value.attempt } : undefined;
}

/** The proof, or undefined when a field is missing or malformed. Fields this version does not know are dropped. */
export function parseBuildProof(value: unknown): BuildProof | undefined {
  if (!record(value) || value.schemaVersion !== BUILD_PROOF_VERSION || !record(value.runs)) return undefined;
  const { commit, commitCount, archiveSha256, bootstrapSha256, provenAt } = value;
  const [ci, install, startAndUpdate] = [parseRun(value.runs.ci), parseRun(value.runs.install), parseRun(value.runs.startAndUpdate)];
  const needs = parseBuildNeeds(value.needs);
  if (!matches(commit, COMMIT) || !positive(commitCount) || !matches(archiveSha256, DIGEST) || !matches(bootstrapSha256, DIGEST) || !ci || !install || !startAndUpdate
    || !matches(provenAt, TIME) || Number.isNaN(Date.parse(provenAt)) || !needs) return undefined;
  return { schemaVersion: BUILD_PROOF_VERSION, commit, commitCount, archiveSha256, bootstrapSha256, runs: { ci, install, startAndUpdate }, ...parseUpdatedFrom(value), provenAt, needs };
}
