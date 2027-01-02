import { dirname } from "node:path";
import { requireReviewHistoryDatabase, resolveConfigFilePath, type CairnConfig } from "@cairn/contract/config";
import { backfillMode, riskReadInput, roundInput } from "@cairn/contract/review-history-tools";
import { redactSecrets } from "@cairn/corpus-core/redact";
import { reviewBootIdentity } from "@cairn/critic-harness";
import { randomUUID } from "node:crypto";
import {
  CORPUS_RELAY_LOCAL_VERSION, encodeReviewHistoryFrame, requiresJudgeWriter, REVIEW_HISTORY_ATTEMPT_MS, reviewHistoryDeliveryFailure, reviewHistoryOperationId,
  type CorpusReadLocalReply, type CorpusReadLocalRequest, type ReviewHistoryResult, type ReviewHistoryServeOperation,
} from "@cairn/contract/fleet";
import type { AidbReviewPublication, CanonicalDocumentRead, openReviewHistory, ReceiptedReviewResult, ReviewToolStore } from "@cairn/review-store";
import type { CorpusReaderPort } from "./corpus/reader.ts";
import { attachRoundRisks, createReviewRisk, type DecideReviewFn, type ReviewRiskOptions } from "./review-risk.ts";
import type { ReviewHistoryRoute } from "./uplink/review-history.ts";

type ReviewHistoryStore = ReviewToolStore & Pick<ReturnType<typeof openReviewHistory>, "readRound">;
type Store = typeof import("@cairn/review-store");
type ReviewDocument = NonNullable<ReturnType<ReturnType<typeof openReviewHistory>["readAidbReviewDocument"]>>;
type ReviewDocumentPublisher = (document: ReviewDocument) => Promise<string>;
type RiskService = Awaited<ReturnType<typeof createReviewRisk>>;
type StoreRead = <Result>(run: (reader: ReturnType<typeof openReviewHistory>) => Result) => Result;

function mergeReviewReader(read: StoreRead, risk: RiskService | undefined, afterRead: (() => void)[],
  decideReview: DecideReviewFn | undefined): ReviewToolStore["queryMergeReviews"] {
  const attach: Parameters<ReviewToolStore["queryMergeReviews"]>[1] = risk === undefined
    ? undefined : (review, riskRead) => risk.attach(review, riskRead, afterRead);
  return (asked) => read((reader) => {
    const reviews = reader.queryMergeReviews(asked, attach);
    return decideReview === undefined ? reviews : attachRoundRisks(reviews, reader, decideReview);
  });
}

/** A data host reads from the canonical helper on its node or over the plane. */
export function canonicalDocumentReader(
  config: CairnConfig, relayRead: (request: CorpusReadLocalRequest, signal?: AbortSignal) => Promise<CorpusReadLocalReply>,
  localReader?: Pick<CorpusReaderPort, "call">,
): CanonicalDocumentRead {
  return async (relativePath, signal) => {
    const canonicalNodeId = config.corpus.canonicalNodeId;
    if (canonicalNodeId === undefined) {
      return { outcome: "refused", refusal: "not-canonical-host", message: "No canonical corpus host is configured" };
    }
    const arguments_ = { relative_path: relativePath, include_typed: true };
    if (canonicalNodeId === config.daemon.nodeId) {
      return localReader?.call("aidb_get", arguments_, signal) ?? noCanonicalRead(relativePath);
    }
    const request: CorpusReadLocalRequest = {
      relay: CORPUS_RELAY_LOCAL_VERSION,
      type: "connector.corpus.read",
      requestId: randomUUID(), canonicalNodeId, tool: "aidb_get", arguments: arguments_,
    };
    const reply = await relayRead(request, signal);
    return reply.result;
  };
}

const noCanonicalRead: CanonicalDocumentRead = () => Promise.resolve(
  { outcome: "refused", refusal: "not-canonical-host", message: "This data host has no canonical corpus read" });

