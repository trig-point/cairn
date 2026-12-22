import { GITHUB_API_ORIGIN, type CairnConfig } from "@cairn/contract/config";

type ActionsConfig = NonNullable<CairnConfig["sidecar"]["githubActions"]>;
type RunnerCounts = { registered: number; online: number; busy: number };
type JobCounts = { queued: number; running: number };
type FleetJobCounts = JobCounts & { unassignedQueued: number };
type CountsByNode<Counts> = ReadonlyMap<string, Counts>;
type UnknownReason = "not-configured" | "pending" | "expired" | "api-unavailable"
  | "rate-limited" | "incomplete-inventory" | "unmapped-runner";
type Reading<Value> = { value: Value; reason: null } | { value: null; reason: UnknownReason };
type JobActivity = { nodes: Reading<CountsByNode<JobCounts>>; fleet: Reading<FleetJobCounts> };

const PAGE_SIZE = 100;
const RUNNER_REQUEST_LIMIT = 8;
const JOB_REQUEST_LIMIT = 32;
const POLL_MS = 60_000;
const SIGHTING_INTERVAL_MS = 60 * POLL_MS;
const POLL_TIMEOUT_MS = 10_000;
const FRESHNESS_MS = 2 * POLL_MS;
const RATE_LIMIT_FALLBACK_MS = 5 * POLL_MS;
const CLOUD_LABEL_PATTERN = /^(?:ubuntu|windows|macos|ubicloud|blacksmith)-/u;
const ACTIVE_RUN_STATUSES = ["requested", "pending", "waiting", "queued", "in_progress"];
const NON_RUNNING_JOB_STATUSES = new Set(["completed", "waiting", "pending", "requested"]);

const noRunners = (): RunnerCounts => ({ registered: 0, online: 0, busy: 0 });
const noJobs = (): JobCounts => ({ queued: 0, running: 0 });
const known = <Value>(value: Value): Reading<Value> => ({ value, reason: null });
const unknown = (reason: UnknownReason): Reading<never> => ({ value: null, reason });

class InventoryFailure extends Error {
  readonly reason: UnknownReason;

  constructor(reason: UnknownReason) {
    super(reason);
    this.reason = reason;
  }
}

