import { AgentProfileStore, type ProfileStoragePrivacy } from "@cairn/corpus-core/agent-profile";
import { createProfileStoragePrivacy } from "@cairn/host-service";
import { once } from "node:events";
import {
  CLAUDE_PROFILE_BLOCKING_HANDLER, sameAgentProfileIdentity, type AgentProfileHarness, type AgentProfileIdentity, type AgentProfileReceipt,
  type AgentProfileRequest, type AgentProfileResult, type ProfileSpawnRefusal,
} from "@cairn/contract/fleet";

type ProfileSelection = Awaited<ReturnType<AgentProfileStore["approved"]>>;
export type ApprovedAgentProfileReader = Pick<AgentProfileStore, "approved">;
export type AgentProfileAuthorizationStore = Pick<AgentProfileStore, "withApproved">;

type SpawnProfileHead = AgentProfileIdentity | null | "unavailable" | "busy";
export type ReadSpawnProfile = (signal?: AbortSignal) => Promise<SpawnProfileHead>;
const timeoutDiagnostics = new WeakMap<AbortSignal, () => void>();

export function reportSpawnProfileTimeout(signal: AbortSignal): void {
  const report = timeoutDiagnostics.get(signal);
  timeoutDiagnostics.delete(signal);
  report?.();
}

export function createSpawnProfileReader(
  reader: ApprovedAgentProfileReader | null | undefined, diagnose: (error: unknown) => void,
): ReadSpawnProfile {
  let pending = 0;
  return async (sourceSignal) => {
    if (sourceSignal !== undefined) timeoutDiagnostics.delete(sourceSignal);
    const aborted = (): SpawnProfileHead => {
      const reason: unknown = sourceSignal?.reason;
      if (sourceSignal !== undefined && reason instanceof DOMException && reason.name === "TimeoutError") {
        reportSpawnProfileTimeout(sourceSignal);
      }
      return "busy";
    };
    if (sourceSignal?.aborted === true) return aborted();
    if (reader === null) return null;
    if (reader === undefined) return "unavailable";
    if (pending >= MAX_ACTIVE_READS) {
      await Promise.resolve();
      if (sourceSignal?.aborted) return aborted();
      diagnose(new Error("Spawn profile reader is full."));
      return "busy";
    }
    if (sourceSignal !== undefined) timeoutDiagnostics.set(sourceSignal, () => diagnose(new Error("Spawn profile read timed out.")));
    const done = new AbortController();
    pending++;
    const reading = reader.approved().then(({ head, revision }): SpawnProfileHead => {
      if (head.revision === null && revision === null) return null;
      const identity = selectedIdentity({ head, revision });
      return identity !== undefined && revision?.id === identity.revision ? identity : "unavailable";
    }).catch((error: unknown): SpawnProfileHead => {
      diagnose(error);
      return "unavailable";
    }).finally(() => { pending--; });
    try {
      if (sourceSignal === undefined) return await reading;
      const result = await Promise.race([
        reading,
        once(sourceSignal, "abort", { signal: done.signal }).then(aborted),
      ]);
      return sourceSignal.aborted ? "busy" : result;
    } finally { done.abort(); }
  };
}

export function checkSpawnProfile(
  expected: AgentProfileIdentity | null, head: SpawnProfileHead,
): ProfileSpawnRefusal | "profile-busy" | undefined {
  if (head === "busy") return "profile-busy";
  if (head === "unavailable") return "profile-unverified";
  if (expected === null) return head === null ? undefined : "profile-missing";
  return head !== null && sameAgentProfileIdentity(expected, head) ? undefined : "profile-unverified";
}

export function createAgentProfileStore(
  authoringRoot: string, hostId: string, diagnose: (error: unknown) => void, env?: NodeJS.ProcessEnv,
  privacy: ProfileStoragePrivacy | undefined = process.platform === "win32" ? createProfileStoragePrivacy() : undefined,
): AgentProfileStore | undefined {
  try {
    return new AgentProfileStore({
      authoringRoot, hostId, hookHandlers: [CLAUDE_PROFILE_BLOCKING_HANDLER], ...(env === undefined ? {} : { env }),
      ...(privacy === undefined ? {} : { privacy }),
    });
  } catch (error) {
    diagnose(error);
    return undefined;
  }
}

