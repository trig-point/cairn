import { watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname } from "node:path";
import { gatewayDockerEndpointSchema, type CairnConfig, type ConfigEnvironment } from "@cairn/contract/config";
import { GATEWAY_CONTAINER_NAME_CHARACTERS, REPORTED_GATEWAY_CONTAINERS, type RoleReport } from "@cairn/contract/fleet";
import { resolveHostRecordPaths } from "@cairn/contract/host-record";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { systemClock, type RelayClock } from "@cairn/model-relay";
import { systemDockerRunner, type DockerRunner } from "./docker-exec.ts";

const DOCKER_MILLISECONDS = 30_000;
const REPEAT_MILLISECONDS = 5 * 60_000;
const RUNNING_STATES = new Set(["running", "restarting", "paused"]);
/** A container's ID or name, as Docker takes it. */
const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;

type RecordedContainer = Readonly<{ id: string | undefined; name: string | undefined; dockerHost: string | undefined }>;
type Resources = readonly Readonly<{ kind?: unknown; name?: unknown; containerId?: unknown; created?: unknown }>[];

/** Cairn's own by ID only: a move renames it, and a new one can take the old name. Its owner may have replaced theirs, so the name counts too. */
function containersOf(resources: unknown, dockerHost: string | undefined): RecordedContainer[] {
  if (!Array.isArray(resources)) throw new Error("Invalid gateway install record.");
  const reference = (value: unknown) => {
    if (value !== undefined && (typeof value !== "string" || !REFERENCE.test(value))) throw new Error("Invalid gateway install record.");
    return value;
  };
  return (resources as Resources).filter(({ kind }) => kind === "container").map(({ name, containerId, created }) => {
    const id = reference(containerId);
    const named = created === true && id !== undefined ? undefined : reference(name);
    if (id === undefined && named === undefined) throw new Error("Invalid gateway install record.");
    return { id, name: named, dockerHost };
  });
}

function recordedContainers(text: string, presentHost: string | undefined): RecordedContainer[] {
  const record = JSON.parse(text) as { version?: unknown; modelGateway?: { resources?: unknown }; movedGateways?: unknown };
  if (record?.version !== 1 || record.movedGateways !== undefined && !Array.isArray(record.movedGateways)) throw new Error("Invalid gateway install record.");
  const moved = (record.movedGateways ?? []) as readonly Readonly<{ resources?: unknown; dockerHost?: unknown }>[];
  return [
    ...(record.modelGateway === undefined ? [] : containersOf(record.modelGateway.resources, presentHost)),
    ...moved.flatMap(({ resources, dockerHost }) => containersOf(resources, dockerHost === undefined ? undefined : gatewayDockerEndpointSchema.parse(dockerHost))),
  ];
}

type Options = Readonly<{
  environment: ConfigEnvironment;
  nodeId: string;
  route: NonNullable<CairnConfig["connector"]>["modelGateway"];
  onDiagnostic: (message: string) => void;
  /** Whether this machine carries the gateways now. */
  serves: () => boolean;
  docker?: (dockerHost: string | undefined) => DockerRunner;
  clock?: RelayClock;
  platform?: NodeJS.Platform;
}>;

/** Looks which recorded gateway containers run on this machine's Docker hosts. It stops and repairs nothing. */
export class GatewayLeftoverLook {
  private readonly options: Options;
  private containers: NonNullable<RoleReport["runs"]>["containers"];
  /** Whether the install record, as last read, names no gateway container. */
  private none = false;
  private turn: Promise<void> = Promise.resolve();
  private said: string | undefined;
  /** Only "looked, nothing runs" ends the repeating: after a restart Docker often starts later than the connector. */
  private again = false;
  private timer: unknown;
  private watcher: FSWatcher | undefined;
  private stopped = false;
  private localIds: ReadonlySet<string> = new Set();
  private readonly runners = new Map<string | undefined, DockerRunner>();

  public constructor(options: Options) {
    this.options = options;
  }

  public runs(): RoleReport["runs"] {
    const gateway = this.options.route?.mode === "gateway" ? true as const : undefined;
    // Absent says that this machine holds nothing of the gateways.
    if (gateway === undefined && this.none) return undefined;
    const { containers } = this;
    return { ...(gateway === undefined ? {} : { gateway }), ...(containers === undefined ? {} : { containers }) };
  }

  /** Reads the install record alone, so that the first report already tells "nothing" from "not looked". */
  public async readRecord(): Promise<void> {
    await this.recorded().catch((error: unknown) => { this.unchecked(error); });
  }