export async function configureReviewHistoryHost(options: Readonly<{
  config: CairnConfig;
  nodeId: string;
  environment: NodeJS.ProcessEnv;
  relayRead: Parameters<typeof canonicalDocumentReader>[1];
  localReader?: Pick<CorpusReaderPort, "call"> | undefined;
  riskAccess?: Pick<ReviewRiskOptions, "requestToken" | "report"> | undefined;
  corpusPublisherConfigured?: boolean;
}>): Promise<ReviewHistoryRoute | undefined> {
  const { config, nodeId, environment, relayRead, localReader, riskAccess } = options;
  const dataHostNodeId = config.reviewHistory?.dataHostNodeId;
  if (config.reviewHistory?.serveOnDataHost !== true || dataHostNodeId !== nodeId || config.daemon.nodeId !== nodeId) {
    return undefined;
  }
  const corpusRoot = options.corpusPublisherConfigured && config.corpus.canonicalNodeId === nodeId
    ? config.corpus.authoringRoot : undefined;
  const publishReview: ReviewDocumentPublisher | undefined = corpusRoot === undefined ? undefined : async ({ path, markdown }) => {
    const { publishStoredPrReview } = await import("@cairn/corpus-core");
    return (await publishStoredPrReview(corpusRoot, path, markdown)).contentSha256;
  };
  const { resolveReviewStorePath } = await import("@cairn/review-store");
  return createReviewHistoryHost(config, resolveReviewStorePath(environment), resolveConfigFilePath(environment),
    undefined, canonicalDocumentReader(config, relayRead, localReader), riskAccess, publishReview);
}

const canonicalReadBudgetMs = REVIEW_HISTORY_ATTEMPT_MS - 5_000;

function hostToolError(message: string, code = "STORE_ERROR"): ReviewHistoryResult {
  return { outcome: "tool-result", result: {
    isError: true, content: [{ type: "text", text: JSON.stringify({ code, message }, null, 2) }],
  } };
}

async function serveRiskRead(input: unknown, service: Awaited<ReturnType<typeof createReviewRisk>>): Promise<ReviewHistoryResult> {
  const parsed = riskReadInput.safeParse(input);
  if (!parsed.success) return hostToolError("review_risk_read takes repo, commit and optionally pr and base", "BAD_INPUT");
  return { outcome: "tool-result", result: { content: [{ type: "text", text: JSON.stringify(await service.ask(parsed.data), null, 2) }] } };
}

type BuiltRound = Extract<ReceiptedReviewResult, { round: unknown }>["round"];

// The record's reply never waits for this and never fails because of it.
function startRiskAnswer(round: BuiltRound | undefined, result: ReviewHistoryResult, service: () => ReturnType<typeof createReviewRisk>,
  report: ReviewRiskOptions["report"]): void {
  if (round === undefined || result.outcome !== "tool-result" || result.result.isError === true) return;
  void service().then((risk) => risk.recorded(round)).catch((cause: unknown) => report("Risk answer was not started", cause));
}

function checkedPreview(result: ReviewHistoryResult, { requestId, operation, largeReply }:
  Pick<Parameters<NonNullable<ReviewHistoryRoute["serve"]>>[0], "requestId" | "operation" | "largeReply">, deadline: number) {
  if (largeReply !== true && encodeReviewHistoryFrame({ type: "connector.review-history.serve.reply", requestId, name: operation.name,
    operationId: reviewHistoryOperationId(operation), result }) === undefined) {
    return hostToolError("Review backfill preview exceeds the reply limit");
  }
  return performance.now() >= deadline ? hostToolError("Review backfill preview timed out") : result;
}

type MarkdownDispatch = typeof import("@cairn/review-store").dispatchScorecardMarkdown;
type VerifyDispatch = typeof import("@cairn/review-store").dispatchScorecardVerify;

async function serveMarkdownScorecard(input: unknown, dispatch: MarkdownDispatch, readCanonical: CanonicalDocumentRead,
  readScorecard: Parameters<MarkdownDispatch>[2], deadline: number): Promise<ReviewHistoryResult> {
  const message = "Markdown scorecard timed out";
  const signal = AbortSignal.timeout(Math.max(0, Math.ceil(deadline - performance.now())));
  const expired = () => signal.aborted || performance.now() >= deadline;
  if (expired()) return hostToolError(message);
  const result = await dispatch(input, (path) => readCanonical(path, signal), (filters) => {
    if (expired()) throw new Error(message);
    return readScorecard(filters);
  });
  return expired() ? hostToolError(message) : result;
}

async function serveScorecardVerify(input: unknown, dispatch: VerifyDispatch, readCanonical: CanonicalDocumentRead,
  deadline: number): Promise<ReviewHistoryResult> {
  const signal = AbortSignal.timeout(Math.max(0, Math.ceil(deadline - performance.now())));
  const result = await dispatch(input, (path) => readCanonical(path, signal));
  return signal.aborted || performance.now() >= deadline ? hostToolError("Scorecard verification timed out") : result;
}