const MAX_ACTIVE_READS = 4;
const unavailable = { outcome: "refused", reason: "unavailable" } as const;
const stale = { outcome: "refused", reason: "stale" } as const;

export class FleetAgentProfiles {
  readonly #pending = new Set<object>();
  readonly #receipts = new WeakMap<object, Map<AgentProfileHarness, AgentProfileReceipt>>();

  readonly #reader: ApprovedAgentProfileReader;

  constructor(reader: ApprovedAgentProfileReader) {
    this.#reader = reader;
  }

  async receive(
    leg: object, owns: () => boolean, request: AgentProfileRequest, send: (result: AgentProfileResult) => void,
    authorizeWorkspace?: () => Promise<boolean>,
  ): Promise<void> {
    if (!owns()) return;
    if (!this.#take(leg)) {
      send({ outcome: "refused", reason: "busy" });
      return;
    }
    try {
      if (request.operation === "authorize-workspace") {
        try {
          const granted = await authorizeWorkspace?.();
          const result: AgentProfileResult = granted === true
            ? { outcome: "authorize-workspace", identity: request.identity }
            : granted === false ? stale : unavailable;
          if (owns()) send(result);
        } catch {
          if (owns()) send(unavailable);
        }
        return;
      }
      const selection = await this.#read();
      if (owns()) send(selection === undefined ? unavailable : this.#result(leg, request, selection));
    } finally {
      this.#pending.delete(leg);
    }
  }

  async receiptFor(leg: object, owns: () => boolean, harness: AgentProfileHarness): Promise<AgentProfileReceipt | undefined> {
    const receipt = this.#receipts.get(leg)?.get(harness);
    if (receipt === undefined || !owns() || !this.#take(leg)) return undefined;
    try {
      const selected = await this.#read();
      const head = selected === undefined ? undefined : selectedIdentity(selected);
      if (head !== undefined && owns() && sameAgentProfileIdentity(head, receipt.desired)) return receipt;
      return undefined;
    } finally {
      this.#pending.delete(leg);
    }
  }

  retire(leg: object): void {
    this.#receipts.delete(leg);
  }

  #take(leg: object): boolean {
    if (this.#pending.has(leg) || this.#pending.size >= MAX_ACTIVE_READS) return false;
    this.#pending.add(leg);
    return true;
  }

  async #read(): Promise<ProfileSelection | undefined> {
    try {
      return await this.#reader.approved();
    } catch {
      return undefined;
    }
  }

  #result(
    leg: object, request: Exclude<AgentProfileRequest, { operation: "authorize-workspace" }>, selected: ProfileSelection,
  ): AgentProfileResult {
    const identity = selectedIdentity(selected);
    if (identity === undefined || selected.revision === null) {
      return request.operation === "desired"
        ? { outcome: "no-profile", hostId: selected.head.hostId, epoch: selected.head.epoch }
        : stale;
    }
    if (request.operation === "desired") {
      return { outcome: "desired", identity, manifest: { version: 1, entries: selected.revision.manifest } };
    }
    if (request.operation === "receipt") {
      if (!sameAgentProfileIdentity(identity, request.receipt.desired)) return stale;
      let reports = this.#receipts.get(leg);
      if (reports === undefined) {
        reports = new Map();
        this.#receipts.set(leg, reports);
      }
      reports.set(request.receipt.harness, request.receipt);
      return { outcome: "receipt", identity, harness: request.receipt.harness };
    }
    if (!sameAgentProfileIdentity(identity, request.identity)) return stale;
    const entry = selected.revision.manifest.find((item) => item.path === request.entry.path && item.sha256 === request.entry.sha256);
    const file = selected.revision.files.find((item) => item.path === entry?.path);
    if (entry === undefined || file === undefined) return { outcome: "refused", reason: "not-found" };
    const content = file.kind === "hook" ? JSON.stringify({ handler: file.handler }) + "\n" : file.content;
    return { outcome: "file", identity, entry, content };
  }
}

function selectedIdentity({ head }: ProfileSelection): AgentProfileIdentity | undefined {
  if (head.epoch === null || head.revision === null) return undefined;
  return { hostId: head.hostId, epoch: head.epoch, revision: head.revision };
}
