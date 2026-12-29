import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { MODEL_GATEWAY_IMAGES, managedGatewayKeyOwner } from "@cairn/contract/fleet";
import type { RelayClock } from "@cairn/model-relay";
import type { KeyAcceptanceProbes } from "../../src/model-gateway/acceptance.ts";
import type { DockerRun, DockerRunner } from "../../src/model-gateway/docker-exec.ts";

export type CapturedExchange = Readonly<{ argv: readonly string[]; input?: string; exitCode: number; stdout: string }>;

/** Recorded by `smoke/gateway-keys.mts --capture` against the pinned images, with fixture keys only. */
export const capturedBalancers = JSON.parse(
  readFileSync(new URL("../fixtures/gateway-balancer-exchanges.json", import.meta.url), "utf8"),
) as Readonly<{ images: { claude: { reference: string; repoDigest: string } }; exchanges: readonly CapturedExchange[] }>;

export const PREVIOUS_TEAMCLAUDE_IMAGE = capturedBalancers.images.claude;
type ImageInspect = Readonly<{ Id: string; RepoTags: readonly [string, ...string[]]; RepoDigests: readonly [string, ...string[]] }>;
function readImageInspect(version: string): ImageInspect {
  return JSON.parse(readFileSync(new URL(`../fixtures/teamclaude-${version}-image-inspect.json`, import.meta.url), "utf8")) as ImageInspect;
}
export const teamClaudeImageInspect = readImageInspect("1.1.37");
export const earlierTeamClaudeImageInspect = readImageInspect("1.1.32");

