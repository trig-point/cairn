import { isUtf8 } from "node:buffer";
import { createHash, timingSafeEqual } from "node:crypto";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  clientMessageSchema, isLoopbackBind, isUsageMessageType, LOCAL_SIGN_IN_UNAVAILABLE, PROFILE_CONTROL_PATH, PROFILE_PAGE_PATH, PROFILE_REVIEW_API_PATH,
  USAGE_REQUEST_DEADLINE_MS, usageRequestId, type ServerMessage,
} from "@cairn/contract";
import { configuredPageOrigin, type CairnConfig } from "@cairn/contract/config";
import { decodeSocketText, MAX_PROFILE_FRAME_BYTES } from "@cairn/contract/fleet";
import type { AgentProfileStore, AgentProfileDraft, AgentProfileHead } from "@cairn/corpus-core/agent-profile";
import { inspectNativeFile, ProfileConfirmations, type NativeFileReading } from "@cairn/host-service";
import type { RawData } from "ws";
import { isLiveOperator, type AccessAssertionVerifier, type VerifiedOperatorAccess } from "./access/index.ts";
import type { UplinkLane } from "./connector-uplink/server.ts";
import { withStallSection } from "./event-loop-watch.ts";

const MAX_DRAFT_BYTES = MAX_PROFILE_FRAME_BYTES;
const MAX_BACKUP_BYTES = 16 * 1024 * 1024;
class LocalProfileAddressError extends Error {}

const MAX_REQUEST_BYTES = 4096;
const MAX_REQUEST_ID_BYTES = 256;
const MAX_PENDING_BYTES = 2 * MAX_BACKUP_BYTES;
const MAX_LANE_SOCKETS = 16;

/** Printed for every publish, rollback and restore that runs under the lane-gap-accepted ruling. */
export const ACCEPTED_GAP_NOTICE = "Lanes on this host can write the profile store (accepted gap)";

type ProfileSeparationCheck = NonNullable<ConstructorParameters<typeof ProfileConfirmations>[0]>;

type ProfileRootOwnerReader = (authoringRoot: string) => Promise<NativeFileReading>;

/**
 * Whether a lane running as `laneUid` is kept out of the profile store. A lane that owns the authoring root can
 * replace the store directory, and the store refuses any directory not owned by the sidecar's user, so the root's
 * owner decides. Throws when no uid exists to compare, which the confirmation flow treats as a refusal.
 * On Windows, host lanes share the sidecar's account, so a readable owner is never isolated and an unreadable one throws.
 */
export async function profileStoreSeparation(authoringRoot: string, laneUid: number | undefined, windows: {
  platform?: NodeJS.Platform; readOwner?: ProfileRootOwnerReader;
} = {}): Promise<"isolated" | "not-isolated"> {
  if ((windows.platform ?? process.platform) === "win32") {
    const reading = await (windows.readOwner ?? ((root: string) => inspectNativeFile(root, "directory")))(authoringRoot);
    if (reading.kind !== "read") throw new Error("Profile storage owner is unreadable.");
    return "not-isolated";
  }
  if (laneUid === undefined) throw new Error("Profile lane user is unknown.");
  return (await stat(authoringRoot)).uid === laneUid ? "not-isolated" : "isolated";
}

type DraftDocument = { base: AgentProfileHead; files: AgentProfileDraft["files"] };

function sameHead(left: AgentProfileHead, right: AgentProfileHead): boolean {
  return left.hostId === right.hostId && left.epoch === right.epoch && left.revision === right.revision;
}

function publicError(error: unknown): string {
  if (error instanceof Error && (error instanceof LocalProfileAddressError || error.name === "AgentProfileError" || error.message.startsWith("Profile ")
    || error.message === "Verified backup changed.")) return error.message;
  return "Invalid profile request.";
}

function json(response: ServerResponse, status: number, content: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(JSON.stringify(content));
}

async function readBytes(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) {
      request.destroy();
      throw new Error("Profile request exceeds the size limit.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function controlTokenVerified(request: IncomingMessage, token: string): boolean {
  const authorization = request.headers.authorization;
  const address = request.socket.remoteAddress?.replace(/^::ffff:/u, "");
  if (token === "" || authorization === undefined || address === undefined || !isLoopbackBind(address)) return false;
  const digest = (value: string): Buffer => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(authorization), digest(`Bearer ${token}`));
}

function frameBytes(data: RawData): number {
  return Array.isArray(data) ? data.reduce((total, part) => total + part.byteLength, 0) : data.byteLength;
}

