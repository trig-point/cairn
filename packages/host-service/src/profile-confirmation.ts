import { randomUUID } from "node:crypto";

const PROFILE_SEPARATION_REFUSAL = "Profile storage isolation is unverified.";

/** "accepted-gap": lanes can write the store and the operator's ruling accepts it; the caller must say so. */
export type ProfileSeparation = "isolated" | "accepted-gap";

type ProfileOperatorIdentity = Readonly<{ email: string; localOwnerId?: string }>;
type ProfileOperator = ProfileOperatorIdentity & Readonly<{ isLive: () => boolean }>;

const reviewOwner = ({ email, localOwnerId }: ProfileOperatorIdentity): string =>
  localOwnerId === undefined ? `access:${email}` : `local:${localOwnerId}`;

type Review = {
  inspect: (operator: string) => Promise<unknown>;
  commit: (operator: ProfileOperator) => Promise<unknown>;
  release: () => void;
};

type PendingReview = {
  operation: Review | undefined;
  operator: string | undefined;
  confirmation: string;
  result: Promise<unknown> | undefined;
  settled: boolean;
  expiry: NodeJS.Timeout;
};

const MAX_REVIEWS = 8;
const MAX_RETAINED_REVIEWS = 32;
const REVIEW_LIFETIME_MS = 5 * 60 * 1000;

export class ProfileConfirmations {
  readonly #reviews = new Map<string, PendingReview>();
  readonly #separation: (() => Promise<ProfileSeparation>) | undefined;

  constructor(separation?: () => Promise<ProfileSeparation>) {
    this.#separation = separation;
  }

  /** Refuses unless the check answered; returns true when the action runs under the accepted gap. */
  async requireSeparation(): Promise<boolean> {
    const separation = await this.#separation?.().catch(() => undefined);
    if (separation !== "isolated" && separation !== "accepted-gap") throw new Error(PROFILE_SEPARATION_REFUSAL);
    return separation === "accepted-gap";
  }

  stage(operation: Review): string {
    const activeCount = [...this.#reviews.values()].filter((entry) => !entry.settled).length;
    if (activeCount >= MAX_REVIEWS || this.#reviews.size >= MAX_RETAINED_REVIEWS) throw new Error("Profile review capacity reached.");
    const id = randomUUID();
    const expiry = this.#expire(id);
    this.#reviews.set(id, { operation, operator: undefined, confirmation: randomUUID(), result: undefined, settled: false, expiry });
    return id;
  }

  async inspect(id: string, operator: ProfileOperatorIdentity): Promise<{ confirmation: string; preview: unknown }> {
    const entry = this.#reviews.get(id);
    const operation = entry?.operation;
    const owner = reviewOwner(operator);
    if (entry === undefined || operation === undefined || (entry.operator !== undefined && entry.operator !== owner)) {
      throw new Error("Profile review unavailable.");
    }
    entry.operator = owner;
    const preview = await operation.inspect(operator.email);
    if (entry.operation !== operation) throw new Error("Profile review unavailable.");
    return { confirmation: entry.confirmation, preview };
  }

  async confirm(id: string, operator: ProfileOperator, confirmation: string): Promise<unknown> {
    if (operator.isLive() !== true) throw new Error("Profile operator sign-in expired.");
    const entry = this.#reviews.get(id);
    const operation = entry?.operation;
    if (entry === undefined || operation === undefined || entry.operator !== reviewOwner(operator) || entry.confirmation !== confirmation) {
      throw new Error("Profile confirmation refused.");
    }
    entry.operation = undefined;
    clearTimeout(entry.expiry);
    const result = this.requireSeparation().then(() => operation.commit(operator)).finally(() => {
      operation.release();
      entry.settled = true;
      entry.expiry = this.#expire(id);
    });
    entry.result = result;
    return result;
  }

  result(id: string): Promise<unknown> | undefined {
    const entry = this.#reviews.get(id);
    if (entry === undefined) throw new Error("Profile review unavailable.");
    return entry.result;
  }

  cancel(id: string): void {
    if (this.#reviews.get(id)?.result !== undefined) throw new Error("Profile confirmation already submitted.");
    this.#forget(id);
  }

  #expire(id: string): NodeJS.Timeout {
    return setTimeout(() => this.#forget(id), REVIEW_LIFETIME_MS).unref();
  }

  #forget(id: string): void {
    const entry = this.#reviews.get(id);
    if (entry === undefined) return;
    this.#reviews.delete(id);
    clearTimeout(entry.expiry);
    entry.operation?.release();
    entry.operation = undefined;
  }
}