export function createReviewHistoryHost(
  config: CairnConfig,
  legacyDatabasePath: string,
  configPath: string,
  dispatch?: (operation: ReviewHistoryServeOperation, store: ReviewHistoryStore) => ReviewHistoryResult,
  readCanonical: CanonicalDocumentRead = noCanonicalRead,
  riskAccess?: Omit<ReviewRiskOptions, "read" | "write" | "picksPanel" | "settingsDirectory">,
  publishReview?: ReviewDocumentPublisher,
): ReviewHistoryRoute {
  const dataHostNodeId = config.reviewHistory?.dataHostNodeId;
  if (dataHostNodeId !== config.daemon.nodeId) throw new Error("Review history is assigned to another node");
  const enabled = config.reviewHistory?.serveOnDataHost === true;
  let judgeWrites = enabled && config.reviewHistory?.judgeWrites === true;
  if (enabled && process.platform === "win32") {
    try {
      reviewBootIdentity();
    } catch {
      judgeWrites = false;
      process.emitWarning("Windows review clock unavailable", { code: "CAIRN_REVIEW_BOOT" });
    }
  }
  // Opened for each call, like every other use of the store here. The one place that builds the store's options.
  const databaseOptions = () => ({
    databasePath: requireReviewHistoryDatabase(config, legacyDatabasePath, configPath), environment: {}, judgeWrites,
    requiredCompanies: config.reviewHistory?.requiredCompanies,
  });
  const held = <Result>(store: Store, run: (opened: ReturnType<typeof databaseOptions>) => Result, options = databaseOptions): Result => {
    const opened = options();
    const keeper = store.warmColdReviewHistory(opened);
    try {
      return run(opened);
    } finally {
      keeper?.close();
    }
  };
  const using = <Resource extends { close(): void }, Result>(resource: Resource, run: (resource: Resource) => Result): Result => {
    try {
      return run(resource);
    } finally {
      resource.close();
    }
  };
  const hostRead = <Result>(store: Store, run: (reader: ReturnType<typeof openReviewHistory>) => Result, options = databaseOptions) =>
    held(store, (opened) => using(store.openReviewHistory(opened), run), options);
  const hostWrite = <Result>(store: Store, run: (writer: ReturnType<Store["openReviewRoundWriter"]>) => Result, options = databaseOptions) =>
    held(store, (opened) => using(store.openReviewRoundWriter(opened), run), options);
  const picksPanel = config.reviewHistory?.riskPicksPanel === true;
  let risk: ReturnType<typeof createReviewRisk> | undefined;
  const riskService = (store: typeof import("@cairn/review-store"), access: NonNullable<typeof riskAccess>) => {
    const withHistory = <Result>(run: (opened: ReturnType<typeof databaseOptions>) => Result) => held(store, run);
    return risk ??= createReviewRisk({
      ...access, picksPanel, settingsDirectory: dirname(configPath),
      read: (run) => withHistory((opened) => {
        const reader = store.openReviewHistory(opened);
        try {
          return run(reader);
        } finally {
          reader.close();
        }
      }),
      write: (answer) => withHistory((opened) => {
        const writer = store.openReviewRoundWriter(opened);
        try {
          writer.recordRiskAnswer(answer);
        } finally {
          writer.close();
        }
      }),
    }).catch((cause: unknown) => {
      risk = undefined;
      throw cause;
    });
  };
  const answerRisk = async (store: typeof import("@cairn/review-store"), input: unknown) => {
    if (riskAccess === undefined) return hostToolError("This data host calculates no risk answers");
    try {
      return await serveRiskRead(input, await riskService(store, riskAccess));
    } catch (cause) {
      riskAccess.report("Risk answer was not read", cause);
      return hostToolError("Review history could not be read");
    }
  };
  const loadMergeRisk = (operation: ReviewHistoryServeOperation, store: typeof import("@cairn/review-store")) => {
    if (operation.name !== "host_merge_reviews" || riskAccess === undefined) return undefined;
    return riskService(store, riskAccess).catch((cause: unknown) => {
      riskAccess.report("Merge readiness risk service could not start", cause);
      return undefined;
    });
  };
  let publicationTail = Promise.resolve();
  const reportPublication = (message: string, cause: unknown) => {
    const detail = redactSecrets(cause instanceof Error ? cause.message : String(cause)).text;
    if (riskAccess === undefined || publishReview === undefined) process.emitWarning(`${message}: ${detail}`, { code: "CAIRN_REVIEW_PUBLICATION" });
    else riskAccess.report(message, detail);
  };
  const scheduled = new Set<string>();
  const publishRecorded = (store: Store, roundKey: string) => {
    if (scheduled.has(roundKey)) return;
    scheduled.add(roundKey);
    publicationTail = publicationTail.then(async () => {
      const attemptedAt = new Date().toISOString();
      let receipt: AidbReviewPublication;
      try {
        const document = hostRead(store, (reader) => reader.readAidbReviewDocument(roundKey));
        if (document === undefined) throw new Error("Review was superseded before publication");
        if (publishReview === undefined) throw new Error("Review data host has no local corpus publisher");
        const digest = await publishReview(document);
        if (digest !== document.sha256) throw new Error("Published PR review digest differs from rendered bytes");
        receipt = { status: "published", path: document.path, sha256: document.sha256, publishedAt: new Date().toISOString() };
      } catch (cause) {
        const error = redactSecrets(cause instanceof Error ? cause.message : String(cause)).text;
        reportPublication("PR review publication failed", cause);
        receipt = { status: "failed", error, attemptedAt };
      }
      hostWrite(store, (writer) => writer.recordAidbPublication(roundKey, receipt));
    }).catch((cause: unknown) => reportPublication("PR review publication receipt could not be saved", cause))
      .finally(() => { scheduled.delete(roundKey); });
  };
  if (enabled) {
    void import("@cairn/review-store").then((store) => {
      const pending = hostRead(store, (reader) => reader.pendingAidbPublications());
      for (const key of pending) publishRecorded(store, key);
    }).catch((cause: unknown) => reportPublication("Pending PR reviews could not be read", cause));
  }
  const noteRecorded = (store: typeof import("@cairn/review-store"), operation: ReviewHistoryServeOperation,
    result: ReviewHistoryResult, built: BuiltRound | undefined, publish: () => void) => {
    if (result.outcome === "tool-result" && result.result.isError !== true) publish();
    if (riskAccess === undefined) return;
    if (operation.name === "review_report" && result.outcome === "tool-result" && result.result.isError !== true) {
      void riskService(store, riskAccess).then((risk) => risk.retryUnread()).catch((cause: unknown) => riskAccess.report("Risk answers were not retried", cause));
    }
    startRiskAnswer(operation.name === "review_record" ? roundInput.safeParse(operation.arguments).data : built, result, () => riskService(store, riskAccess), riskAccess.report);
  };
  return {
    dataHostNodeId,
    ...(judgeWrites ? { acceptsJudgeWrites: true as const } : {}),
    close: () => {
      void risk?.then((service) => service.close(), (cause: unknown) => riskAccess?.report("Risk answers did not start", cause));
    },
    async serve({ callerNodeId, operation, requestId, largeReply, judgeWriter }, isCurrent) {
      const deadline = performance.now() + canonicalReadBudgetMs;
      let store: Store;
      try {
        store = await import("@cairn/review-store");
      } catch {
        return reviewHistoryDeliveryFailure(false);
      }
      if (operation.name === "review_scorecard_verify") {
        return serveScorecardVerify(operation.arguments, store.dispatchScorecardVerify, readCanonical, deadline);
      }
      // The database check waits for the first read or write; input errors and named refusals respond without one.
      let preflightFailed = false;
      const options = () => {
        try {
          return databaseOptions();
        } catch (cause) {
          preflightFailed = true;
          throw cause;
        }
      };
      // Held for one call only: a lasting handle would block replacing or uninstalling the file.
      const withStore = <Result>(run: (opened: ReturnType<typeof options>) => Result) => held(store, run, options);
      const read: StoreRead = (run) => hostRead(store, run, options);
      const write = <Result>(run: (writer: ReturnType<Store["openReviewRoundWriter"]>) => Result) => hostWrite(store, run, options);
      const serveJudge = (): ReviewHistoryResult => {
        // The lazy store import can finish after the authenticated leg has been replaced.
        if (!judgeWrites || judgeWriter !== true || isCurrent?.() !== true || callerNodeId === dataHostNodeId) {
          return { outcome: "denied", reason: "operation-denied" };
        }
        const result = operation.name === "judge.preflight"
          ? store.readJudgePreflight(options(), callerNodeId, operation.arguments, () => store.warmColdReviewHistory(options()))
          : write(writer => writer.writeJudge(callerNodeId, operation));
        return { outcome: "judge-result", result };
      };
      let built: BuiltRound | undefined;
      let recordedRoundKey: string | undefined;
      const afterRead: (() => void)[] = [];
      const run = (mergeRisk: RiskService | undefined, decideReview: DecideReviewFn | undefined) => (dispatch ?? store.dispatchReviewHistoryTool)(operation, {
        readRound: (roundKey) => read((reader) => reader.readRound(roundKey)),
        queryRounds: (filters, now, onCutOff) => read((reader) => reader.queryRounds(filters, now, onCutOff)),
        queryDispositions: (filters, now) => read((reader) => reader.queryDispositions(filters, now)),
        queryDispositionFamilyLabels: () => read((reader) => reader.queryDispositionFamilyLabels()),
        queryRecurrence: (filters, now) => read((reader) => reader.queryRecurrence(filters, now)),
        listLegacyBatches: (filters) => read((reader) => reader.listLegacyBatches(filters)),
        queryJudgeRuns: (roundKey, now) => read((reader) => reader.queryJudgeRuns(roundKey, now)),
        queryJudgeRoutingCounts: (roundKey) => read((reader) => reader.queryJudgeRoutingCounts(roundKey)),
        queryScorecard: (filters) => read((reader) => reader.queryScorecard(filters)),
        queryReport: (date, now) => read((reader) => reader.queryReport(date, now)),
        queryPanelRuns: (asked) => read((reader) => reader.queryPanelRuns(asked)),
        startRepair: (asked) => read((reader) => reader.startRepair(asked)),
        queryMergeReviews: mergeReviewReader(read, mergeRisk, afterRead, decideReview),
        reviewedRepositories: () => read((reader) => reader.reviewedRepositories()),
        queryLastReviews: (input) => read((reader) => reader.queryLastReviews(picksPanel ? input : {
          ...input, pullRequests: input.pullRequests.map((pull) => {
            const withoutDecision = { ...pull };
            delete withoutDecision.noPanel;
            return withoutDecision;
          }),
        })),
        changeRepositoryLink: (change) => write(writer => writer.changeRepositoryLink(change)),
        write(request) {
          const operationId = reviewHistoryOperationId(operation);
          if (operationId === undefined) throw new Error("Review history write requires an operation ID");
          const answer = write(writer => writer.writeWithReceipt({ callerNodeId, operationId }, request));
          if ("round" in answer) built = answer.round;
          if (answer.ok && "roundKey" in answer && (request.operation === "round" || request.operation === "run-findings")) {
            recordedRoundKey = answer.roundKey;
          }
          return answer;
        },
      });
      try {
        if (operation.name === "review_risk_read") return await answerRisk(store, operation.arguments);
        if (operation.name === "review_no_panel_record" && !picksPanel) return hostToolError("The risk level picks no panel on this host", "PANEL_NEEDED");
        if (requiresJudgeWriter(operation)) return serveJudge();
        if (operation.name === "review_scorecard_markdown") {
          const result = await serveMarkdownScorecard(operation.arguments, store.dispatchScorecardMarkdown, readCanonical,
            (filters) => withStore((opened) => store.readScorecardSnapshot(opened, filters)), deadline);
          return preflightFailed ? reviewHistoryDeliveryFailure(false) : result;
        }
        const preview = operation.name === "review_backfill" && backfillMode(operation.arguments) === "preview";
        if (preview && readCanonical !== noCanonicalRead) {
          const signal = AbortSignal.timeout(Math.max(0, Math.ceil(deadline - performance.now())));
          const result = await store.dispatchBackfillPreview(operation.arguments, readCanonical,
            () => read((reader) => reader.readLegacyPreviewBaseline()), signal, deadline);
          if (preflightFailed) return reviewHistoryDeliveryFailure(false);
          return checkedPreview(result, { requestId, operation, largeReply }, deadline);
        }
        const decideReview = operation.name === "host_merge_reviews" ? (await import("@cairn/review-store/risk")).decideReview : undefined;
        const result = run(await loadMergeRisk(operation, store), decideReview);
        afterRead.forEach((enqueue) => enqueue());
        noteRecorded(store, operation, result, built, () => {
          const key = recordedRoundKey;
          if (key === undefined || scheduled.has(key)) return;
          try {
            if (hostWrite(store, (writer) => writer.queueAidbPublication(key))) publishRecorded(store, key);
          } catch (cause) {
            reportPublication("PR review publication could not be queued", cause);
            publishRecorded(store, key);
          }
        });
        return preflightFailed ? reviewHistoryDeliveryFailure(false) : result;
      } catch (cause) {
        if (preflightFailed) return reviewHistoryDeliveryFailure(false);
        throw cause;
      }
    },
  };
}