export class AgentProfileRoutes {
  readonly #store: AgentProfileStore;
  readonly #confirmations: ProfileConfirmations;
  readonly #origin: string | undefined;
  readonly #config: CairnConfig;
  readonly #laneSockets = new Set<string>();
  #reserved = 0;

  constructor(config: CairnConfig, store: AgentProfileStore, separation?: ProfileSeparationCheck) {
    this.#store = store;
    this.#confirmations = new ProfileConfirmations(separation);
    this.#origin = configuredPageOrigin(config.sidecar, config.tunnel.browserHostname);
    this.#config = config;
  }

  #reserve(bytes: number): () => void {
    if (this.#reserved + bytes > MAX_PENDING_BYTES) throw new Error("Profile request capacity reached.");
    this.#reserved += bytes;
    return () => { this.#reserved -= bytes; };
  }

  async #propose(document: string, author: string, origin: "host" | "lane"): Promise<unknown> {
    const input = JSON.parse(document) as DraftDocument | null;
    if (input === null || typeof input !== "object") throw new Error("Invalid profile proposal.");
    const { base, digest } = await this.#store.submitProposal(input.base, { author, files: input.files }, origin);
    return { base, digest };
  }

  async #export(epoch: string | undefined, revision: string): Promise<unknown> {
    const approved = await this.#store.approved(epoch, revision);
    return { base: { ...approved.head, revision }, files: approved.revision?.files };
  }

  async #sendLaneResult(lane: UplinkLane, message: ServerMessage): Promise<void> {
    const payload = JSON.stringify(message);
    const release = message.type === "error" ? undefined : this.#reserve(Buffer.byteLength(payload));
    const deadline = setTimeout(() => lane.socket.terminate(), this.#config.sidecar.helloTimeoutMilliseconds).unref();
    let onClose: () => void = () => undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        onClose = resolve;
        lane.socket.once("close", onClose);
        lane.socket.send(payload, (error) => error === undefined ? resolve() : reject(error));
      });
    } finally {
      clearTimeout(deadline);
      lane.socket.off("close", onClose);
      release?.();
    }
  }

  serveLane(lane: UplinkLane, laneCredentialCurrent: () => boolean): void {
    if (this.#laneSockets.size >= MAX_LANE_SOCKETS || this.#laneSockets.has(lane.nodeId)) {
      lane.socket.terminate();
      return;
    }
    this.#laneSockets.add(lane.nodeId);
    const deadline = setTimeout(() => lane.socket.terminate(), this.#config.sidecar.helloTimeoutMilliseconds).unref();
    let running = false;
    lane.socket.once("close", () => {
      clearTimeout(deadline);
      if (!running) this.#laneSockets.delete(lane.nodeId);
    });
    lane.socket.once("message", (data: RawData, isBinary: boolean) => {
      const receivedAt = performance.now();
      running = true;
      clearTimeout(deadline);
      let requestId = "profile";
      void (async () => {
        const bytes = frameBytes(data);
        if (isBinary || bytes > MAX_DRAFT_BYTES) throw new Error("Profile request exceeds the size limit.");
        const release = this.#reserve(bytes);
        try {
          const value = JSON.parse(decodeSocketText(data)) as Record<string, unknown> | null;
          if (isUsageMessageType(value?.type)) {
            if (!lane.revoked.aborted && laneCredentialCurrent() && lane.socket.readyState === lane.socket.OPEN && lane.socket.bufferedAmount === 0
              && performance.now() < receivedAt + USAGE_REQUEST_DEADLINE_MS) {
              await this.#sendLaneResult(lane, {
                type: "error", requestId: usageRequestId(value?.requestId), code: "unauthorized", message: "Usage access denied",
              }).catch(() => lane.socket.terminate());
            }
            lane.socket.close();
            return;
          }
          const parsed = clientMessageSchema.safeParse(value);
          if (!parsed.success) throw new Error("Profile request is invalid.");
          const request = parsed.data;
          if ("requestId" in request) {
            if (Buffer.byteLength(request.requestId) > MAX_REQUEST_ID_BYTES) throw new Error("Profile request ID exceeds the size limit.");
            requestId = request.requestId;
          }
          if (lane.revoked.aborted) return;
          if (request.type !== "profile.read" && request.type !== "profile.propose") {
            throw new Error("Profile action requires operator confirmation.");
          }
          if (request.type === "profile.read" && (request.epoch === undefined) !== (request.revision === undefined)) {
            throw new Error("Profile export requires an epoch and revision.");
          }
          const result = request.type === "profile.propose"
            ? await this.#propose(request.document, lane.nodeId, "lane")
            : await (request.revision === undefined ? this.#store.history() : this.#approveMemberExport(request.epoch, request.revision));
          if (!lane.revoked.aborted) {
            await this.#sendLaneResult(lane, { type: "profile.result", requestId, data: JSON.stringify(result) });
            lane.socket.close();
          }
        } finally {
          release();
        }
      })().catch(async (error: unknown) => {
        if (lane.revoked.aborted) return;
        try {
          await this.#sendLaneResult(lane, { type: "error", requestId, code: "unauthorized", message: publicError(error).slice(0, 512) });
        } catch {
          lane.socket.terminate();
        }
        lane.socket.close();
      }).finally(() => {
        running = false;
        if (lane.socket.readyState === lane.socket.CLOSED) this.#laneSockets.delete(lane.nodeId);
      });
    });
  }

  async #approveMemberExport(epoch: string | undefined, revision: string): Promise<unknown> {
    return this.#store.withApproved(approved => ({
      base: { ...approved.head, revision },
      files: approved.revision?.files,
    }), epoch, revision);
  }

  handleHttp(request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined): boolean {
    const url = URL.parse(request.url ?? "", "http://127.0.0.1");
    if (url === null || (url.pathname !== PROFILE_CONTROL_PATH && !url.pathname.startsWith(PROFILE_REVIEW_API_PATH + "/"))) return false;
    void this.#handle(request, response, url, verifier).catch((error: unknown) => {
      if (!response.destroyed) json(response, 409, { error: publicError(error) });
    });
    return true;
  }

  async #handle(request: IncomingMessage, response: ServerResponse, url: URL, verifier: AccessAssertionVerifier | undefined): Promise<void> {
    if (url.pathname === PROFILE_CONTROL_PATH) {
      if (request.method !== "POST" || !controlTokenVerified(request, this.#config.sidecar.authToken.reveal())) {
        json(response, 403, { error: "Profile host credential required." });
        return;
      }
      json(response, 200, await this.#control(request, url.searchParams, verifier));
      return;
    }

    const identity = await verifier?.verify(request.headers);
    const operator = identity?.kind === "identity" ? identity.operatorAccess : undefined;
    if (operator === undefined || !isLiveOperator({ operatorAccess: operator }) || request.headers.authorization !== undefined) {
      json(response, 403, { error: "Operator sign-in required." });
      return;
    }
    await this.#handleOperator(request, response, url, url.pathname.slice(PROFILE_REVIEW_API_PATH.length + 1), operator, verifier);
  }

  async #handleOperator(
    request: IncomingMessage, response: ServerResponse, url: URL, slug: string, operatorAccess: VerifiedOperatorAccess, verifier: AccessAssertionVerifier | undefined,
  ): Promise<void> {
    const isLive = () => isLiveOperator({ operatorAccess });
    if (request.method === "GET") {
      const review: { preview: unknown; confirmation?: string } = slug === "proposal"
        ? { preview: await this.#store.readProposal(url.searchParams.get("digest") ?? "") }
        : await this.#confirmations.inspect(slug, operatorAccess);
      if (!isLive()) json(response, 403, { error: "Operator sign-in required." });
      else json(response, 200, review);
    } else if (request.method === "POST" && this.#origin !== undefined && request.headers.origin === this.#origin) {
      if (this.#config.sidecar.access === undefined) this.#operatorOrigin(verifier, "confirmation");
      if (request.headers["content-type"] !== "application/json") throw new Error("Profile confirmation refused.");
      const document = JSON.parse((await readBytes(request, MAX_REQUEST_BYTES)).toString("utf8")) as { confirmation?: unknown } | null;
      if (typeof document?.confirmation !== "string" || Object.keys(document).length !== 1) throw new Error("Profile confirmation refused.");
      const head = await this.#confirmations.confirm(slug, { ...operatorAccess, isLive }, document.confirmation);
      json(response, 200, { head });
    } else {
      json(response, 403, { error: "Profile confirmation refused." });
    }
  }

  async #control(request: IncomingMessage, parameters: URLSearchParams, verifier: AccessAssertionVerifier | undefined): Promise<unknown> {
    const action = parameters.get("action");
    const value = parameters.get("value") ?? "";
    const epoch = parameters.get("epoch") ?? "";
    if (action === "history") return this.#store.history();
    if (action === "export") return this.#export(epoch, value);
    if (action === "propose") {
      const release = this.#reserve(MAX_DRAFT_BYTES);
      try {
        const draft = await readBytes(request, MAX_DRAFT_BYTES);
        if (!isUtf8(draft)) throw new Error("Profile proposal requires UTF-8.");
        return await this.#propose(draft.toString("utf8"), this.#config.daemon.nodeId, "host");
      } finally {
        release();
      }
    }
    if (action === "result") return await this.#confirmations.result(value) ?? { pending: true };
    if (action === "cancel") {
      this.#confirmations.cancel(value);
      return { cancelled: true };
    }
    if (action === "review") {
      const origin = await this.#claimOperatorOrigin(verifier, "review");
      await this.#store.readProposal(value);
      return { url: `${origin}${PROFILE_PAGE_PATH}/proposal?digest=${encodeURIComponent(value)}` };
    }
    if (action === "verify-backup") {
      const release = this.#reserve(MAX_BACKUP_BYTES);
      try {
        const bytes = await readBytes(request, MAX_BACKUP_BYTES);
        return withStallSection("backup", () => this.#store.verifyBackup(bytes));
      } finally {
        release();
      }
    }
    if (action !== "publish" && action !== "rollback" && action !== "restore") throw new Error("Invalid profile action.");
    const origin = await this.#claimOperatorOrigin(verifier, "confirmation");
    const acceptedGap = await this.#confirmations.requireSeparation();
    const id = await this.#stage(request, action, value);
    return { id, url: `${origin}${PROFILE_PAGE_PATH}/${id}`, ...(acceptedGap ? { notice: ACCEPTED_GAP_NOTICE } : {}) };
  }

  async #claimOperatorOrigin(verifier: AccessAssertionVerifier | undefined, action: "review" | "confirmation"): Promise<string> {
    if (this.#config.sidecar.access === undefined) {
      const problem = await verifier?.claimOwnOrigin?.();
      if (problem !== undefined) throw new LocalProfileAddressError(problem);
    }
    return this.#operatorOrigin(verifier, action);
  }

  #operatorOrigin(verifier: AccessAssertionVerifier | undefined, action: "review" | "confirmation"): string {
    if (verifier === undefined) throw new Error(`Profile ${action} requires operator sign-in.`);
    if (this.#origin === undefined) throw new Error("Profile page address is missing or ambiguous.");
    const access = this.#config.sidecar.access;
    if (access === undefined && verifier.ownOrigin?.() !== this.#origin) throw new LocalProfileAddressError(LOCAL_SIGN_IN_UNAVAILABLE);
    if (access !== undefined && access.operatorEmail === undefined) throw new Error("Profile operator email is missing.");
    return this.#origin;
  }

  async #stage(request: IncomingMessage, action: "publish" | "rollback" | "restore", value: string): Promise<string> {
    const { head, revisions } = await this.#store.history();
    const current = { head, revision: revisions.at(-1) ?? null };
    if (action === "publish") {
      const proposal = await this.#store.readProposal(value);
      if (!sameHead(current.head, proposal.base)) throw new Error("Profile head changed.");
      return this.#confirmations.stage({
        inspect: async () => ({ action, current, proposal: await this.#store.readProposal(proposal.digest) }),
        commit: ({ isLive }) => this.#store.publish(proposal.base, proposal.digest, isLive),
        release: () => undefined,
      });
    }
    if (action === "rollback") {
      const initial = await this.#store.previewRollback(value, this.#config.daemon.nodeId);
      if (!sameHead(current.head, initial.head)) throw new Error("Profile head changed.");
      let reviewed: Awaited<ReturnType<AgentProfileStore["previewRollback"]>> | undefined;
      return this.#confirmations.stage({
        inspect: async (operator) => {
          const rollback = await this.#store.previewRollback(value, operator);
          if (!sameHead(current.head, rollback.head)) throw new Error("Profile head changed.");
          reviewed = rollback;
          return { action, current, rollback };
        },
        commit: ({ email, isLive }) => {
          if (reviewed === undefined) throw new Error("Profile review unavailable.");
          return this.#store.rollback(reviewed.head, value, email, reviewed.digest, isLive);
        },
        release: () => undefined,
      });
    }
    const release = this.#reserve(MAX_BACKUP_BYTES);
    try {
      const bytes = await readBytes(request, MAX_BACKUP_BYTES);
      const backup = withStallSection("backup", () => this.#store.verifyBackup(bytes));
      if (backup.digest !== value) throw new Error("Verified backup changed.");
      return this.#confirmations.stage({
        inspect: () => Promise.resolve({ action, current, backup, newEpoch: true }),
        commit: ({ isLive }) => withStallSection("backup", () => this.#store.restore(current.head, backup.digest, bytes, isLive)),
        release,
      });
    } catch (error) {
      release();
      throw error;
    }
  }
}
