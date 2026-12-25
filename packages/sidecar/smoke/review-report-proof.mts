/**
 * Asks for one day's review report, and for the last rounds of 1,000 pull requests with the last approach checks of 1,000 tickets, the way the host's sidecar does, over a throwaway uplink and a copy of a review store.
 * From the checkout root, after `pnpm install` and `pnpm build`:
 *   node packages/sidecar/smoke/review-report-proof.mts <path to reviews.db>
 * It also stores one approach check in the copy. The store itself is only read. The output holds counts and outcomes, never review text. The temp folder is removed at the end;
 * if the process is killed, delete the folder it printed first, which holds a copy of the store.
 */
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createReviewHistoryHost, FleetConnector } from "@cairn/connector";
import type { CairnConfig } from "@cairn/contract/config";
import type { HostReviewOperation } from "@cairn/contract/fleet";
import { MAX_REVIEWS_PULL_REQUESTS, MAX_REVIEWS_TICKETS } from "@cairn/contract/review-history-tools";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { scriptedFeedSource, uplinkUrlFor } from "../test/connector-uplink-harness.mts";

const DATE = "2026-12-23";
const WAIT_MS = 30_000;
const member = { nodeId: "proof-host", secret: "proof-only-host-secret-value" };
const dataHost = { nodeId: "proof-store", secret: "proof-only-store-secret-value" };

async function until(condition: () => boolean, what: string): Promise<void> {
  const end = performance.now() + WAIT_MS;
  while (!condition()) {
    if (performance.now() > end) throw new Error(`gave up waiting for ${what}`);
    await delay(50);
  }
}