  public look(): Promise<void> {
    this.turn = this.turn.then(() => this.stopped ? undefined : this.read())
      .catch((error: unknown) => { this.unchecked(error); })
      .then(() => {
        this.again = !this.none && this.containers?.length !== 0;
        this.repeat();
      })
      .catch((error: unknown) => { this.say(`model gateway: the next look at old containers was not planned (${reasonOf(error)})`); });
    return this.turn;
  }

  private unchecked(error: unknown): void {
    this.none = false;
    this.containers = undefined;
    this.say(`model gateway: old gateway containers not checked (${reasonOf(error)})`);
  }

  /** Resolves once every look asked for so far has ended. */
  public settled(): Promise<void> {
    return this.turn;
  }

  public stop(): void {
    this.stopped = true;
    this.watcher?.close();
    this.clear();
  }

  private clear(): void {
    if (this.timer !== undefined) (this.options.clock ?? systemClock).clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** The operator may stop a found container long before anything else causes a look. */
  private repeat(): void {
    this.clear();
    if (this.stopped || !this.again) return;
    this.timer = (this.options.clock ?? systemClock).setTimeout(() => {
      this.timer = undefined;
      // A gateway that serves isn't asked again: on Windows each look opens connections into WSL.
      if (this.options.serves()) this.repeat();
      else void this.look();
    }, REPEAT_MILLISECONDS);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** A change of the operator's record is when a gateway here may have become an old one. */
  public watchRecord(): void {
    const { recordPath } = resolveHostRecordPaths(this.options.environment);
    const reportUnwatched = (error: unknown) => {
      this.options.onDiagnostic(`model gateway: the host record is not watched for old containers (${reasonOf(error)})`);
    };
    try {
      // The file is replaced whole, so its folder is what stays watched.
      this.watcher = watch(dirname(recordPath), { persistent: false }, (_event, name) => {
        if (name === null || name === basename(recordPath)) void this.look();
      });
      this.watcher.on("error", reportUnwatched);
    } catch (error: unknown) {
      reportUnwatched(error);
    }
  }

  private async recorded(): Promise<RecordedContainer[]> {
    const { environment, nodeId, route } = this.options;
    const path = resolveHostInstallPaths({ ...environment, HOME: environment.HOME ?? homedir() }, nodeId).recordPath;
    const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    const recorded = text === undefined ? [] : recordedContainers(text, route?.mode === "gateway" ? route.dockerHost : undefined);
    this.localIds = new Set(recorded.flatMap((container) => container.dockerHost === undefined && container.id !== undefined ? [container.id] : []));
    this.none = recorded.length === 0;
    if (this.none) this.containers = [];
    return recorded;
  }

  private runnerFor(dockerHost: string | undefined): DockerRunner {
    let runner = this.runners.get(dockerHost);
    if (runner === undefined) {
      runner = systemDockerRunner(this.options.platform ?? process.platform, dockerHost, dockerHost !== undefined ? undefined : {
        readContainerIds: () => Promise.resolve(this.localIds),
        onDiagnostic: this.options.onDiagnostic,
        ...(this.options.clock === undefined ? {} : { now: () => this.options.clock!.now() }),
        // Each look runs one listing; skip caching so a Docker switch never reads back as an empty list.
        cacheMilliseconds: 0,
      });
      this.runners.set(dockerHost, runner);
    }
    return runner;
  }

  private async read(): Promise<void> {
    const docker = this.options.docker ?? ((host: string | undefined) => this.runnerFor(host));
    const recorded = await this.recorded();
    if (recorded.length === 0) return;
    const running = new Set<string>();
    let silent = false;
    for (const dockerHost of new Set(recorded.map((container) => container.dockerHost))) {
      // Only an answer says that a container is gone: a killed or unreached call says nothing.
      const listed = await docker(dockerHost)(["container", "ls", "--all", "--no-trunc", "--format", "{{.ID}}\t{{.Names}}\t{{.State}}"], undefined, DOCKER_MILLISECONDS);
      if (listed.exitCode !== 0) {
        silent = true;
        continue;
      }
      for (const line of listed.stdout.split("\n")) {
        const [id, name = "", state = ""] = line.trim().split("\t");
        const known = recorded.some((container) => container.dockerHost === dockerHost && (container.id === id || container.name === name));
        if (known && RUNNING_STATES.has(state)) running.add(name.slice(0, GATEWAY_CONTAINER_NAME_CHARACTERS));
      }
    }
    // Silence says nothing: it must not read as "nothing runs".
    this.containers = silent && running.size === 0 ? undefined : [...running].slice(0, REPORTED_GATEWAY_CONTAINERS);
    if (silent) this.say("model gateway: Docker doesn't answer, old gateway containers not checked");
    else this.said = undefined;
  }

  private say(line: string): void {
    if (this.said === line) return;
    this.said = line;
    this.options.onDiagnostic(line);
  }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
