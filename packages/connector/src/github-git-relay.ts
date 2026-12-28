import { createHmac, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type ClientRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request, type RequestOptions } from "node:https";
import { GITHUB_HOST } from "@cairn/contract/config";
import { AGENT_CONFIG_REPOSITORIES, AGENT_CONFIG_REPOSITORY } from "@cairn/contract/config-values";
import { GITHUB_ACCESS_SECTION_ID, githubOwnerSchema, type GitHubTokenResult } from "@cairn/contract/fleet";
import { forwardFiltered } from "./github-lane-output.ts";
import { closeServer } from "./local-socket.ts";

export const GIT_RELAY_PATH = "/cairn-github/";
export const GIT_RELAY_CHALLENGE = GIT_RELAY_PATH + "scheduler-proof/";
export const GIT_RELAY_AUTH_REFUSAL = "GitHub relay authorization refused. Use lane Git or remove the Cairn include.";
const services = new Set(["git-upload-pack", "git-receive-pack"]);
const REQUEST_TIMEOUT_MS = 120_000;

function windowsGitRelayAccess(key: Buffer): string {
  return createHmac("sha256", key).update("cairn-windows-git-relay").digest("hex");
}

export type GitRelayAccess = Readonly<{ lane: string; scheduler: string }>;
export type GitRelayPolicy = GitRelayAccess & Readonly<{ reviewRuntimeRepository?: string }>;

export function gitRelayAccess(key: Buffer): GitRelayAccess {
  return { lane: windowsGitRelayAccess(key), scheduler: createHmac("sha256", key).update("cairn-scheduler-git-relay").digest("hex") };
}

export function scheduledGitTarget(target: string, reviewRuntimeRepository: string | undefined) {
  if (target === "agent-config") return { repository: AGENT_CONFIG_REPOSITORY, branch: "master" };
  if (target === "review-runtime" && reviewRuntimeRepository !== undefined) {
    return { repository: reviewRuntimeRepository, branch: "main" };
  }
  return undefined;
}

function schedulerRepositoryAllowed(repository: string, reviewRuntimeRepository: string | undefined): boolean {
  const name = repository.replace(/\.git$/iu, "").toLowerCase();
  return AGENT_CONFIG_REPOSITORIES.includes(name) || name === reviewRuntimeRepository;
}

export function schedulerRelayProof(access: string, port: number, challenge: string): string {
  return createHmac("sha256", access).update(`${port}:${challenge}`).digest("hex");
}

export function matchesGitRelayProof(presented: string | undefined, expected: string): boolean {
  const value = Buffer.from(presented ?? "");
  const proof = Buffer.from(expected);
  return value.length === proof.length && timingSafeEqual(value, proof);
}

// Git and gh must reject the same repository names before requesting a token.
export function githubRepositoryOwner(repository: string | undefined): string | undefined {
  const match = /^([a-z0-9-]+)\/([a-z0-9_.-]+)$/iu.exec(repository ?? "");
  if (match === null || match[2] === "." || match[2] === "..") return;
  const owner = githubOwnerSchema.safeParse(match[1]);
  return owner.success ? owner.data : undefined;
}

// Git and gh print this one sentence; the scheduled fetch knows it by its first words.
export function missingGitHubTokenMessage(owner: string, browserOrigin: string | undefined): string {
  const where = browserOrigin === undefined ? "in Settings" : `at ${browserOrigin}/settings#${GITHUB_ACCESS_SECTION_ID}`;
  return `No GitHub token for ${owner}. Add it ${where}.`;
}

function gitTarget(input: IncomingMessage): { owner: string; path: string; repository: string; service: string } | undefined {
  const match = /^\/cairn-github\/([^/?]+\/[^/?]+)\/([^?]+)(?:\?service=(git-(?:upload|receive)-pack))?$/iu.exec(input.url ?? "");
  if (match === null) return;
  const [, repository, operation, discovery] = match;
  const owner = githubRepositoryOwner(repository);
  const type = input.headers["content-type"];
  if (owner === undefined || repository === undefined) return;
  const service = input.method === "GET" && operation === "info/refs" && discovery !== undefined ? discovery :
    input.method === "POST" && operation !== undefined && services.has(operation) && discovery === undefined
      && type === "application/x-" + operation + "-request" ? operation : undefined;
  return service === undefined ? undefined : { owner, path: (input.url ?? "").slice(GIT_RELAY_PATH.length - 1), repository, service };
}

