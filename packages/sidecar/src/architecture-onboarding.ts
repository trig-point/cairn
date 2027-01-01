import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { createHash, randomUUID } from "node:crypto";
import { roleForAgentName } from "@cairn/connector";
import type { AgentStateMessage, RepositoryOnboardingStart, RepositoryRow } from "@cairn/contract";
import { EXPECTED_REPOSITORY_REFUSALS, type SpawnRelayReply } from "@cairn/contract/fleet";
import type { OnboardingView, RepositoryMaps, StartRefusal } from "./architecture-maps.ts";
import { onboardingBrief } from "./architecture-onboarding-brief.ts";
import type { ManagedRelayFrame, SpawnRelay } from "./spawn-relay.ts";
import { ONBOARDING_STARTED, UPGRADE_NEEDED } from "./spawn/index.ts";
import type { LaneReservations } from "./spawn/reservations.ts";

export type OnboardingStartAnswer = "started" | "signed-out" | typeof ONBOARDING_STARTED | StartRefusal;
type StartFailure = NonNullable<RepositoryRow["startFailure"]>;

const NAME_LENGTH = 32;

/**
 * The hash keeps two owners' repositories of one name apart. The start's own part lets a retry run beside an open
 * lane, because a machine refuses a name in use, and it ends the name, so no suffix can read as a role.
 */
export function onboardingLaneName(repository: string, startId: string): string {
  const ending = `${createHash("sha256").update(repository).digest("hex").slice(0, 8)}-${startId.slice(0, 6)}`;
  const words = repository.slice(repository.indexOf("/") + 1).replace(/[^a-z0-9]+/gu, "-");
  const name = `map-${words.slice(0, NAME_LENGTH - "map--".length - ending.length)}-${ending}`.replace(/-+/gu, "-");
  return roleForAgentName(name) === "lane" ? name : `map-${ending}`;
}

/** Why a start gave no briefed lane, in fixed words: the reply's own text can hold an error of the machine. */
function startFailure(reply: SpawnRelayReply, machine: string): StartFailure {
  if (reply.outcome === "started-not-delivered" || reply.outcome === "delivery-unconfirmed") return { code: "brief-not-sent", message: "The lane did not get its brief" };
  if (reply.outcome === "placement" && reply.status === "confirm") return { code: "offer-changed", message: "The machine's model route changed" };
  const code = reply.outcome === "refused" ? reply.code : "start-failed";
  if (code === ONBOARDING_STARTED) return { code, message: "Onboarding already started" };
  if (code === UPGRADE_NEEDED) return { code, message: `Upgrade ${PRODUCT_NAME} on ${machine}` };
  const folder = Object.values(EXPECTED_REPOSITORY_REFUSALS).find(line => "message" in reply && reply.message?.includes(line));
  if (folder !== undefined) return { code: "folder-refused", message: folder };
  if (reply.outcome === "placement" && reply.status !== "reusable") return { code: "start-unconfirmed", message: "The start was not confirmed" };
  return { code, message: "The lane did not start" };
}

/** Starts one lane per repository to draft its map, and knows how far each start came. */
export class OnboardingStarts implements OnboardingView {
  readonly #options: OnboardingStartsOptions;
  /** Repositories with a request being checked or a start being made. */
  readonly #starting = new Set<string>();
  readonly #runs = new Set<Promise<void>>();
  readonly #failures = new Map<string, StartFailure>();
  readonly #stop = new AbortController();

