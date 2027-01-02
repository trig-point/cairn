import { homedir } from "node:os";
import { Worker } from "node:worker_threads";
import { REVIEW_ACTIVITY_FRESHNESS_MS, REVIEW_CREDENTIAL_TTL_MS, type ReviewCredentials, type ReviewCapacitySample } from "@cairn/contract/fleet";
import type { ReviewAdmissionService, ReviewCapacitySnapshot } from "@cairn/critic-harness";
import type { ReviewCredentialSnapshot } from "./review-capacity-worker.ts";
import type { ReviewCapacityPublisher } from "./review-capacity.ts";

const transitMarginMs = 1_000;
const maximumSnapshotAgeMs = 4_000;
const minimumSnapshotAgeMs = 100;

type SnapshotWorker = Pick<Worker, "postMessage" | "terminate" | "unref"> & {
  on(event: "message", listener: (snapshot: ReviewCapacitySnapshot) => void): unknown;
  on(event: "error" | "exit", listener: () => void): unknown;
};
type OpenWorker = (service: ReviewAdmissionService) => SnapshotWorker;

function reviewWorkerFile(): URL {
  return import.meta.url.endsWith(".ts") ? new URL("./review-capacity-worker.ts", import.meta.url)
    : new URL("./review-capacity-worker.js", import.meta.url);
}

function openWorker(service: ReviewAdmissionService): SnapshotWorker {
  const { HOME, XDG_CONFIG_HOME, XDG_STATE_HOME } = process.env;
  return new Worker(reviewWorkerFile(), { workerData: { service }, env: {
    ...(HOME === undefined ? {} : { HOME }), ...(XDG_CONFIG_HOME === undefined ? {} : { XDG_CONFIG_HOME }),
    ...(XDG_STATE_HOME === undefined ? {} : { XDG_STATE_HOME }),
  } });
}

export function installedReviewCapacityPublisher(service: ReviewAdmissionService, keepaliveIntervalMs: number,
  diagnostic: (message: string) => void): ReviewCapacityPublisher | undefined {
  return process.platform === "darwin" || process.platform === "linux"
    ? new AdmissionReviewCapacityPublisher(service, keepaliveIntervalMs, diagnostic) : undefined;
}

export class AdmissionReviewCapacityPublisher implements ReviewCapacityPublisher {
  private readonly service: ReviewAdmissionService;
  private readonly diagnostic: (message: string) => void;
  private readonly createWorker: OpenWorker;
  private readonly now: () => number;
  private readonly maxAge: number;
  private readonly activityFits: boolean;
  private readonly refreshInterval: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private worker: SnapshotWorker | undefined;
  private began: number | undefined;
  private current: { began: number; snapshot: ReviewCapacitySnapshot } | undefined;
  private revision = 0;
  private admitted = false;
  private notBefore = 0;
  private credentialWorker: Worker | undefined;
  private credentialSnapshot: ReviewCredentialSnapshot | undefined;
  private credentialReadAt = Number.NEGATIVE_INFINITY;
  private credentialPending = false;
  private refreshUnavailable = false;

  constructor(service: ReviewAdmissionService, keepaliveIntervalMs: number,
    diagnostic: (message: string) => void, createWorker = openWorker, now = () => performance.now()) {
    this.service = service;
    this.diagnostic = diagnostic;
    this.createWorker = createWorker;
    this.now = now;
    const activityBudget = REVIEW_ACTIVITY_FRESHNESS_MS - keepaliveIntervalMs - transitMarginMs;
    this.activityFits = activityBudget >= minimumSnapshotAgeMs;
    this.maxAge = this.activityFits ? Math.min(maximumSnapshotAgeMs, activityBudget) : maximumSnapshotAgeMs;
    this.refreshInterval = Math.floor(this.maxAge / 2);
  }

  admit(nodeId: string): void {
    this.close();
    if (this.service.nodeId !== nodeId) {
      this.diagnostic("Review capacity authority node mismatch");
      return;
    }
    if (!this.activityFits) {
      this.diagnostic("Review capacity heartbeat exceeds the freshness budget");
    }
    this.admitted = true;
    this.notBefore = Date.now();
    this.refresh();
  }

