import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { windowsInstallImage, windowsInstallRunnerName, type WindowsInstallLifecycleIo } from "./aws-windows-install-lifecycle.mts";
import { readPublisherListing } from "./install-watch-evidence.mts";
import { confirmedAbsent, outside, record } from "./outside-read.mts";

type Command = (program: "aws" | "gh", args: string[], signal: AbortSignal, input?: string) => Promise<string>;
type Guest = Parameters<WindowsInstallLifecycleIo["bootstrap"]["provisionOverSsm"]>[0];
type Instance = NonNullable<Awaited<ReturnType<WindowsInstallLifecycleIo["aws"]["getInstance"]>>>;
const execute = promisify(execFile);
const run: Command = async (program, args, signal, input) => {
  const running = execute(program, args, { signal, env: { ...process.env, AWS_MAX_ATTEMPTS: "1" }, windowsHide: true });
  if (input !== undefined) {
    running.child.stdin!.on("error", () => running.child.kill());
    running.child.stdin!.end(input);
  }
  return (await running).stdout;
};
export const windowsInstallRunnerDocument = "CairnWindowsInstallRunner";
export const windowsInstallParameterPrefix = "/cairn/windows-install/";
const instanceId = /^i-[a-f0-9]{17}$/u;
const instanceStates: readonly Instance["state"][] = ["pending", "running", "stopping", "stopped", "shutting-down", "terminated"];
const invalid = () => new Error("WINDOWS_ADAPTER_REPLY_INVALID");
const amiId = /^ami-[a-f0-9]+$/u;
const utcTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;
const jobStates = ["queued", "in_progress", "completed", "waiting", "requested", "pending"];
function object(value: unknown): Record<string, unknown> {
  if (!record(value)) throw invalid();
  return value;
}
function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw invalid();
  return value.map(object);
}
function match(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) throw invalid();
  return value;
}

function numberId(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw invalid();
  return value;
}

export function awsError(error: unknown, code: string, operation: string): boolean {
  if (!record(error) || typeof error.stderr !== "string" || error.code !== 254) return false;
  const message = `An error occurred (${code}) when calling the ${operation} operation:`;
  const text = error.stderr.trimStart();
  return text.startsWith(message) || text.startsWith(`aws: [ERROR]: ${message}`);
}

async function write<Value>(action: () => Promise<Value>): Promise<Value> {
  try { return await action(); } catch { throw new Error("WINDOWS_ADAPTER_WRITE_UNCONFIRMED"); }
}

function instanceRows(reply: Record<string, unknown>): Record<string, unknown>[] {
  if (Object.hasOwn(reply, "NextToken")) throw invalid();
  return rows(reply.Reservations).flatMap(reservation => rows(reservation.Instances));
}

function instanceState(row: Record<string, unknown>): Instance["state"] {
  const state = instanceStates.find(candidate => candidate === object(row.State).Name);
  if (!state) throw invalid();
  return state;
}

