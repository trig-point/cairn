import type { ProviderKeysResult, ProviderKeysUnavailable } from "@cairn/contract";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import type { CliproxyManagement } from "@cairn/host-service/cliproxy-management";
import { transportDebugEnabled } from "@cairn/host-service";

export type GatewayProviderKeysPort = Readonly<{
  list(signal: AbortSignal): Promise<ProviderKeysResult>;
  /** Only a paid key has a name. */
  add(key: string, signal: AbortSignal, name?: string): Promise<ProviderKeysResult>;
}>;
/** The key stores this gateway has, by balancer. */
export type BalancerKeys = Readonly<{ gemini?: GatewayProviderKeysPort; claude?: GatewayProviderKeysPort }>;

type Open = (signal: AbortSignal, remaining: () => number) => Promise<CliproxyManagement | undefined>;

/** The write's own limit, so that the read which settles it still fits the action's time. */
const WRITE_LIMIT_MILLISECONDS = 20_000;

const unavailable = (reason: ProviderKeysUnavailable): ProviderKeysResult => ({ status: "unavailable", reason });

/** Loaded on first use: a connector without this gateway never loads the balancer's code. */
const balancerCode = async () => ({
  ...await import("@cairn/host-service/cliproxy-gemini-pool"),
  ...await import("@cairn/host-service/cliproxy-management"),
});

/**
 * The Gemini keys of the balancer this machine's gateway installed, by fingerprint. A key goes into one write and is
 * kept nowhere here. Only fixed words are logged: an error from the balancer can quote what it was sent.
 */
export function createGatewayProviderKeys({ open, onDiagnostic, writeSignal = () => AbortSignal.timeout(WRITE_LIMIT_MILLISECONDS) }: Readonly<{
  open: Open; onDiagnostic: (message: string) => void; writeSignal?: () => AbortSignal;
}>): GatewayProviderKeysPort {
  let writing = false;

  const balancer = async (signal: AbortSignal) => await open(signal, () => signal.aborted ? 0 : 25_000);

  async function readFailed(error: unknown): Promise<ProviderKeysResult> {
    const { cliproxyReadFailure } = await balancerCode();
    return unavailable(cliproxyReadFailure(error) === "container-stopped" ? "container-stopped" : "read-failed");
  }

  async function list(signal: AbortSignal): Promise<ProviderKeysResult> {
    try {
      const manage = await balancer(signal);
      if (manage === undefined) return unavailable("not-configured");
      const { createCliproxyGeminiPool } = await balancerCode();
      return { status: "available", fingerprints: [...await createCliproxyGeminiPool(manage).list(signal)] };
    } catch (error) {
      return await readFailed(error);
    }
  }

  /** Read only: a key add never changes whether a model name without a prefix uses Gemini keys alone. */
  async function reportModelPrefix(manage: CliproxyManagement, signal: AbortSignal): Promise<void> {
    const { CLIPROXY_FORCE_PREFIX_PATH } = await balancerCode();
    try {
      const flag = await manage({ method: "GET", path: CLIPROXY_FORCE_PREFIX_PATH }, signal);
      const value = flag.status === 200 ? flag.body.trim() : "";
      onDiagnostic(`provider keys: force-model-prefix is ${value === "true" ? "on" : value === "false" ? "off" : "unread"}`);
    } catch (error) {
      onDiagnostic(`provider keys: force-model-prefix is unread (${error instanceof Error ? error.name : "unknown"})`);
    }
  }

  async function add(key: string, signal: AbortSignal): Promise<ProviderKeysResult> {
    let written = false;
    let status: number | undefined;
    let failure: unknown;
    const manage = await balancer(signal);
    if (manage === undefined) return unavailable("not-configured");
    const { createCliproxyGeminiPool, GEMINI_ACCOUNT_PRESENT, GEMINI_KEY_PRESENT } = await balancerCode();
    const watched: CliproxyManagement = async (request, given) => {
      if (request.method !== "PUT") return await manage(request, given);
      written = true;
      const reply = await manage(request, AbortSignal.any([signal, writeSignal()]));
      status = reply.status;
      return reply;
    };
    const pool = createCliproxyGeminiPool(watched);
    try {
      // Written once: a second try could send a key the first one stored.
      await pool.change({ action: "add", key }, signal);
    } catch (error) {
      if (!written) {
        const message = error instanceof Error ? error.message : "";
        if (message === GEMINI_ACCOUNT_PRESENT) return unavailable("google-account");
        return message === GEMINI_KEY_PRESENT ? unavailable("already-added") : await readFailed(error);
      }
      failure = error;
    }
    // Only a status the balancer answered with is a refusal. Anything else may have stored the key.
    if (status !== undefined && status >= 400 && status < 500) {
      return unavailable(status === 409 || status === 412 ? "conflict" : "write-refused");
    }
    const after = await list(signal);
    const fingerprint = machineSecretHash(key);
    if (after.status === "available" && after.fingerprints.includes(fingerprint)) {
      await reportModelPrefix(manage, signal);
      return { status: "added", fingerprint };
    }
    if (failure !== undefined) onDiagnostic("provider keys: the write had no clear answer");
    return { status: "unconfirmed" };
  }

  async function logged(label: string, work: () => Promise<ProviderKeysResult>): Promise<ProviderKeysResult> {
    let outcome = "failed";
    try {
      const result = await work();
      outcome = result.status === "unavailable" ? result.reason : result.status;
      return result;
    } finally {
      onDiagnostic(`provider keys: ${label} ended: ${outcome}`);
    }
  }

  return {
    list: (signal) => logged("list", async () => transportDebugEnabled() ? unavailable("debug-on") : await list(signal)),
    add: (key, signal) => logged("add", async () => {
      if (transportDebugEnabled()) return unavailable("debug-on");
      // One write at a time, so a second click sends nothing.
      if (writing) return unavailable("busy");
      writing = true;
      try {
        return await add(key, signal).catch(readFailed);
      } finally {
        writing = false;
      }
    }),
  };
}
