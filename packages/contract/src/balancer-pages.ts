import type { ModelBalancerId } from "./model-balancer-ids.ts";

/** The loopback ports the gateway machine's balancers publish, which its connector serves streams into. */
export const TEAMCLAUDE_HOST_PORT = 3456;
export const CODEX_LB_HOST_PORT = 2455;
export const CLIPROXYAPI_HOST_PORT = 8317;

type BalancerPage = Readonly<{ product: string; url: string }>;

const loopbackUrl = (port: number, path = ""): string => `http://127.0.0.1:${port}${path}`;

/** Each balancer's own page. It opens only on the machine that runs the balancer. */
export const BALANCER_PAGES: Readonly<Record<ModelBalancerId, BalancerPage>> = {
  claude: { product: "TeamClaude", url: loopbackUrl(TEAMCLAUDE_HOST_PORT, "/teamclaude/dashboard") },
  codex: { product: "codex-lb", url: loopbackUrl(CODEX_LB_HOST_PORT) },
  gemini: { product: "CLIProxyAPI", url: loopbackUrl(CLIPROXYAPI_HOST_PORT, "/management.html") },
};

/** An entry means the balancer is installed; `machine` is the name of the machine that runs it, where it has one. */
export type BalancerMachines = Readonly<Partial<Record<ModelBalancerId, Readonly<{ machine?: string | undefined }> | undefined>>>;
