import { randomBytes, randomUUID } from "node:crypto";

type OwnerIdentityCancel = () => void;
export type OwnerIdentityScheduler = (
  delayMs: number,
  callback: () => void,
) => OwnerIdentityCancel;

/** What a hello is answered with: the public name, and the secret that resumes it. */
export type OwnerIdentity = Readonly<{
  ownerId: string;
  resumeToken: string;
}>;

export interface OwnerIdentityRegistryOptions {
  readonly resumeWindowMs: number;
  /**
   * Runs when an identity has spent the whole resume window with no connection. The caller
   * releases whatever that owner still held; the identity and its token are forgotten before this
   * is called, so a hello presenting that token afterwards is answered with a fresh identity.
   */
  readonly onResumeWindowClosed: (ownerId: string) => void;
  readonly mintOwnerId?: () => string;
  readonly mintResumeToken?: () => string;
  readonly schedule?: OwnerIdentityScheduler;
}

interface OwnerIdentityRecord {
  readonly ownerId: string;
  readonly resumeToken: string;
  connectionCount: number;
  cancelResumeWindow: OwnerIdentityCancel | undefined;
}

/** 256 bits, so guessing one is not a strategy even against a sidecar that never restarts. */
function mintRandomResumeToken(): string {
  return randomBytes(32).toString("base64url");
}

function scheduleResumeWindow(delayMs: number, callback: () => void): OwnerIdentityCancel {
  const timeoutHandle = setTimeout(callback, delayMs);
  // Unreferenced: a pending resume window must not be the reason a shutting-down sidecar lingers.
  // A caller that swapped in its own timers hands back a number, which has no unref.
  if (typeof timeoutHandle === "object") {
    timeoutHandle.unref();
  }
  return () => clearTimeout(timeoutHandle);
}

/**
 * The identities this sidecar has minted and not yet forgotten, with the number of connections
 * carrying each one. A browser tab holds one identity across both of its sockets and across a page
 * refresh, so ownership is a property of the tab rather than of a socket that just closed.
 *
 * An identity is two values with different exposure. The ownerId is public: every lease frame
 * names it, so anyone watching the feed learns it, and it therefore proves nothing. The resume
 * token is the bearer secret, issued once to the single connection that received that hello
 * acknowledgement and placed in no other frame, so presenting it is the claim to be that tab,
 * trusted exactly as a session cookie is. A token this sidecar cannot place is answered with a
 * freshly minted identity rather than an error, because an unknown token is a new visitor.
 */
export class OwnerIdentityRegistry {
  readonly #resumeWindowMs: number;
  readonly #onResumeWindowClosed: (ownerId: string) => void;
  readonly #mintOwnerId: () => string;
  readonly #mintResumeToken: () => string;
  readonly #schedule: OwnerIdentityScheduler;
  readonly #recordsByToken = new Map<string, OwnerIdentityRecord>();
  readonly #recordsByOwnerId = new Map<string, OwnerIdentityRecord>();

  public constructor(options: OwnerIdentityRegistryOptions) {
    if (!Number.isSafeInteger(options.resumeWindowMs) || options.resumeWindowMs <= 0) {
      throw new RangeError("resumeWindowMs must be a positive integer");
    }
    this.#resumeWindowMs = options.resumeWindowMs;
    this.#onResumeWindowClosed = options.onResumeWindowClosed;
    this.#mintOwnerId = options.mintOwnerId ?? randomUUID;
    this.#mintResumeToken = options.mintResumeToken ?? mintRandomResumeToken;
    this.#schedule = options.schedule ?? scheduleResumeWindow;
  }

  public resolveIdentity(presentedResumeToken: string | undefined): OwnerIdentity {
    if (presentedResumeToken !== undefined) {
      const presentedRecord = this.#recordsByToken.get(presentedResumeToken);
      if (presentedRecord !== undefined) {
        this.#armResumeWindow(presentedRecord);
        return { ownerId: presentedRecord.ownerId, resumeToken: presentedRecord.resumeToken };
      }
    }
    const mintedRecord: OwnerIdentityRecord = {
      ownerId: this.#mintOwnerId(),
      resumeToken: this.#mintResumeToken(),
      connectionCount: 0,
      cancelResumeWindow: undefined,
    };
    this.#recordsByToken.set(mintedRecord.resumeToken, mintedRecord);
    this.#recordsByOwnerId.set(mintedRecord.ownerId, mintedRecord);
    this.#armResumeWindow(mintedRecord);
    return { ownerId: mintedRecord.ownerId, resumeToken: mintedRecord.resumeToken };
  }

  public openConnection(ownerId: string): void {
    const record = this.#recordsByOwnerId.get(ownerId);
    if (record === undefined) {
      return;
    }
    record.cancelResumeWindow?.();
    record.cancelResumeWindow = undefined;
    record.connectionCount += 1;
  }

  public closeConnection(ownerId: string): void {
    const record = this.#recordsByOwnerId.get(ownerId);
    if (record === undefined) {
      return;
    }
    record.connectionCount -= 1;
    if (record.connectionCount > 0) {
      return;
    }
    this.#armResumeWindow(record);
  }

  public isResumable(resumeToken: string): boolean {
    return this.#recordsByToken.has(resumeToken);
  }

  public connectionCount(ownerId: string): number {
    return this.#recordsByOwnerId.get(ownerId)?.connectionCount ?? 0;
  }

  public close(): void {
    for (const record of this.#recordsByToken.values()) {
      record.cancelResumeWindow?.();
      record.cancelResumeWindow = undefined;
    }
    this.#recordsByToken.clear();
    this.#recordsByOwnerId.clear();
  }

  // Restarting the window on a resolve gives the hello that presented the token a full window to
  // finish opening its connection.
  #armResumeWindow(record: OwnerIdentityRecord): void {
    record.cancelResumeWindow?.();
    record.cancelResumeWindow = undefined;
    if (record.connectionCount > 0) {
      return;
    }
    record.cancelResumeWindow = this.#schedule(this.#resumeWindowMs, () => {
      if (this.#recordsByToken.get(record.resumeToken) !== record || record.connectionCount > 0) {
        return;
      }
      record.cancelResumeWindow = undefined;
      this.#recordsByToken.delete(record.resumeToken);
      this.#recordsByOwnerId.delete(record.ownerId);
      this.#onResumeWindowClosed(record.ownerId);
    });
  }
}
