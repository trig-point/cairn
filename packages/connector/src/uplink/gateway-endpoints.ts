import { createHmac, randomBytes } from "node:crypto";
import {
  providerEndpointsResultSchema, type ProviderEndpointsResult, type ProviderEndpointsUnavailable, type ProviderEndpointsWrite,
} from "@cairn/contract";
import type { createCliproxyEndpoints, CliproxyEndpointProblem } from "@cairn/host-service/cliproxy-endpoints";
import type { CliproxyManagement } from "@cairn/host-service/cliproxy-management";

export type GatewayEndpointsPort = Readonly<{
  list(signal: AbortSignal): Promise<ProviderEndpointsResult>;
  write(change: ProviderEndpointsWrite, signal: AbortSignal): Promise<ProviderEndpointsResult>;
}>;

type Open = (signal: AbortSignal, remaining: () => number) => Promise<CliproxyManagement | undefined>;

const unavailable = (reason: ProviderEndpointsUnavailable): ProviderEndpointsResult => ({ status: "unavailable", reason });

const REFUSALS: Readonly<Partial<Record<CliproxyEndpointProblem, ProviderEndpointsResult>>> = {
  changed: { status: "changed" },
  missing: { status: "changed" },
  unknown: { status: "unconfirmed" },
  conflict: unavailable("conflict"),
  notSaved: unavailable("not-saved"),
  prefixesNotSaved: unavailable("not-saved"),
  prefixesUnknown: { status: "unconfirmed" },
  name: unavailable("name-invalid"),
  reserved: unavailable("name-reserved"),
  exists: unavailable("name-taken"),
  models: unavailable("name-is-model"),
  writeRefused: unavailable("write-refused"),
  prefixes: unavailable("write-refused"),
};

/** Loaded on first use: a connector without this gateway never loads the balancer's code. */
const balancerCode = async () => ({
  ...await import("@cairn/host-service/cliproxy-endpoints"),
  ...await import("@cairn/host-service/cliproxy-management"),
});

/** Fixed text only: an error from the balancer can quote what it was sent. */
async function failed(error: unknown): Promise<ProviderEndpointsResult> {
  const { CliproxyEndpointRefusal, cliproxyReadFailure } = await balancerCode();
  if (error instanceof CliproxyEndpointRefusal) return REFUSALS[error.problem] ?? unavailable("read-failed");
  return unavailable(cliproxyReadFailure(error) === "container-stopped" ? "container-stopped" : "read-failed");
}

async function readFailure(error: unknown, result: ProviderEndpointsResult): Promise<string> {
  if (result.status !== "unavailable" || result.reason !== "read-failed") return "";
  const { CliproxyEndpointRefusal, cliproxyReadFailure } = await balancerCode();
  const cause = error instanceof CliproxyEndpointRefusal ? error.cause ?? error : error;
  return ` (${cliproxyReadFailure(cause)})`;
}

/**
 * The endpoints of the balancer this machine's gateway installed. A revision is an HMAC of the stored entry, key
 * included, under a key that lives as long as this process.
 */
export function createGatewayEndpoints({ open, onDiagnostic }: Readonly<{ open: Open; onDiagnostic: (message: string) => void }>): GatewayEndpointsPort {
  const revisionKey = randomBytes(32);
  const digest = (stored: string) => createHmac("sha256", revisionKey).update(stored).digest("base64url");
  let writing = false;

  async function withBalancer(signal: AbortSignal, work: (endpoints: ReturnType<typeof createCliproxyEndpoints>) => Promise<ProviderEndpointsResult>) {
    // Each Docker call is bounded by the signal; this only has to be a positive number.
    const manage = await open(signal, () => signal.aborted ? 0 : 25_000);
    if (manage === undefined) return unavailable("not-configured");
    const { createCliproxyEndpoints } = await balancerCode();
    return await work(createCliproxyEndpoints(manage));
  }

  async function change(request: ProviderEndpointsWrite, signal: AbortSignal): Promise<ProviderEndpointsResult> {
    return await withBalancer(signal, async (endpoints) => {
      const wanted = request.op === "rename" ? { action: request.op, name: request.name, newName: request.newName }
        : { action: request.op, name: request.name };
      const apply = () => endpoints.change(wanted, signal, { digest, revision: request.revision });
      try {
        await apply();
      } catch (error) {
        const { CliproxyEndpointRefusal } = await balancerCode();
        if (!(error instanceof CliproxyEndpointRefusal && error.problem === "conflict")) throw error;
        // The ETag covers the whole config, so another kind of write conflicts too. The entry is judged again.
        await apply();
      }
      return { status: "done" };
    });
  }

  /** A read failure is logged by its fixed word alone: an error from the balancer can quote what it was sent. */
  async function logged(label: string, work: () => Promise<ProviderEndpointsResult>): Promise<ProviderEndpointsResult> {
    onDiagnostic(`provider endpoints: ${label} started`);
    let result = unavailable("read-failed");
    let failure = "";
    try {
      result = await work();
    } catch (error) {
      result = await failed(error);
      failure = await readFailure(error, result);
    } finally {
      onDiagnostic(`provider endpoints: ${label} ended: ${result.status === "unavailable" ? result.reason : result.status}${failure}`);
    }
    return result;
  }

  return {
    list: (signal) => logged("list", async () => await withBalancer(signal, async (endpoints) => {
      const checked = providerEndpointsResultSchema.safeParse({ status: "available", endpoints: await endpoints.listRevised(digest, signal) });
      return checked.success ? checked.data : unavailable("too-large");
    })),
    // Quoted as JSON, so an odd name cannot break the line.
    write: (request, signal) => logged(`${request.op} ${JSON.stringify(request.name)}`, async () => {
      // One change at a time, so a second click sends nothing.
      if (writing) return unavailable("busy");
      writing = true;
      try {
        return await change(request, signal);
      } finally {
        writing = false;
      }
    }),
  };
}