export function fingerprintOf(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function capturedInspect(kind: "container" | "image", reference: string): string {
  const found = capturedBalancers.exchanges.find((exchange) => exchange.argv[0] === kind
    && exchange.stdout.includes(reference));
  if (found === undefined) throw new Error(`the capture holds no ${kind} inspect for ${reference}`);
  return found.stdout;
}

export type FakeCodexRow = { name: string; key: string; active: boolean };
export type FakeTeamClaudeEntry = Readonly<{ name: string; key: string }>;

export class FakeBalancers {
  public readonly codexRows: FakeCodexRow[] = [];
  public codexAuth = false;
  public readonly teamClaude: FakeTeamClaudeEntry[] = [];
  public teamClaudeApiKey: string | undefined;
  /** When set, TeamClaude's reload fails, so its listing is unavailable and its writes are refused. */
  public teamClaudeDown = false;
  public readonly calls: Array<Readonly<{ argv: readonly string[]; input: string | undefined; timeoutMilliseconds: number }>> = [];
  public containerInspect: Record<"claude" | "codex", string>;
  public imageInspect: Record<"claude" | "codex", string>;
  public scriptReply: Partial<Record<"claude" | "codex", string>> = {};
  /** Probes a balancer must fail before it accepts a new key, standing in for codex-lb's cache poll. */
  public convergenceProbes = 0;
  readonly #names: Readonly<Record<"claude" | "codex", string>>;
  #probesSinceAdd = 0;

  public constructor(names: Readonly<Record<"claude" | "codex", string>>) {
    this.#names = names;
    this.containerInspect = {
      claude: ["a".repeat(64), true, teamClaudeImageInspect.RepoTags[0], teamClaudeImageInspect.Id].map((field) => JSON.stringify(field)).join(" ") + "\n",
      codex: capturedInspect("container", MODEL_GATEWAY_IMAGES.codex.reference),
    };
    this.imageInspect = {
      claude: JSON.stringify(teamClaudeImageInspect.RepoDigests) + "\n",
      codex: capturedInspect("image", MODEL_GATEWAY_IMAGES.codex.repoDigest),
    };
  }

  /** The id the balancer's inspect line names; replacing that line swaps the container under its name. */
  public containerId(balancer: "claude" | "codex"): string {
    return JSON.parse(this.containerInspect[balancer].split(" ")[0] ?? "\"\"") as string;
  }

  public readonly docker: DockerRunner = async (argumentsList, input, timeoutMilliseconds) => {
    this.calls.push({ argv: [...argumentsList], input, timeoutMilliseconds });
    return await Promise.resolve(this.#answer(argumentsList, input));
  };

  public readonly probes: KeyAcceptanceProbes = {
    claude: async (_port, key) => await Promise.resolve(this.#converged() && this.teamClaudeAccepts(key)),
    codex: async (_port, key) => await Promise.resolve(this.#converged() && this.codexAccepts(key)),
  };

  public teamClaudeAccepts(key: string): boolean {
    return this.teamClaude.some((entry) => entry.key === key);
  }

  public codexAccepts(key: string): boolean {
    return this.codexAuth && this.codexRows.some((row) => row.key === key && row.active);
  }

  /** Cairn's key names in TeamClaude and codex-lb, in their stored order. */
  public names(): Readonly<{ claude: readonly string[]; codex: readonly string[] }> {
    return { claude: this.teamClaude.map((entry) => entry.name), codex: this.codexRows.map((row) => row.name) };
  }

  #converged(): boolean {
    this.#probesSinceAdd += 1;
    return this.#probesSinceAdd > this.convergenceProbes;
  }

  #answer(argumentsList: readonly string[], input: string | undefined): DockerRun {
    const [verb, sub] = argumentsList;
    const target = argumentsList.at(-1) ?? "";
    if (verb === "container" && sub === "inspect") {
      const balancer = target === this.#names.claude ? "claude" : target === this.#names.codex ? "codex" : undefined;
      return balancer === undefined ? { exitCode: 1, stdout: "" } : { exitCode: 0, stdout: this.containerInspect[balancer] };
    }
    if (verb === "image" && sub === "inspect") {
      const balancer = this.containerInspect.claude.includes(target) ? "claude" : "codex";
      return { exitCode: 0, stdout: this.imageInspect[balancer] };
    }
    // An exec reaches a balancer only by the id its current inspect line names, as Docker resolves ids.
    if (verb === "exec" && argumentsList.includes(this.containerId("codex"))) return this.#codexLb(parseInput(input, "python"));
    if (verb === "exec" && argumentsList.includes(this.containerId("claude"))) return this.#teamClaude(parseInput(input, "node"));
    return { exitCode: 1, stdout: "" };
  }

  #codexLb(input: Readonly<Record<string, unknown>>): DockerRun {
    if (this.scriptReply.codex !== undefined) return { exitCode: 0, stdout: this.scriptReply.codex };
    const reply = (value: unknown): DockerRun => ({ exitCode: 0, stdout: JSON.stringify(value) });
    if (input["op"] === "list") {
      return reply({ entries: this.codexRows.filter((row) => certified(row.name, row.key)).map((row) => ({
        name: row.name, fingerprint: fingerprintOf(row.key), accepted: this.codexAuth && row.active,
      })), ...(input["others"] ? { ...handMade(this.codexRows), keyless: !this.codexAuth } : {}) });
    }
    if (input["op"] === "add") {
      const name = String(input["name"]);
      const key = String(input["key"]);
      if (!certified(name, key)) return reply({ refused: "gateway-container-mismatch" });
      const named = this.codexRows.filter((row) => row.name === name);
      if (named.some((row) => row.key !== key)) return reply({ refused: "gateway-key-name-taken" });
      this.#probesSinceAdd = 0;
      if (named.length === 0) this.codexRows.push({ name, key, active: true });
      this.codexAuth = true;
      return reply({ done: true });
    }
    const doomed = new Set(input["names"] as readonly string[]);
    this.codexRows.splice(0, this.codexRows.length, ...this.codexRows.filter((row) => !doomed.has(row.name) || !certified(row.name, row.key)));
    return reply({ done: true });
  }

  #teamClaude(input: Readonly<Record<string, unknown>>): DockerRun {
    if (this.scriptReply.claude !== undefined) return { exitCode: 0, stdout: this.scriptReply.claude };
    const reply = (value: unknown): DockerRun => ({ exitCode: 0, stdout: JSON.stringify(value) });
    if (input["op"] === "retain") return reply({ entries: this.teamClaude.filter((entry) => certified(entry.name, entry.key)) });
    if (input["op"] === "list") {
      if (this.teamClaudeDown) return reply({ unavailable: true });
      return reply({ entries: this.teamClaude.filter((entry) => certified(entry.name, entry.key)).map((entry) => ({ name: entry.name, fingerprint: fingerprintOf(entry.key) })),
        ...(input["others"] ? handMade(this.teamClaude.filter((entry) => !entry.name.startsWith(String(input["placeholderPrefix"])))) : {}) });
    }
    if (input["op"] === "add") {
      const name = String(input["name"]);
      const key = String(input["key"]);
      const named = this.teamClaude.filter((entry) => entry.name === name);
      if (named.some((entry) => entry.key !== key)) return reply({ refused: "gateway-key-name-taken" });
      this.#probesSinceAdd = 0;
      if (named.length === 0) this.teamClaude.push({ name, key });
    } else {
      const doomed = new Set(input["names"] as readonly string[]);
      const kept = this.teamClaude.filter((entry) => !doomed.has(entry.name) || !certified(entry.name, entry.key));
      if (this.teamClaudeApiKey === undefined && kept.length === 0) {
        const key = `cairn-placeholder-${randomBytes(24).toString("hex")}`;
        kept.push({ name: `${String(input["placeholderPrefix"])}${fingerprintOf(key).slice(0, 12)}`, key });
      }
      this.teamClaude.splice(0, this.teamClaude.length, ...kept);
    }
    return this.teamClaudeDown ? reply({ refused: "gateway-container-unreachable" }) : reply({ done: true });
  }
}