function incomplete(): never {
  throw new InventoryFailure("incomplete-inventory");
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return incomplete();
  return value as Record<string, unknown>;
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

type PageReader = (path: string) => Promise<Response>;
type FetchPage = (url: string, options: RequestInit) => Promise<Response>;

async function listAll(readPage: PageReader, path: string, key: string) {
  const items = new Map<number, Record<string, unknown>>();
  const separator = path.includes("?") ? "&" : "?";
  let expected: number | undefined;
  for (let page = 1; ; page += 1) {
    const response = await readPage(`${path}${separator}per_page=${PAGE_SIZE}&page=${page}`);
    const { total_count: total, [key]: rows } = record(await response.json());
    if ((total !== 0 && !positiveId(total)) || !Array.isArray(rows)
      || (expected !== undefined && total !== expected)) return incomplete();
    expected = total;
    for (const row of rows as unknown[]) {
      const item = record(row);
      if (!positiveId(item.id) || items.has(item.id)) return incomplete();
      items.set(item.id, item);
    }
    const hasNext = /;\s*rel="next"/u.test(response.headers.get("link") ?? "");
    if (items.size === expected && !hasNext) return items;
    if (items.size >= expected || rows.length === 0) return incomplete();
  }
}

function isCloud(labels: unknown, runnerLabels = false): boolean {
  if (!Array.isArray(labels)) return incomplete();
  const names = (labels as unknown[]).map((label) => runnerLabels ? record(label).name : label);
  return names.map((name) => {
    if (typeof name !== "string") return incomplete();
    return name.toLowerCase();
  }).some((name) => CLOUD_LABEL_PATTERN.test(name));
}

function mappedNode(map: ActionsConfig["runnerToNode"], runnerId: unknown): string | null | undefined {
  if (!positiveId(runnerId) || !Object.hasOwn(map, runnerId)) return undefined;
  return map[runnerId];
}

async function readRunners(readPage: PageReader, map: ActionsConfig["runnerToNode"]): Promise<Reading<CountsByNode<RunnerCounts>>> {
  const runners = await listAll(readPage, "actions/runners", "runners");
  const nodes = new Map<string, RunnerCounts>();
  for (const runner of runners.values()) {
    if (isCloud(runner.labels, true)) continue;
    const node = mappedNode(map, runner.id);
    if (node === undefined) return unknown("unmapped-runner");
    if (node === null) continue;
    if ((runner.status !== "online" && runner.status !== "offline") || typeof runner.busy !== "boolean") return incomplete();
    const counts = nodes.get(node) ?? noRunners();
    counts.registered += 1;
    if (runner.status === "online") counts.online += 1;
    if (runner.busy) counts.busy += 1;
    nodes.set(node, counts);
  }
  return known(nodes);
}

async function listJobInventory(readPage: PageReader) {
  const runs = new Set<number>();
  for (const status of ACTIVE_RUN_STATUSES) {
    const inventory = await listAll(readPage, `actions/runs?status=${status}`, "workflow_runs");
    for (const runId of inventory.keys()) runs.add(runId);
  }
  const inventory = new Map<number, Record<string, unknown>>();
  for (const run of runs) {
    const jobs = await listAll(readPage, `actions/runs/${run}/jobs?filter=latest`, "jobs");
    for (const [jobId, job] of jobs) {
      if (inventory.has(jobId)) return incomplete();
      inventory.set(jobId, job);
    }
  }
  return inventory.values();
}

async function readJobs(readPage: PageReader, map: ActionsConfig["runnerToNode"]): Promise<JobActivity> {
  const nodes = new Map<string, JobCounts>();
  const fleet: FleetJobCounts = { ...noJobs(), unassignedQueued: 0 };
  let unmapped = false;
  for (const job of await listJobInventory(readPage)) {
    if (typeof job.status !== "string") return incomplete();
    if (job.status !== "in_progress" && job.status !== "queued") {
      if (!NON_RUNNING_JOB_STATUSES.has(job.status)) return incomplete();
      continue;
    }
    const kind = job.status === "queued" ? "queued" : "running";
    const node = mappedNode(map, job.runner_id);
    if (isCloud(job.labels) || node === null) {
      fleet[kind] += 1;
    } else if (node !== undefined) {
      const counts = nodes.get(node) ?? noJobs();
      counts[kind] += 1;
      nodes.set(node, counts);
    } else if (kind === "queued" && (job.runner_id == null || job.runner_id === 0)) {
      fleet.unassignedQueued += 1;
    } else {
      unmapped = true;
    }
  }
  return {
    nodes: unmapped ? unknown("unmapped-runner") : known(nodes),
    fleet: unmapped ? unknown("unmapped-runner") : known(fleet),
  };
}

function failureReason(error: unknown): UnknownReason {
  if (error instanceof InventoryFailure) return error.reason;
  return error instanceof SyntaxError ? "incomplete-inventory" : "api-unavailable";
}

async function rateLimitWait(response: Response): Promise<number | undefined> {
  const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
  const retryAfter = response.headers.get("retry-after");
  if (!exhausted && response.status !== 429 && !(response.status === 403 && retryAfter !== null)) {
    if (response.status !== 403) return undefined;
    const body: unknown = await response.json().catch(() => undefined);
    if (typeof body !== "object" || body === null || !("message" in body)
      || typeof body.message !== "string" || !body.message.toLowerCase().includes("rate limit")) return undefined;
  }
  const serverTime = Date.parse(response.headers.get("date") ?? "");
  const wallTime = Number.isFinite(serverTime) ? serverTime : Date.now();
  const reset = exhausted ? Number(response.headers.get("x-ratelimit-reset")) * 1000 - wallTime : 0;
  const seconds = Number(retryAfter);
  const retry = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter ?? "") - wallTime;
  const delay = Math.max(0, Number.isFinite(reset) ? reset : 0, Number.isFinite(retry) ? retry : 0);
  return delay > 0 ? Math.max(POLL_MS, delay) : RATE_LIMIT_FALLBACK_MS;
}

type Sample = {
  at: number;
  observedAt: string;
  runners: Reading<CountsByNode<RunnerCounts>>;
  jobs: JobActivity;
};

function forNode<Counts>(
  reading: Reading<CountsByNode<Counts>>,
  nodeId: string,
  empty: () => Counts,
): Reading<Counts> {
  return reading.value === null ? reading : known(reading.value.get(nodeId) ?? empty());
}

