import {
  sameAgentProfileIdentity, type AgentProfileIdentity, type AgentProfileRequest,
} from "@cairn/contract/fleet";
import type { AgentProfileExchange } from "./agent-profile.ts";
import { AgentProfileStore, verifiedProfileFile, type DesiredAgentProfile } from "./agent-profile-store.ts";
import { errorText } from "./durable-write.ts";

type ProfileLink = Readonly<{
  owns(): boolean;
  request(request: AgentProfileRequest): Promise<AgentProfileExchange>;
  signal?: AbortSignal;
}>;
type Report = (message: string, error?: unknown) => void;
export type ReconcileCodexHook = (
  desired: DesiredAgentProfile, owns: () => boolean, confirm: () => Promise<boolean>, signal?: AbortSignal,
) => Promise<void>;
type Retry = "busy" | "stale";

function sameDesired(left: DesiredAgentProfile, right: DesiredAgentProfile): boolean {
  return sameAgentProfileIdentity(left.identity, right.identity)
    && left.manifest.version === right.manifest.version
    && left.manifest.entries.length === right.manifest.entries.length
    && left.manifest.entries.every((entry, index) => {
      const other = right.manifest.entries[index];
      return other?.path === entry.path && other.sha256 === entry.sha256;
    });
}

function failure(result: AgentProfileExchange): string {
  return result.outcome === "refused" ? result.reason : result.outcome;
}

function identify(identity: AgentProfileIdentity | undefined): string {
  return identity === undefined ? "unknown" : `${identity.hostId}/${identity.epoch}/${identity.revision}`;
}

export class AgentProfileReconciler {
  readonly #store: AgentProfileStore;
  readonly #report: Report;
  readonly #reconcileCodexHook: ReconcileCodexHook | undefined;
  #running: Promise<void> | undefined;
  #queued: ProfileLink | undefined;
  #lastReport: string | undefined;
  #needsSync = true;
  #revocationWritten = false;

  constructor(store: AgentProfileStore, report: Report, reconcileCodexHook?: ReconcileCodexHook) {
    this.#store = store;
    this.#report = report;
    this.#reconcileCodexHook = reconcileCodexHook;
  }

  schedule(link: ProfileLink): void {
    this.#queued = link;
    this.#running ??= Promise.resolve().then(() => this.#drain());
  }

  drained(): Promise<void> | undefined { return this.#running; }

  revoke(): void {
    if (this.#revocationWritten) return;
    try {
      // The connector owns publication. A reader must never delay persisting revocation.
      this.#store.revoke();
      this.#revocationWritten = true;
    } catch (error) {
      this.#report("Agent profile revocation marker write failed", error);
    }
  }

  async #drain(): Promise<void> {
    try {
      while (this.#queued !== undefined) {
        const link = this.#queued;
        this.#queued = undefined;
        if (!link.owns()) continue;
        const retry = await this.#pass(link);
        if (retry !== undefined && link.owns()) await this.#pass(link);
      }
    } finally {
      this.#running = undefined;
    }
  }

  async #pass(link: ProfileLink): Promise<Retry | undefined> {
    let installed: AgentProfileIdentity | undefined;
    let desired: AgentProfileIdentity | undefined;
    try {
      this.#store.cleanStaging();
      const cache = this.#store.read();
      if (cache.status === "verified") installed = cache.profile.identity;
      const selected = await link.request({ operation: "desired" });
      if (!link.owns()) return;
      if (selected.outcome !== "desired") return this.#pending(installed, undefined, failure(selected));
      desired = selected.identity;

      if (cache.status === "verified" && sameDesired(cache.desired, selected) && !this.#store.revoked()) {
        if (this.#needsSync) this.#sync();
        await this.#reconcileCodexHook?.(selected, link.owns, async () => {
          if (!link.owns()) return false;
          const latest = await link.request({ operation: "desired" });
          return link.owns() && latest.outcome === "desired" && sameDesired(selected, latest);
        }, link.signal);
        this.#lastReport = undefined;
        return;
      }
      return await this.#update(link, selected, installed);
    } catch (error) {
      if (link.owns()) this.#pending(installed, desired, errorText(error));
      return undefined;
    }
  }

  async #update(link: ProfileLink, desired: DesiredAgentProfile, installed: AgentProfileIdentity | undefined): Promise<Retry | undefined> {
    const contents: string[] = [];
    for (const entry of desired.manifest.entries) {
      const file = await link.request({ operation: "file", identity: desired.identity, entry });
      if (!link.owns()) return;
      if (file.outcome !== "file") return this.#pending(installed, desired.identity, failure(file));
      verifiedProfileFile(entry, file.content);
      contents.push(file.content);
    }
    // Awaiting the final host reply can outlive this control link or the connector's node lock.
    let published = false;
    try {
      if (!link.owns()) return;
      this.#store.stage({ desired, contents });
      const latest = await link.request({ operation: "desired" });
      if (!link.owns()) return;
      if (latest.outcome !== "desired") return this.#pending(installed, desired.identity, failure(latest));
      if (!sameDesired(desired, latest)) return this.#pending(installed, latest.identity, "stale");

      this.#store.commit(() => {
        this.#store.publish();
        published = true;
        this.#needsSync = true;
        this.#sync();
        if (this.#store.revoked()) {
          this.#needsSync = true;
          this.#store.clearRevocation();
          this.#sync();
          this.#revocationWritten = false;
        }
      });
      this.#lastReport = undefined;
    } catch (error) {
      if (link.owns()) this.#pending(published ? desired.identity : installed, desired.identity, errorText(error));
    } finally {
      if (!published && link.owns()) this.#store.discard();
    }
    return undefined;
  }

  #sync(): void {
    try {
      this.#store.sync();
      this.#needsSync = false;
    } catch (error) {
      throw new Error("Agent profile crash durability is unknown", { cause: error });
    }
  }

  #pending(installed: AgentProfileIdentity | undefined, desired: AgentProfileIdentity | undefined, reason: string): Retry | undefined {
    const message = `Agent profile pending (${reason}), desired ${identify(desired)}, last verified ${identify(installed)}`;
    if (message !== this.#lastReport) {
      this.#lastReport = message;
      this.#report(message);
    }
    return reason === "busy" || reason === "stale" ? reason : undefined;
  }
}