function handMade(entries: readonly Readonly<{ name: string; key: string }>[]) {
  return { others: entries.filter((entry) => !certified(entry.name, entry.key)).map((entry) => entry.name), unnamed: 0 };
}

function certified(name: string, key: string): boolean {
  return managedGatewayKeyOwner(name, fingerprintOf(key)) !== undefined;
}

/** Reads the INPUT header a script is sent with; the body after it is the script itself. */
export function parseInput(input: string | undefined, language: "python" | "node"): Readonly<Record<string, unknown>> {
  const header = input?.split("\n").find((line) => line.includes("INPUT")) ?? "";
  const json = language === "python"
    ? JSON.parse(header.slice(header.indexOf("(") + 1, header.lastIndexOf(")"))) as string
    : header.slice(header.indexOf("=") + 1, header.lastIndexOf(";"));
  return JSON.parse(json) as Readonly<Record<string, unknown>>;
}

/** A clock the test steps; nothing waits on real time. */
export class SteppedClock implements RelayClock {
  #now = 0;
  readonly #timers = new Map<number, Readonly<{ at: number; callback: () => void }>>();
  #nextId = 1;

  public now(): number {
    return this.#now;
  }

  /** Moves the clock without firing anything, as time spent inside a slow call would. */
  public advance(milliseconds: number): void {
    this.#now += milliseconds;
  }

  public setTimeout(callback: () => void, delayMilliseconds: number): unknown {
    const id = this.#nextId;
    this.#nextId += 1;
    this.#timers.set(id, { at: this.#now + delayMilliseconds, callback });
    return id;
  }

  public clearTimeout(timer: unknown): void {
    this.#timers.delete(timer as number);
  }

  public get pendingTimers(): number {
    return this.#timers.size;
  }

  /** Moves to the earliest timer and fires it; false when none is armed. */
  public fireNext(): boolean {
    const next = [...this.#timers.entries()].sort((left, right) => left[1].at - right[1].at)[0];
    if (next === undefined) return false;
    this.#timers.delete(next[0]);
    this.#now = Math.max(this.#now, next[1].at);
    next[1].callback();
    return true;
  }
}

/** Drives `work` to completion, firing the stepped clock's timers whenever it is blocked on one. */
export async function settleWith<TValue>(clock: SteppedClock, work: Promise<TValue>): Promise<TValue> {
  let settled = false;
  const result = work.finally(() => {
    settled = true;
  });
  for (;;) {
    await new Promise<void>((turn) => setImmediate(turn));
    if (settled) return await result;
    if (!clock.fireNext()) {
      await new Promise<void>((turn) => setImmediate(turn));
      if (settled) return await result;
    }
  }
}