function refuse(response: ServerResponse, code: number, line: string): void {
  response.writeHead(code, { "content-type": "text/plain", "content-length": Buffer.byteLength(line + "\n") }).end(line + "\n");
}

export async function startGitHubGitRelay(
  port: number, tokenFor: (owner: string, signal: AbortSignal) => Promise<GitHubTokenResult>,
  access: GitRelayPolicy,
  send: (options: RequestOptions, receive: (result: IncomingMessage) => void) => ClientRequest = request,
  isRetiring?: () => boolean,
) {
  const server = createServer((input, response) => {
    input.on("error", () => response.destroy());
    void (async () => {
      if (isRetiring?.() === true) return refuse(response, 503, "GitHub Git relay unavailable.");
      if (input.headers.origin !== undefined || input.headers["sec-fetch-mode"] !== undefined) {
        return refuse(response, 403, GIT_RELAY_AUTH_REFUSAL);
      }
      const relayPort = input.socket.localPort;
      const challenge = input.url?.startsWith(GIT_RELAY_CHALLENGE) ? input.url.slice(GIT_RELAY_CHALLENGE.length) : undefined;
      if (input.method === "GET" && relayPort !== undefined && challenge !== undefined && /^[0-9a-f]{32}$/u.test(challenge)) {
        return refuse(response, 200, schedulerRelayProof(access.scheduler, relayPort, challenge));
      }
      const presented = input.headers.authorization;
      const scheduler = relayPort !== undefined && matchesGitRelayProof(presented, "Cairn " + schedulerRelayProof(access.scheduler, relayPort, "fetch"));
      if (!scheduler && !matchesGitRelayProof(presented, "Cairn " + access.lane)) return refuse(response, 403, GIT_RELAY_AUTH_REFUSAL);
      if (input.url?.startsWith(GIT_RELAY_PATH + "ssh-refused/")) return refuse(response, 403, "Use an HTTPS GitHub remote.");
      const target = gitTarget(input);
      if (scheduler && (target?.service !== "git-upload-pack" || !schedulerRepositoryAllowed(target.repository, access.reviewRuntimeRepository))) {
        return refuse(response, 403, GIT_RELAY_AUTH_REFUSAL);
      }
      if (target === undefined) return refuse(response, 404, "GitHub relay route unavailable.");
      const lookup = await tokenFor(target.owner, AbortSignal.timeout(10_000));
      if (isRetiring?.() === true) return refuse(response, 503, "GitHub Git relay unavailable.");
      if (lookup.kind !== "available") return refuse(response, lookup.kind === "missing" ? 403 : 503, lookup.kind === "missing"
        ? missingGitHubTokenMessage(target.owner, lookup.browserOrigin) : "GitHub token unavailable.");
      if (response.destroyed) return;
      const headers = Object.fromEntries(["content-type", "content-length", "content-encoding", "git-protocol"]
        .flatMap(key => input.headers[key] === undefined ? [] : [[key, input.headers[key]]]));
      const basic = Buffer.from("x-access-token:" + lookup.token).toString("base64");
      const upstream = send({
        protocol: "https:", hostname: GITHUB_HOST, path: target.path, method: input.method,
        headers,
        rejectUnauthorized: true, agent: false, timeout: REQUEST_TIMEOUT_MS,
      }, result => {
        result.on("error", () => response.destroy());
        const status = result.statusCode ?? 502;
        if (status !== 200) {
          result.resume();
          refuse(response, status >= 400 && status <= 599 ? status : 502, "GitHub rejected the Git request.");
          return;
        }
        response.writeHead(status, { "content-type": result.headers["content-type"] ?? "application/octet-stream" });
        forwardFiltered(result, response, [lookup.token, basic, basic.replace(/=+$/u, "")]);
        result.once("end", () => response.end());
      });
      upstream.setHeader("authorization", "Basic " + basic);
      upstream.on("timeout", () => upstream.destroy(new Error("GitHub request timed out")));
      upstream.on("error", () => {
        if (response.headersSent) response.destroy();
        else refuse(response, 502, "GitHub transport unavailable.");
      });
      response.on("close", () => upstream.destroy());
      input.pipe(upstream);
    })().catch(() => {
      if (response.headersSent) response.destroy();
      else refuse(response, 502, "GitHub relay unavailable.");
    });
  });
  await once(server.listen(port, "127.0.0.1"), "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("GitHub relay address unavailable.");
  return { port: address.port, close: () => { const closed = closeServer(server); server.closeAllConnections(); return closed; } };
}
