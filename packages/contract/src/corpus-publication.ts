/*
 * The shapes of corpus publication evidence (CAI-2069). The browser reply and the connector's
 * heartbeat carry the same sample, so both are validated by the one generated schema.
 */
import type { CorpusPublicationStateMessage } from "./generated/types.ts";
import { corpusPublicationStateSchema } from "./generated/validators.ts";

export type CorpusPublicationEvidence = CorpusPublicationStateMessage["evidence"];
type SampleEvidence = Extract<CorpusPublicationEvidence, { kind: "sample" }>;
export type CorpusPublicationResult = SampleEvidence["result"];
export type CorpusPublicationFailureReason = Extract<CorpusPublicationResult, { kind: "failed" }>["reason"];
export type CorpusCommitCheck = Extract<CorpusPublicationResult, { kind: "lag" }>["commitCheck"];
export type CorpusCommitGraphLabel = Extract<CorpusPublicationResult, { kind: "clean" }>["commitCheck"];

/*
 * The state derived from a sample on the reading machine. No wire message carries it since listings
 * dropped freshness (CAI-3937), so it is written here; every result kind must name the state it
 * derives, which makes a new kind fail to compile until it is given one.
 */
type DerivedPublicationStates<States extends { [Kind in CorpusPublicationResult["kind"]]: { state: string } }> = States;
type PublicationStateByResult = DerivedPublicationStates<{
  "none-yet": { state: "unknown"; reason: string; observedAgeMilliseconds?: number | undefined };
  clean: Omit<Extract<CorpusPublicationResult, { kind: "clean" }>, "kind"> & { state: "current"; observedAgeMilliseconds: number };
  lag: Omit<Extract<CorpusPublicationResult, { kind: "lag" }>, "kind"> & { state: "lag"; observedAgeMilliseconds: number };
  failed: { state: "unknown"; reason: string; observedAgeMilliseconds?: number | undefined };
}>;
export type CorpusPublicationState =
  | PublicationStateByResult[keyof PublicationStateByResult]
  | { state: "paused"; reason: string };

/** What one heartbeat carries: the sample's identity, its age at the send, and the collection. */
export type CorpusPublicationSample = Readonly<Omit<SampleEvidence, "kind">>;

export type CorpusPublicationSampleParse =
  | Readonly<{ ok: true; sample: CorpusPublicationSample }>
  | Readonly<{ ok: false; detail: string }>;

export function parseCorpusPublicationSample(value: unknown): CorpusPublicationSampleParse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, detail: "corpusPublication is not an object" };
  }
  if (Object.hasOwn(value, "kind")) {
    return { ok: false, detail: "corpusPublication carries a kind of its own" };
  }
  const parsed = corpusPublicationStateSchema.safeParse({
    type: "corpus.publication.state",
    requestId: "heartbeat",
    canonicalNodeId: null,
    evidence: { ...value, kind: "sample" },
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      detail: `corpusPublication failed validation at ${issue === undefined ? "?" : issue.path.join(".")}`,
    };
  }
  if (parsed.data.evidence.kind !== "sample") {
    return { ok: false, detail: "corpusPublication did not parse as a sample" };
  }
  const { sampleId, sampleAgeMilliseconds, result } = parsed.data.evidence;
  return { ok: true, sample: { sampleId, sampleAgeMilliseconds, result } };
}
