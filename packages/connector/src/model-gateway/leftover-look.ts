import { watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname } from "node:path";
import { gatewayDockerEndpointSchema, type CairnConfig, type ConfigEnvironment } from "@cairn/contract/config";
import type { RoleReport } from "@cairn/contract/fleet";
import { resolveHostRecordPaths } from "@cairn/contract/host-record";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { systemClock, type RelayClock } from "@cairn/model-relay";
import { systemDockerRunner, type DockerRunner } from "./docker-exec.ts";

const DOCKER_MILLISECONDS = 30_000;
const REPEAT_MILLISECONDS = 5 * 60_000;
const RUNNING_STATES = new Set(["running", "restarting", "paused"]);
/** A container's ID or name, as Docker takes it. */
const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;

type RecordedContainer = Readonly<{ reference: string; dockerHost: string | undefined }>;
type Resources = readonly Readonly<{ kind?: unknown; name?: unknown; containerId?: unknown }>[];

/** By ID where the record has one: a move renames a container, and a new one can take the old name. */
function containersOf(resources: unknown, dockerHost: string | undefined): RecordedContainer[] {
  if (!Array.isArray(resources)) throw new Error("Invalid gateway install record.");
  return (resources as Resources).filter(({ kind }) => kind === "container").map(({ name, containerId }) => {
    const reference = containerId ?? name;
    if (typeof reference !== "string" || !REFERENCE.test(reference)) throw new Error("Invalid gateway install record.");
    return { reference, dockerHost };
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
}>;

/** Looks which recorded gateway containers run on this machine's Docker hosts. It stops and repairs nothing. */
export class GatewayLeftoverLook {
  private readonly options: Options;
  private containers: NonNullable<RoleReport["runs"]>["containers"];
  private turn: Promise<void> = Promise.resolve();
  private said: string | undefined;
  /** Only "looked, nothing runs" ends the repeating: after a restart Docker often starts later than the connector. */
  private again = false;
  private timer: unknown;
  private watcher: FSWatcher | undefined;
  private stopped = false;

  public constructor(options: Options) {
    this.options = options;
  }

  public runs(): RoleReport["runs"] {
    const gateway = this.options.route?.mode === "gateway" ? true as const : undefined;
    const { containers } = this;
    if (gateway === undefined && containers === undefined) return undefined;
    return { ...(gateway === undefined ? {} : { gateway }), ...(containers === undefined ? {} : { containers }) };
  }

  public look(): Promise<void> {
    this.turn = this.turn.then(() => this.stopped ? undefined : this.read()).catch((error: unknown) => {
      this.containers = undefined;
      this.say(`model gateway: old gateway containers not checked (${error instanceof Error ? error.message : String(error)})`);
    }).then(() => {
      this.again = this.containers?.length !== 0;
      this.repeat();
    });
    return this.turn;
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
      this.options.onDiagnostic(`model gateway: the host record is not watched for old containers (${error instanceof Error ? error.message : String(error)})`);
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

  private async read(): Promise<void> {
    const { environment, nodeId, route, docker = (host) => systemDockerRunner(process.platform, host) } = this.options;
    const path = resolveHostInstallPaths({ ...environment, HOME: environment.HOME ?? homedir() }, nodeId).recordPath;
    const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    const recorded = text === undefined ? [] : recordedContainers(text, route?.mode === "gateway" ? route.dockerHost : undefined);
    const running = new Set<string>();
    let silent = false;
    for (const { reference, dockerHost } of recorded) {
      const run = docker(dockerHost);
      const inspected = await run(["container", "inspect", "--format", "{{.State.Status}} {{.Name}}", reference], undefined, DOCKER_MILLISECONDS);
      if (inspected.exitCode === 0) {
        const [status = "", name = ""] = inspected.stdout.trim().split(" ");
        if (RUNNING_STATES.has(status)) running.add(name.replace(/^\//u, ""));
      // A failed inspect means "no such container" only while Docker itself still answers.
      } else if ((await run(["version", "--format", "{{.Server.Version}}"], undefined, DOCKER_MILLISECONDS)).exitCode !== 0) silent = true;
    }
    // Silence says nothing: it must not read as "nothing runs".
    this.containers = silent && running.size === 0 ? undefined : [...running];
    if (silent) this.say("model gateway: Docker doesn't answer, old gateway containers not checked");
    else this.said = undefined;
  }

  private say(line: string): void {
    if (this.said === line) return;
    this.said = line;
    this.options.onDiagnostic(line);
  }
}