export function createWindowsInstallAdapters(
  { documentVersion, runnerGroupId, githubApiUrl = process.env.GITHUB_API_URL }: { documentVersion: string; runnerGroupId: number; githubApiUrl?: string },
  command: Command = run,
) {
  match(documentVersion, /^[1-9][0-9]*$/u);
  numberId(runnerGroupId);
  const callAws = async (args: string[], signal: AbortSignal, payload?: object) => {
    const base = [...args, "--region", windowsInstallImage.region, "--output", "json", "--no-cli-pager", "--no-cli-auto-prompt"];
    if (!payload) return command("aws", base, signal);
    // The CLI cannot open a socket stdin on Linux, so the payload goes through a private file.
    const folder = await mkdtemp(join(tmpdir(), "cairn-aws-"));
    try {
      const file = join(folder, "input.json");
      await writeFile(file, JSON.stringify(payload), { mode: 0o600, flag: "wx" });
      return await command("aws", [...base, "--cli-input-json", `file://${file}`], signal);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  };
  const aws = async (...args: Parameters<typeof callAws>) => object(JSON.parse(await callAws(...args)));
  const gh = async (path: string, signal: AbortSignal, payload?: object) => object(JSON.parse(await command("gh",
    ["api", path, ...(payload ? ["--method", "POST", "--input", "-"] : [])], signal, payload && JSON.stringify(payload))));
  const awsPorts: WindowsInstallLifecycleIo["aws"] = {
    listLiveIds: async (scope, signal) => {
      const filters = Object.entries(scope).map(([key, value]) => ({ Name: `tag:${key}`, Values: [value] }));
      const listed = instanceRows(await aws(["ec2", "describe-instances", "--filters", JSON.stringify(filters)], signal));
      const checked = listed.map(row => ({ id: match(row.InstanceId, instanceId), state: instanceState(row) }));
      const ids = checked.filter(row => row.state !== "terminated").map(row => row.id);
      if (new Set(ids).size !== ids.length) throw invalid();
      return ids;
    },
    getInstance: async (id, signal) => {
      const reply = await aws(["ec2", "describe-instances", "--instance-ids", match(id, instanceId)], signal).catch(error => {
        // The lifecycle reads only this error name as confirmed absent.
        if (!signal.aborted && awsError(error, "InvalidInstanceID.NotFound", "DescribeInstances"))
          throw Object.assign(new Error("INSTANCE_NOT_FOUND"), { name: "InvalidInstanceID.NotFound" });
        throw error;
      });
      const instances = instanceRows(reply);
      const row = object(instances[0]);
      const launchedAt = Date.parse(match(row.LaunchTime, /^\d{4}-\d{2}-\d{2}T/u));
      const tags = rows(row.Tags).map(tag => [match(tag.Key, /./u), match(tag.Value, /^[\s\S]*$/u)] as const);
      if (instances.length !== 1 || row.InstanceId !== id || !Number.isFinite(launchedAt)
        || new Set(tags.map(([key]) => key)).size !== tags.length) throw invalid();
      return { instanceId: id, imageId: match(row.ImageId, amiId), instanceType: match(row.InstanceType, /^[\w.]+$/u),
        state: instanceState(row), launchedAt, tags: Object.fromEntries(tags),
        ...(row.ClientToken === undefined ? {} : { clientToken: match(row.ClientToken, /^[\s\S]*$/u) }) };
    },
    launch: (request, signal) => write(async () => {
      const tags = Object.entries(request.tags).map(([Key, Value]) => ({ Key, Value }));
      const reply = await aws(["ec2", "run-instances"], signal, {
        MinCount: 1, MaxCount: 1, SubnetId: request.subnetId, ImageId: request.image.id, InstanceType: request.image.instanceType,
        LaunchTemplate: { LaunchTemplateId: request.template.id, Version: String(request.template.version) },
        ClientToken: request.clientToken, TagSpecifications: [{ ResourceType: "instance", Tags: tags }],
      });
      const instances = rows(reply.Instances);
      if (instances.length !== 1) throw invalid();
      return { instanceId: match(instances[0]?.InstanceId, instanceId) };
    }),
    terminate: (id, _tags, signal) => write(async () => {
      await aws(["ec2", "terminate-instances", "--instance-ids", match(id, instanceId)], signal);
    }),
  };

  async function guestCommand(guest: Guest, mode: "identity" | "runner", signal: AbortSignal, runnerParameter = "") {
    const instance = match(guest.instanceId, instanceId);
    const reply = await write(() => aws(["ssm", "send-command"], signal, {
      InstanceIds: [instance], DocumentName: windowsInstallRunnerDocument, DocumentVersion: documentVersion,
      TimeoutSeconds: 120, Parameters: { mode: [mode], runnerParameter: [runnerParameter] },
    }));
    const commandId = match(object(reply.Command).CommandId, /^[a-f0-9-]{36}$/u);
    for (;;) {
      const read = await outside(() => aws(["ssm", "get-command-invocation", "--command-id", commandId, "--instance-id", instance], signal),
        error => !signal.aborted && awsError(error, "InvocationDoesNotExist", "GetCommandInvocation"));
      if (read.kind === "unknown") throw new Error(read.code);
      if (read.kind === "found") {
        const invocation = read.value;
        if (invocation.CommandId !== commandId || invocation.InstanceId !== instance) throw invalid();
        if (invocation.Status === "Success") return match(invocation.StandardOutputContent, /\S/u).trim();
        if (!["Pending", "InProgress", "Delayed"].includes(String(invocation.Status))) throw invalid();
      }
      await delay(2_000, undefined, { signal });
    }
  }

  const github: WindowsInstallLifecycleIo["github"] = {
    readAttempt: async (repo, { run, attempt }, signal) => {
      const row = await gh(`repos/${repo}/actions/runs/${run}/attempts/${attempt}`, signal);
      if (String(numberId(row.id)) !== run || String(numberId(row.run_attempt)) !== attempt
        || object(row.repository).full_name !== repo || row.head_branch !== "main") throw invalid();
      return { repo, run, attempt, workflowPath: match(row.path, /^\.github\/workflows\/[\w.-]+$/u), status: match(row.status, /^\w+$/u) };
    },
    readRunner: async (repo, runnerId, signal) => {
      const row = await gh(`repos/${repo}/actions/runners/${runnerId}`, signal);
      if (numberId(row.id) !== runnerId || typeof row.busy !== "boolean") throw invalid();
      return { id: runnerId, name: match(row.name, /\S/u), labels: rows(row.labels).map(label => match(label.name, /\S/u)),
        online: match(row.status, /^(online|offline)$/u) === "online", busy: row.busy };
    },
  };

  const bootstrap: WindowsInstallLifecycleIo["bootstrap"] = {
    readGuestIdentityOverSsm: async (guest, signal) => {
      const reply = await aws(["ssm", "describe-instance-information", "--filters",
        JSON.stringify([{ Key: "InstanceIds", Values: [match(guest.instanceId, instanceId)] }])], signal);
      const nodes = rows(reply.InstanceInformationList);
      if (Object.hasOwn(reply, "NextToken") || nodes.length > 1 || (nodes.length && nodes[0]?.InstanceId !== guest.instanceId)) throw invalid();
      if (!nodes.length || match(nodes[0]?.PingStatus, /^(Online|ConnectionLost|Inactive)$/u) !== "Online") return undefined;
      const identity = object(JSON.parse(await guestCommand(guest, "identity", signal)));
      return { instanceId: match(identity.instanceId, instanceId), imageId: match(identity.imageId, amiId) };
    },
    provisionOverSsm: (guest, signal) => write(async () => {
      const name = windowsInstallRunnerName(guest.tags);
      const jit = await gh(`repos/${guest.tags.repo}/actions/runners/generate-jitconfig`, signal,
        { name, runner_group_id: runnerGroupId, labels: [name], work_folder: "_work" });
      const runner = object(jit.runner);
      if (runner.name !== name) throw invalid();
      const id = numberId(runner.id);
      const parameter = `${windowsInstallParameterPrefix}${name}-${randomUUID()}`;
      try {
        const expires = new Date(Date.now() + 60 * 60_000).toISOString();
        await aws(["ssm", "put-parameter"], signal, {
          Name: parameter, Type: "SecureString", Tier: "Advanced", Value: match(jit.encoded_jit_config, /^[A-Za-z0-9+/=]+$/u),
          Policies: JSON.stringify([{ Type: "Expiration", Version: "1.0", Attributes: { Timestamp: expires } }]),
        });
        if (await guestCommand(guest, "runner", signal, parameter) !== "RUNNER_CONFIG_READ") throw invalid();
      } finally {
        await callAws(["ssm", "delete-parameter", "--name", parameter], AbortSignal.timeout(15_000)).catch(error => {
          if (!awsError(error, "ParameterNotFound", "DeleteParameter")) throw error;
        });
      }
      return id;
    }),
  };
  function readJobPickup(repo: string, { run, attempt }: Guest["tags"], jobName: string, runnerId: number, signal: AbortSignal) {
    return outside(async () => {
      const path = new URL(`repos/${repo}/actions/runs/${run}/attempts/${attempt}/jobs`, githubApiUrl?.replace(/\/?$/u, "/"));
      const jobs = rows(object(await readPublisherListing(args => command("gh", args, signal), path, Infinity)).jobs);
      const matches = jobs.filter(job => job.name === jobName);
      if (!matches.length) return confirmedAbsent;
      const job = object(matches[0]);
      if (matches.length !== 1 || String(numberId(job.run_id)) !== run || String(numberId(job.run_attempt)) !== attempt) throw invalid();
      if (!jobStates.includes(String(job.status)) || !Number.isFinite(Date.parse(match(job.started_at, utcTime)))) throw invalid();
      const assigned = job.runner_id === null ? undefined : numberId(job.runner_id);
      return assigned === runnerId && (job.status === "in_progress" || job.status === "completed");
    });
  }
  return { aws: awsPorts, github, bootstrap, readJobPickup };
}
