import type { LocalProviderUsage } from "@cairn/contract/config";
import {
  encodeProviderUsageFrame, encodeProviderUsageUpdate, MAX_PROVIDER_USAGE_FRAME_BYTES, MAX_USAGE_FRESHNESS_MS,
  PROVIDER_USAGE_FRAME, PROVIDER_USAGE_VERSION, USAGE_PROVIDERS,
  type ProviderUsageEcho, type ProviderUsageProbe, type ProviderUsageUpdate, type UsageProvider,
} from "@cairn/contract/fleet";
import type { OwnedSocket, UplinkTimer } from "./socket.ts";

const pollIntervalMs = 60_000;
const pollBudgetMs = 20_000;
const verificationBudgetMs = 2_000;
const systemTimer: UplinkTimer = {
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/** Readers own their resources and honor the signal. A witness stays bound to the file identity and contents it opened. */
type ProviderUsageWitness = Readonly<{
  read(signal: AbortSignal): Promise<ProviderUsageUpdate>;
  isCurrent(signal: AbortSignal): Promise<boolean>;
}>;

export type ProviderUsageOptions = Readonly<{
  sources: LocalProviderUsage;
  readers: { readonly [Provider in UsageProvider]?:
    (source: NonNullable<LocalProviderUsage[Provider]>, signal: AbortSignal) => Promise<ProviderUsageWitness | undefined> };
  now?: () => number;
  timer?: UplinkTimer;
}>;

type Permit = Readonly<{ nonce: string; sentAt: number }>;
type Pending = {
  revision: number; permit: Permit; text: string; witness: ProviderUsageWitness; attemptedAfter: number; sent: boolean;
  unknownAccounts: number | undefined;
};
type Grant = {
  generation: number; lifetime: AbortController; revision: number;
  resetAccountIds?: boolean;
  permit?: Permit | undefined; pending?: Pending | undefined; wakeup?: unknown; due: number;
};
type Provider = {
  name: UsageProvider; port: number; open: (signal: AbortSignal) => Promise<ProviderUsageWitness | undefined>;
  generation: number; grant?: Grant | undefined; busy: boolean; unknownAccounts: number;
};

function configuredProvider<Name extends UsageProvider>(name: Name, options: ProviderUsageOptions): Provider | undefined {
  const source = options.sources[name];
  const reader = options.readers[name];
  if (source === undefined || reader === undefined) return undefined;
  return { name, port: source.port, open: (signal) => reader(source, signal), generation: 0, busy: false, unknownAccounts: 0 };
}

function encodeReading(provider: UsageProvider, result: ProviderUsageUpdate | undefined): string | undefined {
  try {
    return result === undefined ? encodeProviderUsageUpdate({
      provider, version: PROVIDER_USAGE_VERSION, status: "unavailable", reason: "read-failed",
    }) : result.provider === provider ? encodeProviderUsageUpdate(result) : undefined;
  } catch {
    return undefined;
  }
}

export class ProviderUsageHeartbeat {
  private readonly providers: Provider[];
  private readonly probe: ProviderUsageProbe;
  private readonly timer: UplinkTimer;
  private readonly now: () => number;
  private readonly link: () => OwnedSocket | undefined;
  private readonly onDiagnostic: (message: string) => void;
  private offered: Permit | undefined;
  private latestSent = 0;

  constructor(options: ProviderUsageOptions, link: () => OwnedSocket | undefined, onDiagnostic: (message: string) => void) {
    this.link = link;
    this.onDiagnostic = onDiagnostic;
    this.providers = USAGE_PROVIDERS.flatMap((name) => configuredProvider(name, options) ?? []);
    this.probe = { version: PROVIDER_USAGE_VERSION, ports: Object.fromEntries(this.providers.map(({ name, port }) => [name, port])) };
    this.timer = options.timer ?? systemTimer;
    this.now = options.now ?? (() => performance.now());
  }

  public fields(nonce: string, sentAt: number): { providerUsageProbe?: ProviderUsageProbe } {
    if (this.providers.length === 0 || this.link() === undefined) return {};
    this.offered = { nonce, sentAt };
    this.latestSent = Number(nonce);
    return { providerUsageProbe: this.probe };
  }

  public acknowledge(nonce: string, echo: ProviderUsageEcho | undefined, resetAccountIds = false): void {
    const permit = this.offered;
    if (permit?.nonce !== nonce) return;
    this.offered = undefined;
    if (echo === undefined || !this.fresh(permit) || this.link() === undefined) return;
    for (const provider of this.providers) {
      const offered = echo.grants[provider.name];
      if (offered?.generation !== provider.grant?.generation || offered?.port !== provider.port) {
        this.revoke(provider);
        if (offered !== undefined && offered.generation > provider.generation) {
          provider.generation = offered.generation;
          if (offered.port === provider.port) {
            provider.grant = { generation: offered.generation, lifetime: new AbortController(), revision: 0, due: 0 };
          }
        }
      }
      const grant = provider.grant;
      if (grant === undefined) continue;
      if (grant.pending?.sent && grant.pending.revision === offered?.receivedRevision) grant.pending = undefined;
      grant.resetAccountIds = resetAccountIds;
      grant.permit = permit;
      this.dispatch(provider);
    }
  }

  public close(): void {
    this.offered = undefined;
    for (const provider of this.providers) this.revoke(provider);
  }

  private revoke(provider: Provider): void {
    const grant = provider.grant;
    if (grant === undefined) return;
    provider.grant = undefined;
    if (grant.wakeup !== undefined) this.timer.clearTimeout(grant.wakeup);
    grant.lifetime.abort();
  }

  private fresh(permit: Permit): boolean {
    return this.now() < permit.sentAt + MAX_USAGE_FRESHNESS_MS;
  }

  private dispatch(provider: Provider): void {
    const grant = provider.grant;
    if (grant === undefined || provider.busy || this.link() === undefined) return;
    if (grant.pending !== undefined && !this.fresh(grant.pending.permit)) grant.pending = undefined;
    const permit = grant.permit;
    if (permit === undefined || !this.fresh(permit)) return;
    const pending = grant.pending;
    if (this.now() >= grant.due) {
      grant.permit = undefined;
      grant.pending = undefined;
      grant.due = this.now() + pollIntervalMs;
      if (grant.wakeup !== undefined) this.timer.clearTimeout(grant.wakeup);
      grant.wakeup = this.timer.setTimeout(() => {
        grant.wakeup = undefined;
        this.dispatch(provider);
      }, pollIntervalMs);
      this.run(provider, () => this.poll(provider, grant, permit));
    } else if (pending !== undefined && Number(permit.nonce) > pending.attemptedAfter) {
      this.run(provider, () => this.publish(provider, grant, pending, this.now() + verificationBudgetMs));
    }
  }

  private run(provider: Provider, work: () => Promise<void>): void {
    provider.busy = true;
    void work().finally(() => {
      provider.busy = false;
      this.dispatch(provider);
    });
  }

  private async poll(provider: Provider, grant: Grant, permit: Permit): Promise<void> {
    const deadline = this.now() + pollBudgetMs;
    const readDeadline = deadline - verificationBudgetMs;
    const witness = await this.before(grant, readDeadline, provider.open);
    if (witness === undefined) return;
    const result = await this.before(grant, readDeadline, (signal) => witness.read(signal));
    const header = { provider: provider.name, version: PROVIDER_USAGE_VERSION, status: "unavailable" } as const;
    const envelope = { type: PROVIDER_USAGE_FRAME, provider: provider.name, generation: grant.generation,
      revision: ++grant.revision, pollNonce: permit.nonce } as const;
    if (!grant.resetAccountIds && result?.status === "available") {
      for (const account of result.accounts) delete account.resetAccountId;
    }
    const body = encodeReading(provider.name, result);
    const accepted = body === undefined ? undefined : encodeProviderUsageFrame({ ...envelope, body });
    const text = accepted ?? encodeProviderUsageFrame({
        ...envelope, body: JSON.stringify({ ...header, reason: body === undefined ? "invalid-inventory" : "too-large" }),
      });
    if (text === undefined || grant.lifetime.signal.aborted || !this.fresh(permit)) return;
    const unknownAccounts = accepted !== undefined && result?.status === "available"
      ? result.accounts.filter((account) => account.accountState === "unknown").length : undefined;
    const pending = { revision: envelope.revision, permit, text, witness, attemptedAfter: 0, sent: false, unknownAccounts };
    grant.pending = pending;
    await this.publish(provider, grant, pending, deadline);
  }

  private reportUnknown(provider: Provider, count: number | undefined): void {
    if (count === undefined || count === provider.unknownAccounts) return;
    provider.unknownAccounts = count;
    this.onDiagnostic(`${provider.name} accounts in an unknown state: ${count}`);
  }

  private async publish(provider: Provider, grant: Grant, pending: Pending, deadline: number): Promise<void> {
    pending.attemptedAfter = this.latestSent;
    const verified = await this.before(grant, deadline, (signal) => pending.witness.isCurrent(signal));
    if (grant.pending !== pending || grant.lifetime.signal.aborted || this.now() >= grant.due) return;
    if (verified !== true) {
      grant.pending = undefined;
      return;
    }
    const link = this.link();
    const buffered = link?.socket.bufferedBytes();
    const frameBytes = Buffer.byteLength(pending.text);
    if (this.now() >= deadline || !this.fresh(pending.permit)) {
      grant.pending = undefined;
      return;
    }
    if (link !== undefined && buffered !== undefined && buffered + frameBytes <= MAX_PROVIDER_USAGE_FRAME_BYTES) {
      const sent = link.sendChecked(pending.text);
      if (sent) this.reportUnknown(provider, pending.unknownAccounts);
      pending.sent = sent || pending.sent;
    }
    pending.attemptedAfter = this.latestSent;
  }

  private async before<Result>(
    grant: Grant, deadline: number, work: (signal: AbortSignal) => Promise<Result>,
  ): Promise<Result | undefined> {
    const remaining = Math.ceil(deadline - this.now());
    if (remaining <= 0 || grant.lifetime.signal.aborted) return undefined;
    const timeout = new AbortController();
    const signal = AbortSignal.any([grant.lifetime.signal, timeout.signal]);
    const timer = this.timer.setTimeout(() => timeout.abort(), remaining);
    const aborted = Promise.withResolvers<undefined>();
    const abort = () => aborted.resolve(undefined);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const result = await Promise.race([work(signal), aborted.promise]);
      return signal.aborted || this.now() >= deadline ? undefined : result;
    } catch {
      return undefined;
    } finally {
      signal.removeEventListener("abort", abort);
      this.timer.clearTimeout(timer);
    }
  }
}