/** The pull requests of the store's newest panel rounds, by recorded number or else by the label's, filled up with numbers that have no round. */
function pullRequestsOf(databasePath: string): { repository: string; number: number }[] {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const rows = database.prepare(`SELECT repo, correlation_id AS label, json_extract(payload_json, '$.pr') AS pr FROM review_round
      WHERE correlation_id NOT LIKE 'backfill:%' AND repo LIKE '%/%' ORDER BY recorded_at DESC`).all() as { repo: string; label: string; pr: number | null }[];
    const known = new Map(rows.map(({ repo, label, pr }) => ({ repository: repo, number: pr ?? Number(/#([1-9][0-9]*)/u.exec(label)?.[1]) }))
      .filter(({ number }) => Number.isSafeInteger(number)).map((entry) => [JSON.stringify(entry), entry]));
    const filler = Array.from({ length: MAX_REVIEWS_PULL_REQUESTS }, (_, index) => ({ repository: rows[0]?.repo ?? "proof/none", number: 1_000_000 + index }));
    return [...known.values(), ...filler].slice(0, MAX_REVIEWS_PULL_REQUESTS);
  } finally {
    database.close();
  }
}

async function ask(server: ConnectorUplinkServer, label: string, operation: HostReviewOperation): Promise<void> {
  const started = performance.now();
  const reply = await server.readReviewHistory(member.nodeId, operation);
  const elapsed = Math.round(performance.now() - started);
  let outcome: string = "reason" in reply ? `${reply.outcome} ${reply.reason}` : reply.outcome;
  let rounds = "-";
  if (reply.outcome === "tool-result") {
    const text = reply.result.content[0]?.text;
    const body = JSON.parse(typeof text === "string" ? text : "{}") as { code?: unknown; day?: { rounds?: unknown }; pullRequests?: { round: unknown }[]; tickets?: { check: unknown }[] };
    // Only the error code and the round count leave the reply.
    if (reply.result.isError === true) outcome = `tool-result isError ${String(body.code)}`;
    if (typeof body.day?.rounds === "number") rounds = String(body.day.rounds);
    if (body.pullRequests !== undefined) rounds = `${body.pullRequests.filter(({ round }) => round !== null).length} of ${body.pullRequests.length} pull requests, checks=${body.tickets?.filter(({ check }) => check !== null).length} of ${body.tickets?.length} tickets`;
  }
  console.log(`${label}: outcome=${outcome} rounds=${rounds} replyBytes=${Buffer.byteLength(JSON.stringify(reply))} elapsedMs=${elapsed}`);
}

async function main(source: string): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "review-report-proof-"));
  console.log(`temp folder: ${directory}`);
  const stops: Array<() => unknown> = [];
  try {
    const databasePath = join(directory, "reviews.db");
    const live = new DatabaseSync(source, { readOnly: true });
    try { await backup(live, databasePath); }
    finally { live.close(); }
    chmodSync(databasePath, 0o600);
    const config = { daemon: { nodeId: dataHost.nodeId }, reviewHistory: { dataHostNodeId: dataHost.nodeId, databasePath },
      corpus: { canonicalNodeId: dataHost.nodeId } } as CairnConfig;
    const server = await ConnectorUplinkServer.start({ bindHost: "127.0.0.1", port: 0, reviewDataHostNodeId: dataHost.nodeId,
      verifier: new StaticMachineRegistry([member, dataHost]), helloTimeoutMs: 5_000, canonicalCorpusNodeId: dataHost.nodeId });
    stops.push(() => server.close());
    const connector = new FleetConnector({
      uplinkUrl: uplinkUrlFor(server.address().port), credential: dataHost,
      reviewHistory: createReviewHistoryHost(config, databasePath, join(directory, "config.json")),
      daemon: { clientSocketPath: join(directory, "unused"), protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
      session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 1_024,
        reobserveBudget: 2, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
      reconnectInitialDelayMs: 60_000, reconnectMaxDelayMs: 60_000,
      corpusRelay: { replyTimeoutMs: 600_000, readinessWaitMs: 30_000 },
      feedSource: scriptedFeedSource(dataHost.nodeId).source,
      onDiagnostic: () => undefined,
    });
    stops.push(() => connector.stop());
    connector.start();
    await until(() => server.hasControlLeg(dataHost.nodeId), "the data host connection");
    const report: HostReviewOperation = { name: "review_report", arguments: { date: DATE } };
    await ask(server, "connected", report);
    const started = performance.now();
    const stored = await connector.callReviewHistory({ name: "approach_record", operationId: "proof-approach", arguments: { tickets: ["PROOF-1", "PROOF-2"],
      runId: "proof-approach", round: "R2", complete: true, endedAt: `${DATE}T12:00:00.000Z`, seats: [{ seatId: "codex", word: "APPROVE" }] } });
    const written = stored.outcome === "tool-result" ? stored.result.isError === true ? "refused" : "stored" : stored.outcome;
    console.log(`approach check: outcome=${written} elapsedMs=${Math.round(performance.now() - started)}`);
    const tickets = Array.from({ length: MAX_REVIEWS_TICKETS }, (_, index) => `PROOF-${index + 1}`);
    const reviews: HostReviewOperation = { name: "host_reviews", arguments: { pullRequests: pullRequestsOf(databasePath), tickets } };
    for (const label of ["last rounds, first read", "last rounds, second read"]) await ask(server, label, reviews);
    await connector.stop();
    await until(() => !server.hasControlLeg(dataHost.nodeId), "the data host to leave");
    await ask(server, "connector stopped", report);
  } finally {
    // The copy goes even when a stop fails.
    try {
      for (const stop of stops.reverse()) await stop();
    } finally {
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      console.log("temp folder removed");
    }
  }
}

const [source, ...extra] = process.argv.slice(2);
if (source === undefined || extra.length > 0) {
  console.error("Usage: node packages/sidecar/smoke/review-report-proof.mts <path to reviews.db>");
  process.exitCode = 2;
} else {
  main(resolve(source)).catch((error: unknown) => {
    // A message can quote a record, so only the kind of failure is printed.
    const known = error instanceof Error && error.message.startsWith("gave up waiting") ? error.message : "";
    console.error(`failed: ${error instanceof Error ? `${error.name} ${(error as NodeJS.ErrnoException).code ?? known}` : "unknown"}`);
    process.exitCode = 1;
  });
}