export class GitHubActionsActivity {
  private readonly config: ActionsConfig | undefined;
  private readonly fetchPage: FetchPage;
  private readonly now: () => number;
  private readonly onRead: (repository: string, at: string) => void;
  private readonly shutdown = new AbortController();
  private sample: Sample | undefined;
  private pending: Promise<void> | undefined;
  private retryAt = 0;
  private sightingAt = 0;

  constructor(
    config: ActionsConfig | undefined,
    fetchPage: FetchPage = fetch,
    now = () => performance.now(),
    onRead: (repository: string, at: string) => void = () => {},
  ) {
    this.config = config;
    this.fetchPage = fetchPage;
    this.now = now;
    this.onRead = onRead;
  }

  start(): () => void {
    if (this.config === undefined) return () => {};
    void this.refresh();
    const timer = setInterval(() => { void this.refresh(); }, POLL_MS).unref();
    return () => {
      clearInterval(timer);
      this.shutdown.abort();
    };
  }

  refresh(): Promise<void> {
    if (this.config === undefined || this.shutdown.signal.aborted || this.now() < this.retryAt) return Promise.resolve();
    this.pending ??= this.poll(this.config).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private pageReader(config: ActionsConfig, requestLimit: number): PageReader {
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]);
    let requests = 0;
    return async (path) => {
      if (this.now() < this.retryAt) throw new InventoryFailure("rate-limited");
      signal.throwIfAborted();
      if (++requests > requestLimit) return incomplete();
      const response = await this.fetchPage(`${GITHUB_API_ORIGIN}/repos/${config.repository}/${path}`, {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${config.token.reveal()}`,
          "x-github-api-version": "2022-11-28",
        },
        redirect: "error",
        signal,
      });
      const wait = await rateLimitWait(response);
      if (wait !== undefined) this.retryAt = this.now() + wait;
      if (!response.ok) {
        if (!response.bodyUsed) await response.body?.cancel();
        throw new InventoryFailure(wait === undefined ? "api-unavailable" : "rate-limited");
      }
      return response;
    };
  }

  private async poll(config: ActionsConfig): Promise<void> {
    const at = this.now();
    const observedAt = new Date().toISOString();
    let answered = false;
    const runners = await readRunners(this.pageReader(config, RUNNER_REQUEST_LIMIT), config.runnerToNode)
      .then((reading) => { answered = true; return reading; })
      .catch((error: unknown) => unknown(failureReason(error)));
    const jobs = await readJobs(this.pageReader(config, JOB_REQUEST_LIMIT), config.runnerToNode).then((reading) => {
      answered = true;
      return reading;
    }).catch((error: unknown) => {
      const unavailable = unknown(failureReason(error));
      return { nodes: unavailable, fleet: unavailable };
    });
    if (this.shutdown.signal.aborted) return;
    this.sample = { at, observedAt, runners, jobs };
    if (!answered || at < this.sightingAt) return;
    this.sightingAt = at + SIGHTING_INTERVAL_MS;
    this.onRead(config.repository, observedAt);
  }

  read(nodeIds: readonly string[]) {
    const sample = this.sample;
    const fresh = sample !== undefined && this.now() - sample.at < FRESHNESS_MS;
    const unavailable = unknown(this.config === undefined ? "not-configured" : "pending");
    const read = <Value>(reading: Reading<Value> | undefined): Reading<Value> =>
      reading === undefined ? unavailable : fresh || reading.value === null ? reading : unknown("expired");
    const observedAt = (reading: Reading<unknown> | undefined) =>
      reading?.value == null ? null : sample?.observedAt ?? null;
    const meta = { source: "github-actions", freshnessMs: FRESHNESS_MS };
    const runners = read(sample?.runners);
    const jobs = read(sample?.jobs.nodes);
    return {
      fleet: { ...meta, observedAt: observedAt(sample?.jobs.fleet), jobs: read(sample?.jobs.fleet) },
      nodes: Object.fromEntries(nodeIds.map((nodeId) => [nodeId, {
        ...meta,
        runnersObservedAt: observedAt(sample?.runners),
        jobsObservedAt: observedAt(sample?.jobs.nodes),
        runners: forNode(runners, nodeId, noRunners),
        jobs: forNode(jobs, nodeId, noJobs),
      }])),
    };
  }
}