  close(): void {
    this.admitted = false;
    this.refreshUnavailable = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.discardWorker();
    const worker = this.credentialWorker;
    this.credentialWorker = undefined;
    this.credentialSnapshot = undefined;
    this.credentialPending = false;
    this.credentialReadAt = Number.NEGATIVE_INFINITY;
    if (worker !== undefined) void worker.terminate().catch(() => undefined);
  }

  credentials(): ReviewCredentials | undefined {
    this.refreshCredentials();
    const observation = this.credentialSnapshot;
    if (observation === undefined) return undefined;
    const elapsed = Math.max(0, Date.now() - observation.sampledAt);
    return observation.readings.map(reading => ({
      ...reading, ageMs: Math.min(REVIEW_CREDENTIAL_TTL_MS, reading.ageMs + elapsed),
    }));
  }

  private refreshCredentials(): void {
    const now = this.now();
    if (!this.admitted || this.credentialPending || now - this.credentialReadAt < 15_000) return;
    this.credentialReadAt = now;
    try {
      const worker = this.credentialWorker ?? this.openCredentialWorker();
      this.credentialPending = true;
      worker.postMessage(null);
    } catch { this.credentialPending = false; }
  }

  private openCredentialWorker(): Worker {
    const worker = new Worker(reviewWorkerFile(), { workerData: { service: this.service, reviewContext: {
      notBefore: this.notBefore, home: homedir(), path: process.env.PATH, codexHome: process.env.CODEX_HOME,
    } }, env: {} });
    this.credentialWorker = worker;
    worker.on("message", (snapshot: ReviewCredentialSnapshot) => {
      if (this.credentialWorker !== worker) return;
      this.credentialPending = false;
      this.credentialSnapshot = snapshot;
    });
    const failed = () => {
      if (this.credentialWorker !== worker) return;
      this.credentialWorker = undefined;
      this.credentialSnapshot = undefined;
      this.credentialPending = false;
    };
    worker.on("exit", failed);
    worker.on("error", failed);
    worker.unref();
    return worker;
  }

  sample(): ReviewCapacitySample {
    const current = this.current;
    const snapshot = current !== undefined && this.now() - current.began < this.maxAge ? current.snapshot : undefined;
    const measurement = snapshot?.calibration ?? null;
    const profile = measurement === null ? null : { workloadVersion: measurement.workloadVersion, rosterVersion: measurement.rosterVersion };
    const revision = this.revision++;
    return {
      ...(snapshot === undefined ? {} : { calibration: { revision, profile, measurement } }),
      activity: { revision, observation: this.activityFits ? snapshot?.activity ?? null : null },
    };
  }

  private refresh(): void {
    if (!this.admitted) return;
    const began = this.now();
    try {
      const worker = this.worker ?? this.open();
      this.began = began;
      worker.postMessage(null);
      this.deadline = setTimeout(() => this.workerFailed(worker), this.refreshInterval).unref();
    } catch {
      this.workerFailed(this.worker);
    }
  }

  private open(): SnapshotWorker {
    const worker = this.createWorker(this.service);
    this.worker = worker;
    worker.on("message", (snapshot: ReviewCapacitySnapshot) => {
      const began = this.began;
      if (this.worker !== worker || began === undefined) return;
      clearTimeout(this.deadline);
      this.began = undefined;
      const elapsed = this.now() - began;
      this.current = elapsed >= this.refreshInterval ? undefined : { began, snapshot };
      this.refreshUnavailable = false;
      this.scheduleRefresh(Math.max(0, this.refreshInterval - elapsed));
    });
    worker.on("error", () => this.workerFailed(worker));
    worker.on("exit", () => this.workerFailed(worker));
    worker.unref();
    return worker;
  }

  private workerFailed(worker: SnapshotWorker | undefined): void {
    if (this.worker !== worker) return;
    if (!this.refreshUnavailable) this.diagnostic("Review capacity refresh unavailable");
    this.refreshUnavailable = true;
    this.discardWorker();
    this.scheduleRefresh(this.refreshInterval);
  }

  private discardWorker(): void {
    clearTimeout(this.deadline);
    this.began = undefined;
    this.current = undefined;
    const worker = this.worker;
    this.worker = undefined;
    if (worker !== undefined) void worker.terminate().catch(() => undefined);
  }

  private scheduleRefresh(delay: number): void {
    clearTimeout(this.timer);
    if (this.admitted) this.timer = setTimeout(() => this.refresh(), delay).unref();
  }
}