  public constructor(options: OnboardingStartsOptions) { this.#options = options; }

  /** Answers once the start is under way. It then runs on the host's signal, so the asking page may close. */
  public async start(asked: RepositoryOnboardingStart, isOperator: () => boolean): Promise<OnboardingStartAnswer> {
    const names = await this.#options.maps.names(asked.repository);
    if (names === undefined) return "onboarding-unavailable";
    if (this.isStarting(names)) return ONBOARDING_STARTED;
    const [repository] = names;
    const request = { ...asked, repository };
    this.#starting.add(repository);
    let run: Promise<void> | undefined;
    try {
      const check = await this.#options.maps.checkForStart(repository);
      if (check.kind === "refused") return check.code;
      const claim = { repository, newestPullRequest: check.newestPullRequest };
      if (this.#attempt(names, check.newestPullRequest) !== undefined) return ONBOARDING_STARTED;
      const firstPrompt = onboardingBrief(repository, check.invalidMap);
      if (this.#stop.signal.aborted) return "onboarding-unavailable";
      if (!isOperator()) return "signed-out";
      this.#failures.delete(repository);
      run = this.#run(request, claim, firstPrompt).finally(() => {
        this.#starting.delete(repository);
        this.#runs.delete(run!);
      });
      this.#runs.add(run);
      return "started";
    } finally {
      if (run === undefined) this.#starting.delete(repository);
    }
  }

  /** True when a claim was held. */
  public async release(asked: string): Promise<boolean> {
    const names = await this.#options.maps.names(asked) ?? [asked];
    return names.map(name => this.#options.reservations.releaseOnboardingClaim(name)).some(freed => freed > 0);
  }

  public isStarting(names: readonly string[]): boolean { return names.some(name => this.#starting.has(name)); }

  public lastFailure(repository: string): StartFailure | undefined { return this.#failures.get(repository); }

  public forgetFailures(isFormer: (repository: string) => boolean): void {
    for (const repository of this.#failures.keys()) if (isFormer(repository)) this.#failures.delete(repository);
  }

  public laneStep(names: readonly string[], newestPullRequest: number | null): string | undefined {
    const attempt = this.#attempt(names, newestPullRequest);
    if (attempt === undefined) return undefined;
    const { nodeId, pane, briefed } = attempt;
    if (!this.#options.isConnected(nodeId)) return "Machine offline";
    const agent = this.#options.roster().find(({ nodeId: machine, message }) => machine === nodeId
      && message.paneId === pane?.paneId && message.agentId === pane.terminalId);
    if (agent?.message.state === "running") return "Drafting map";
    return briefed ? "Lane waiting" : "Brief not sent";
  }

  /** A start made before a move was known holds its claim under the old name. */
  #attempt(names: readonly string[], newestPullRequest: number | null) {
    return names.map(repository => this.#options.reservations.onboardingAttempt({ repository, newestPullRequest })).find(attempt => attempt !== undefined);
  }

  /** Resolves once no start is running. */
  public async settled(): Promise<void> { await Promise.all(this.#runs); }

  public async stop(): Promise<void> {
    this.#stop.abort();
    await this.settled();
  }

  async #run(request: RepositoryOnboardingStart, claim: Readonly<{ repository: string; newestPullRequest: number | null }>, firstPrompt: string): Promise<void> {
    const { diagnostics, reservations } = this.#options;
    const startId = randomUUID();
    try {
      const reply = await this.#send(request, claim, firstPrompt, startId);
      if (reply.outcome === "started") {
        if (!reservations.confirmOnboardingBrief(startId)) diagnostics(`The brief of ${claim.repository} arrived, but that was not saved`);
        return;
      }
      this.#failures.set(claim.repository, startFailure(reply, request.machine));
      diagnostics(`Onboarding start failed for ${claim.repository}: ${JSON.stringify(reply)}`);
    } catch (error: unknown) {
      this.#failures.set(claim.repository, { code: "start-failed", message: "The lane did not start" });
      diagnostics(`Onboarding start failed for ${claim.repository}: ${String(error)}`);
    }
  }

  /** A managed start answers with an offer first. It is confirmed once; the relay answers with another offer when it changed. */
  async #send(request: RepositoryOnboardingStart, claim: Readonly<{ repository: string; newestPullRequest: number | null }>, firstPrompt: string, startId: string): Promise<SpawnRelayReply> {
    const { relay, hostNodeId } = this.#options;
    const { repository, machine, folder, ...launch } = request;
    const placement = { mode: "explicit", version: "1", nodeId: machine, startId } as const;
    const frame: ManagedRelayFrame = {
      ...launch, placement, firstPrompt,
      type: "connector.agent.spawn",
      requestId: `onboarding-${startId}`,
      name: onboardingLaneName(repository, startId),
      workingDirectory: folder,
      oneShot: false,
    };
    const host = { expectedRepository: repository, onboarding: claim };
    const first = await relay.relayForHost(hostNodeId, frame, host, this.#stop.signal);
    if (first.outcome !== "placement" || first.status !== "confirm" || first.offer?.nodeId !== machine) return first;
    return await relay.relayForHost(hostNodeId, { ...frame, placement: { ...placement, confirmation: first.offer } }, host, this.#stop.signal);
  }
}

export type OnboardingStartsOptions = Readonly<{
  maps: Pick<RepositoryMaps, "checkForStart" | "names">;
  relay: Pick<SpawnRelay, "relayForHost">;
  reservations: Pick<LaneReservations, "onboardingAttempt" | "confirmOnboardingBrief" | "releaseOnboardingClaim">;
  hostNodeId: string;
  isConnected(nodeId: string): boolean;
  roster(): readonly Readonly<{ nodeId: string; message: Pick<AgentStateMessage, "paneId" | "agentId" | "state"> }>[];
  diagnostics: (message: string) => void;
}>;
