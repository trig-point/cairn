#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createPrivateKey, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { BACKUP_GITHUB_HTTPS_ORIGIN, GITHUB_API_ORIGIN } from "../packages/contract/src/config.ts";
import { awsError, windowsInstallRunnerDocument as document } from "./aws-windows-install-adapters.mts";
import { windowsInstallImage } from "./aws-windows-install-lifecycle.mts";
import { checkPrerequisites, files, githubHost, readGitHubProvider, repo, repositoryIds, reviewedTemplateMatches, runnerDocumentMatches, stack, subjectParameters, usableStack }
  from "./aws-windows-install-prereqs.mts";
import { completeList, confirmedAbsent, idNumber, outside, record, type Read } from "./outside-read.mts";

type Program = "aws" | "gh";
type Command = (program: Program, args: string[], input?: string) => Promise<string>;
type Terminal = { command: Command; ask: (prompt: string) => Promise<string | undefined>; print: (line: string) => void;
  fetchApp: typeof fetch; pause?: () => Promise<void> };
type Options = { account: string; subnet?: string; keyFile?: string; refreshRole?: boolean };
type Row = Record<string, unknown>;
type Stack = { status: string; id: unknown; changedAt: unknown; outputs: Row[] | undefined };
const groupPath = "orgs/trig-point/actions/runner-groups";
const appPath = "orgs/trig-point/installations";
const workflow = repo + "/.github/workflows/install-windows.yml@refs/heads/main";
const repoName = repo.slice(repo.indexOf("/") + 1);
const stackArgs = ["--stack-name", stack];
const documentArgs = ["--name", document];
const awsFlags = ["--region", windowsInstallImage.region, "--output", "json", "--no-cli-pager", "--no-cli-auto-prompt"];
const repoArgs = ["--repo", githubHost + "/" + repo];
const nameOf = (suffix: string) => "CAIRN_AWS_WINDOWS_" + suffix;
const appIdName = nameOf("RUNNER_APP_ID");
const groupIdName = nameOf("RUNNER_GROUP_ID");
const keyName = nameOf("RUNNER_APP_PRIVATE_KEY");
const roleName = nameOf("INSTALL_ROLE_ARN");
const versionName = nameOf("RUNNER_DOCUMENT_VERSION");
const positive = /^[1-9]\d*$/u;
const accountId = /^\d{12}$/u;
const roleArn = /^arn:aws:iam::\d{12}:role\/cairn-windows-install-controller$/u;
const stackArn = /^arn:aws:cloudformation:[\w-]+:\d{12}:stack\/cairn-windows-install\/[a-f0-9-]+$/u;
const subnetId = /^subnet-[a-f0-9]+$/u;
const stackVariables = [["LaunchTemplateId", nameOf("LAUNCH_TEMPLATE_ID"), /^lt-[a-f0-9]+$/u],
  ["LaunchTemplateVersion", nameOf("LAUNCH_TEMPLATE_VERSION"), positive], ["SubnetId", nameOf("SUBNET_ID"), subnetId]] satisfies [string, string, RegExp][];
const stackParameters = { provider: "CreateGitHubOidcProvider", vpc: "VpcId", subnet: "SubnetId", ...subjectParameters } as const;
const parameter = (key: string, value: string) => "ParameterKey=" + key + ",ParameterValue=" + value;
const subjectValues = (ids?: { owner: number; repository: number }) => [
  parameter(stackParameters.owner, ids ? String(ids.owner) : '"$GITHUB_OWNER_ID"'),
  parameter(stackParameters.repository, ids ? String(ids.repository) : '"$GITHUB_REPOSITORY_ID"')];
const notApplied = "Stack update not applied. Rerun setup to update the stack.";
const settings = BACKUP_GITHUB_HTTPS_ORIGIN + "/organizations/trig-point/settings";
const appUrl = settings + "/apps";
const groupUrl = settings + "/actions/runner-groups";
class Stop extends Error {
  readonly status: number;
  constructor(message: string, status = 1) { super(message); this.status = status; }
}
const stop = (line: string): never => { throw new Stop(line); };
const declined = (): never => { throw new Stop("Stopped.", 0); };
const unlessDeclined = (error: unknown) => { if (error instanceof Stop && error.status === 0) return undefined; throw error; };
const need = (value: unknown, name: string, pattern: RegExp): string =>
  typeof value === "string" && pattern.test(value) ? value : stop("Missing or invalid " + name + ".");
function known<Value>(read: Read<Value>, name: string): Value | undefined {
  if (read.kind === "unknown") stop("Could not check " + name + ".");
  return read.kind === "found" ? read.value : undefined;
}
function verify(ok: boolean, name: string) { if (!ok) stop(name + ": change not confirmed."); }
const rows = (value: unknown): Row[] | undefined => Array.isArray(value) && value.every(record) ? value : undefined;
const absentStack = (error: unknown) => awsError(error, "ValidationError", "DescribeStacks")
  && record(error) && typeof error.stderr === "string" && error.stderr.trimEnd().endsWith("Stack with id " + stack + " does not exist");
function failureCategory(error: unknown) {
  if (awsError(error, "AlreadyExistsException", "CreateStack")) return "stack already exists";
  const stderr = record(error) && typeof error.stderr === "string" ? error.stderr : "";
  if (/\b(?:AccessDenied\w*|Unauthorized\w*|Forbidden)\b|\(HTTP (?:401|403)\)/iu.test(stderr)) return "access denied";
  if (/\b(?:Throttl\w*|RateExceeded|TooManyRequests\w*)\b|\(HTTP 429\)/iu.test(stderr)) return "throttled";
  if (/\b(?:\w*NotFound\w*|InvalidDocument)\b|\(HTTP 404\)/iu.test(stderr)) return "not found";
  return "other";
}
const execute = promisify(execFile);
const system: Command = async (program, args, input) => {
  const pending = execute(program, args, { maxBuffer: 1 << 24, windowsHide: true });
  if (input !== undefined) {
    pending.child.stdin?.on("error", () => pending.child.kill());
    pending.child.stdin?.end(input);
  }
  return (await pending).stdout;
};
function guidedTerminal({ command, ask: question, print, pause = () => delay(2000) }: Terminal) {
  const ask = async (prompt: string) => (await question(prompt))?.trim() ?? declined();
  async function running<Value>(label: string, action: () => Promise<Value>, announce = true) {
    if (announce) print(label);
    const started = Date.now();
    const progress = setInterval(() => print(label + " (" + Math.floor((Date.now() - started) / 1000) + "s)"), 2000);
    try { return await action(); } finally { clearInterval(progress); }
  }
  async function go() {
    const answer = (await ask("Type go to continue: ")).trim().toLowerCase();
    if (answer !== "go") declined();
  }
  async function approveChange(label: string, program: Program, args: string[], { input, preview = args }: { input?: string; preview?: string[] } = {}) {
    const flags = program === "aws" ? awsFlags : [];
    print((input === undefined ? "" : 'printf \'%s\' "$CAIRN_VALUE" | ') + [program, ...preview, ...flags].join(" "));
    await go();
    return () => running(label, () => command(program, [...args, ...flags], input))
      .catch(error => stop(label + " failed: " + failureCategory(error) + "."));
  }
  async function change(...args: Parameters<typeof approveChange>) { return (await approveChange(...args))(); }
  async function manual(label: string, url: string, instructions: string[]) {
    print(label);
    print(url);
    instructions.forEach(print);
    await go();
    if ((await ask("Type done when finished: ")).toLowerCase() !== "done") declined();
  }
  const aws = async (args: string[]): Promise<unknown> =>
    JSON.parse(await running("Checking AWS", () => command("aws", [...args, ...awsFlags]), false));
  const gh = (args: string[]) =>
    running("Checking GitHub", () => command("gh", [args[0]!, "--hostname", githubHost, ...args.slice(1)]), false);
  const readStack = () => outside<Stack>(async () => {
    const reply = await aws(["cloudformation", "describe-stacks", ...stackArgs]);
    const found = record(reply) && rows(reply.Stacks);
    const entry = found && found.length === 1 ? found[0] : undefined;
    if (entry?.StackName === stack && typeof entry.StackStatus === "string" && /^[A-Z_]+$/u.test(entry.StackStatus))
      return { status: entry.StackStatus, id: entry.StackId, changedAt: entry.LastUpdatedTime ?? entry.CreationTime, outputs: rows(entry.Outputs) };
    return undefined;
  }, absentStack);
  const readDocument = () => outside(async () => {
    const reply = await aws(["ssm", "describe-document", ...documentArgs]);
    if (!record(reply) || !record(reply.Document) || reply.Document.Name !== document) return undefined;
    return reply.Document;
  }, error => awsError(error, "InvalidDocument", "DescribeDocument"));
  async function repoEntry(kind: "secret" | "variable", name: string) {
    return known(await outside(async () => {
      const field = kind + "s";
      const entries = await completeList(gh, "repos/" + repo + "/actions/" + field, field,
        row => typeof row.name === "string" && /^[A-Z0-9_]+$/iu.test(row.name) ? row.name.toUpperCase() : undefined);
      const entry = entries.find(row => String(row.name).toUpperCase() === name);
      return !entry ? confirmedAbsent : kind === "secret" || typeof entry.value === "string" ? entry : undefined;
    }), name);
  }
  async function prepareSetting(kind: "secret" | "variable", name: string, input: string, replaceSecret = false) {
    const current = await repoEntry(kind, name);
    if (current && (kind === "secret" ? !replaceSecret : current.value === input)) {
      print(name + (kind === "secret" ? ": present, value not checkable." : ": present."));
      return undefined;
    }
    print((current ? "Replace " : "Set ") + name + ".");
    const write = await approveChange("Setting " + name, "gh", [kind, "set", name, ...repoArgs], { input });
    return async () => {
      await write();
      const updated = await repoEntry(kind, name);
      verify(!!updated && (kind === "secret" || updated.value === input), name);
      print(name + (kind === "secret" ? ": written, name confirmed." : ": set."));
    };
  }
  async function set(...args: Parameters<typeof prepareSetting>) {
    const apply = await prepareSetting(...args);
    await apply?.();
    return !!apply;
  }
  async function orgEntry(id: string | undefined, kind: "app" | "group") {
    const isApp = kind === "app";
    const label = isApp ? "GitHub App installation" : "runner group";
    const path = isApp ? appPath : groupPath;
    const field = isApp ? "installations" : "runner_groups";
    const read = await outside(async () => {
      const entries = await completeList(gh, path, field).catch((error: unknown) => {
        if (record(error) && typeof error.stderr === "string" && /\(HTTP (?:401|403|404)\)/u.test(error.stderr)) {
          print("GitHub sign-in lacks access to the " + label + ".");
          print("gh auth refresh -h " + githubHost + " -s admin:org");
        }
        throw error;
      });
      if (isApp && entries.some(row => !idNumber(row.app_id))) return undefined;
      const matches = entries.filter(row => String(isApp ? row.app_id : row.id) === id);
      return matches.length > 1 ? undefined : matches[0] ?? confirmedAbsent;
    });
    return known(read, label);
  }
  async function waitForStack(label: string, waiter: string, consent = false, extra: string[] = []) {
    const args = ["cloudformation", "wait", waiter, ...stackArgs, ...extra, ...awsFlags];
    print(["aws", ...args].join(" "));
    if (consent) await go();
    return running(label, () => command("aws", args)).then(() => undefined, failureCategory);
  }
  async function finishDeletion() {
    print("Wait for stack deletion.");
    const failure = await waitForStack("Waiting for stack deletion", "stack-delete-complete", true);
    if (failure) stop("Stack deletion wait failed: " + failure + ".");
    verify(!known(await readStack(), "stack deletion"), "AWS stack deletion");
  }
  async function deleteStack(id: unknown) {
    print("Delete the failed AWS stack.");
    const failedId = need(id, "StackId", stackArn);
    await change("Deleting the stack", "aws", ["cloudformation", "delete-stack", "--stack-name", failedId],
      { preview: ["cloudformation", "delete-stack", "--stack-name", '"$FAILED_STACK_ID"'] });
    const remaining = known(await readStack(), "stack deletion");
    if (remaining) {
      verify(remaining.id === id && remaining.status === "DELETE_IN_PROGRESS", "AWS stack deletion");
      await finishDeletion();
    }
    print("Stack removed.");
  }
  return { print, ask, approveChange, change, manual, aws, gh, readStack, readDocument, repoEntry, set, prepareSetting, orgEntry,
    waitForStack, deleteStack, finishDeletion, running, pause };
}
type Guide = ReturnType<typeof guidedTerminal>;
function stackOutput(deployed: Stack, key: string) {
  const matches = deployed.outputs?.filter(row => row.OutputKey === key);
  return matches?.length === 1 ? matches[0]?.OutputValue : undefined;
}
function predates(older: unknown, newer: unknown) {
  return typeof older === "string" && typeof newer === "string" && Date.parse(older) < Date.parse(newer);
}
async function readRepositoryIds(gh: Guide["gh"]) {
  const ids = repositoryIds(known(await outside(async () => JSON.parse(await gh(["api", "repos/" + repo])) as unknown), "GitHub repository"));
  return "invalid" in ids ? stop("Missing or invalid repository " + ids.invalid + ".") : ids;
}
async function updateStack(guide: Guide, stackId: unknown, ids: { owner: number; repository: number }) {
  const { print, approveChange, change, aws, readStack, waitForStack } = guide;
  const name = stack + "-update-" + Date.now();
  const nameArgs = [...stackArgs, "--change-set-name", name];
  // ImageId is left out so the reviewed template's Default, the pinned image, applies; the network and provider choice stay.
  const args = ["cloudformation", "create-change-set", ...nameArgs, "--change-set-type", "UPDATE", "--template-body", "file://" + files.template,
    "--capabilities", "CAPABILITY_NAMED_IAM", "--parameters",
    ...[stackParameters.provider, stackParameters.vpc, stackParameters.subnet].map(key => "ParameterKey=" + key + ",UsePreviousValue=true")];
  print("The deployed template differs from " + files.template + ".");
  print("Update the stack with a change set.");
  const created = await change("Creating the change set", "aws", [...args, ...subjectValues(ids)], { preview: [...args, ...subjectValues()] })
    .then(() => true, unlessDeclined);
  if (!created) stop(notApplied);
  const deleteArgs = ["cloudformation", "delete-change-set", ...nameArgs];
  // The reason comes first so a declined or failed delete cannot hide it, and a change set left behind is named.
  const discard = async (message: string): Promise<never> => {
    print(message);
    print("Delete the change set.");
    const failed = await change("Deleting the change set", "aws", deleteArgs)
      .then(() => undefined, (error: unknown) => error instanceof Stop && error.status !== 0 ? error.message : "Change set not deleted.");
    if (failed) {
      print(failed);
      print("Change set left. Delete it with: " + ["aws", ...deleteArgs, "--region", windowsInstallImage.region].join(" "));
    }
    return stop(message);
  };
  // The change set's own status decides what happens next, so a failed wait is not read.
  await waitForStack("Waiting for the change set", "change-set-create-complete", false, ["--change-set-name", name]);
  const described = await outside(async () => {
    const reply = await aws(["cloudformation", "describe-change-set", ...nameArgs]);
    return record(reply) && reply.NextToken === undefined ? reply : undefined;
  });
  if (described.kind !== "found") return discard("Could not check the stack update.");
  const { Status: status, StatusReason: reason, ExecutionStatus: execution } = described.value;
  if (status === "FAILED") return discard(typeof reason === "string" && /didn't contain changes|No updates are to be performed/u.test(reason)
    ? "Stack update has no changes." : "Stack update change set failed.");
  const word = (value: unknown): value is string => typeof value === "string" && /^[\w:]+$/u.test(value);
  const listed = rows(described.value.Changes) ?? [];
  const changes = listed.flatMap(row => {
    const resource: Row = record(row.ResourceChange) && row.Type === "Resource" ? row.ResourceChange : {};
    const { Action: action, LogicalResourceId: logical, ResourceType: type, Replacement: replacement } = resource;
    return word(action) && word(logical) && word(type) && (replacement === undefined || word(replacement)) ? [{ action, logical, type, replacement }] : [];
  });
  if (status !== "CREATE_COMPLETE" || execution !== "AVAILABLE" || !changes.length || changes.length !== listed.length)
    return discard("Could not check the stack update.");
  for (const entry of changes) print(entry.action + " " + entry.logical + " (" + entry.type + ")" + (entry.replacement ? ", replacement " + entry.replacement : "") + ".");
  // Only an Add, or a Modify that CloudFormation says replaces nothing, is applied; anything else may lose a resource.
  if (!changes.every(entry => entry.action === "Add" ? entry.replacement === undefined : entry.action === "Modify" && entry.replacement === "False")) {
    print("To recreate the stack instead, delete it and rerun setup:");
    print(["aws", "cloudformation", "delete-stack", ...stackArgs, "--region", windowsInstallImage.region].join(" "));
    return discard("Stack update may remove or replace a resource.");
  }
  print("Apply the stack update.");
  const apply = await approveChange("Updating the stack", "aws", ["cloudformation", "execute-change-set", ...nameArgs]).catch(unlessDeclined);
  if (!apply) return discard(notApplied);
  await apply().catch((error: unknown) => discard(error instanceof Error ? error.message : notApplied));
  const failure = await waitForStack("Waiting for the stack update", "stack-update-complete");
  const updated = known(await readStack(), "AWS stack");
  if (updated?.status === "UPDATE_ROLLBACK_COMPLETE") {
    print("Stack update rolled back.");
    stop("The stack still runs its previous template. Rerun setup to update it again.");
  }
  if (failure) {
    const reason = "Stack update wait failed: " + failure + ". Stack status: " + (updated?.status ?? "missing") + ".";
    if (updated?.status !== "UPDATE_ROLLBACK_FAILED") stop(reason);
    print(reason);
    print("Finish the rollback, then rerun setup:");
    stop(["aws", "cloudformation", "continue-update-rollback", ...stackArgs, "--region", windowsInstallImage.region].join(" "));
  }
  if (!updated || updated.id !== stackId || updated.status !== "UPDATE_COMPLETE") return stop("Stack update: change not confirmed.");
  return updated;
}
async function ensureStack(guide: Guide, selectedSubnet: string | undefined, requirePresent: (name: string) => void) {
  const { print, change, aws, gh, readStack, deleteStack, finishDeletion, waitForStack } = guide;
  let deployed = known(await readStack(), "AWS stack");
  const initialRole = deployed && stackOutput(deployed, "ControllerRoleArn");
  if (deployed?.status === "DELETE_IN_PROGRESS") {
    await finishDeletion();
    deployed = undefined;
  }
  const provider = async () => {
    const result = known(await readGitHubProvider(aws), "GitHub sign-in provider");
    if (result === false) stop("GitHub sign-in provider lacks the STS audience.");
    return result;
  };
  const create = !deployed || deployed.status === "ROLLBACK_COMPLETE";
  let retried = false;
  let ids: { owner: number; repository: number } | undefined;
  while (!deployed || deployed.status === "ROLLBACK_COMPLETE") {
    if (deployed) print("Stack is in ROLLBACK_COMPLETE.");
    const subnet = need(selectedSubnet, "--subnet", subnetId);
    requirePresent("guest network");
    const vpc = known(await outside(async () => {
      const reply = await aws(["ec2", "describe-subnets", "--subnet-ids", subnet]);
      const subnets = record(reply) && rows(reply.Subnets);
      return subnets && subnets.length === 1 && subnets[0]?.SubnetId === subnet ? subnets[0].VpcId : undefined;
    }), "subnet");
    const network = need(vpc, "VpcId", /^vpc-[a-f0-9]+$/u);
    const existingProvider = await provider();
    ids ??= await readRepositoryIds(gh);
    if (deployed) { await deleteStack(deployed.id); retried = true; }
    const args = ["cloudformation", "create-stack", ...stackArgs, "--template-body", "file://" + files.template, "--capabilities",
      "CAPABILITY_NAMED_IAM", "--parameters", parameter(stackParameters.provider, String(existingProvider === undefined))];
    print("Create the Windows Install stack.");
    const response = await change("Creating the stack", "aws", [...args, parameter(stackParameters.vpc, network), parameter(stackParameters.subnet, subnet),
      ...subjectValues(ids)], { preview: [...args, parameter(stackParameters.vpc, '"$VPC_ID"'), parameter(stackParameters.subnet, '"$SUBNET_ID"'), ...subjectValues()] });
    const created = known(await outside(() => {
      const reply: unknown = JSON.parse(response);
      return Promise.resolve(record(reply) && typeof reply.StackId === "string" && stackArn.test(reply.StackId) ? reply.StackId : undefined);
    }), "created stack ID");
    const failure = await waitForStack("Waiting for stack creation", "stack-create-complete");
    deployed = known(await readStack(), "AWS stack");
    verify(!!deployed && deployed.id === created, "Created stack");
    if (deployed?.status === "ROLLBACK_COMPLETE" && !retried) continue;
    if (deployed?.status === "ROLLBACK_COMPLETE") stop("Stack is in ROLLBACK_COMPLETE.");
    if (failure) stop("Stack creation wait failed: " + failure + ".");
  }
  if (!usableStack.test(deployed.status)) stop("Stack is unavailable for setup.");
  // Every precondition is checked before the first update write; the update keeps the subnet, so the answers stay the same.
  if (selectedSubnet && selectedSubnet !== stackOutput(deployed, "SubnetId")) stop("The stack uses a different subnet.");
  if (!create) requirePresent("guest network");
  verify(await provider() === true, "GitHub sign-in provider");
  const template = await readFile(files.template, "utf8");
  const reviewed = async () => known(await outside(() => aws(["cloudformation", "get-template", ...stackArgs, "--template-stage", "Original"])
    .then(reply => reviewedTemplateMatches(reply, template))), "deployed template");
  if (await reviewed() === false) {
    deployed = await updateStack(guide, deployed.id, ids ?? await readRepositoryIds(gh));
    verify(await reviewed() === true, "Reviewed template");
  }
  const role = need(stackOutput(deployed, "ControllerRoleArn"), "ControllerRoleArn", roleArn);
  const values = stackVariables.map(([key, name, shape]) => [name, need(stackOutput(deployed, key), key, shape)] as const);
  print("AWS stack: present.");
  return { role, values, newStack: create || role !== initialRole, stackId: deployed.id };
}

async function ensureDocument({ print, change, aws, readDocument, running, pause }: Guide) {
  const runner = await readFile(files.runner, "utf8");
  let published = known(await readDocument(), "runner document");
  if (!published) {
    print("Publish the Windows runner document.");
    await change("Publishing the runner document", "aws", ["ssm", "create-document", ...documentArgs,
      "--document-type", "Command", "--document-format", "YAML", "--content", "file://" + files.runner]);
    published = known(await readDocument(), "runner document");
    verify(!!published, "Runner document");
  }
  if (published?.Status === "Creating" || published?.Status === "Updating") {
    published = await running("Waiting for runner document", async () => {
      for (let attempt = 0; attempt < 15; attempt++) {
        await pause();
        const next = known(await readDocument(), "runner document");
        if (next?.Status !== "Creating" && next?.Status !== "Updating") return next;
        published = next;
      }
      return published;
    });
  }
  const status = published?.Status;
  if (status !== "Active") stop(typeof status === "string" && /^(?:Creating|Updating|Deleting|Failed)$/u.test(status)
    ? "Runner document status: " + status + "." : "Could not check runner document status.");
  const version = need(published?.DocumentVersion, "DocumentVersion", positive);
  const matches = known(await outside(async () => runnerDocumentMatches(await aws(["ssm", "get-document", ...documentArgs,
    "--document-version", version, "--document-format", "JSON"]), runner)), "runner document content");
  if (!matches) stop("Runner document content differs.");
  print("Runner document: present.");
  return version;
}

async function checkAppScope({ gh, ask, print }: Guide, appId: string, installation: Row) {
  const slug = installation.app_slug;
  const ownership = await outside(async () => {
    if (typeof slug !== "string" || !/^[a-z0-9-]+$/u.test(slug)) return undefined;
    const app: unknown = JSON.parse(await gh(["api", "apps/" + slug]));
    return record(app) && idNumber(app.id) && record(app.owner) && typeof app.owner.login === "string"
      ? String(app.id) === appId && app.owner.login === "trig-point" : undefined;
  });
  if (ownership.kind === "found") verify(ownership.value, "GitHub App ownership");
  const scope = await outside(() => completeList(gh, "user/installations/" + String(installation.id) + "/repositories", "repositories"));
  const membership = await outside(async () => {
    const row: unknown = JSON.parse(await gh(["api", "user/memberships/orgs/trig-point"]));
    return record(row) ? row.state === "active" && row.role === "admin" : undefined;
  });
  if (scope.kind === "found") {
    const names = scope.value.map(row => row.full_name);
    if (names.some(name => typeof name === "string" && name !== repo)) stop("GitHub App has access to another repository.");
    if (membership.kind === "found" && membership.value && names.every(name => typeof name === "string")) {
      verify(names.length === 1 && names[0] === repo, "GitHub App repository access");
      if (ownership.kind === "found") {
        print("Required App permissions are present.");
        print("Only " + repoName + " is selected.");
        return;
      }
    }
  }
  print("Check the App owner and selected repositories.");
  print(appUrl);
  print(settings + "/installations");
  print("Confirm trig-point owns the App.");
  print("Confirm only " + repoName + " is selected.");
  if ((await ask("Type confirm to continue: ")).toLowerCase() !== "confirm") declined();
  print("GitHub App scope: confirmed by you.");
}

async function setupAppKey(guide: Guide, fetchApp: typeof fetch, appId: string, keyFile: string | undefined) {
  const { ask, prepareSetting, repoEntry } = guide;
  const current = await repoEntry("variable", appIdName);
  const stored = await repoEntry("secret", keyName);
  const idChanged = current?.value !== appId;
  const keyPredatesId = predates(stored?.updated_at, current?.updated_at);
  if (!idChanged && stored && !keyFile && !keyPredatesId) {
    guide.print(keyName + ": present, value not checkable.");
    return false;
  }
  const path = keyFile ?? await ask("Private key file: ");
  if (!path.trim()) stop("Missing private key file.");
  const key = await readFile(path, "utf8").catch(() => stop("Could not read the private key file."));
  const parsed = await outside(() => Promise.resolve(createPrivateKey(key)));
  if (parsed.kind !== "found" || parsed.value.asymmetricKeyType !== "rsa") return stop("Use an RSA GitHub App private key.");
  const privateKey = parsed.value;
  const authenticatedId = known(await outside(async () => {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const claims = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({ iss: appId, iat: now - 60, exp: now + 60 });
    const jwt = claims + "." + sign("RSA-SHA256", Buffer.from(claims), privateKey).toString("base64url");
    const app = await guide.running("Checking the App key", () => authenticatedApp(fetchApp, jwt));
    return record(app) && idNumber(app.id) ? String(app.id) : undefined;
  }), "GitHub App key");
  if (authenticatedId !== appId) stop("GitHub App key does not match the selected App.");
  const applyId = await prepareSetting("variable", appIdName, appId);
  const applyKey = await prepareSetting("secret", keyName, key, true);
  verify(!!applyKey, "GitHub App key write");
  verify((await repoEntry("variable", appIdName))?.value === current?.value, "GitHub App ID changed during approval");
  await applyId?.();
  await applyKey?.();
  verify((await repoEntry("variable", appIdName))?.value === appId, "GitHub App ID");
  return true;
}

async function setup(guide: Guide, terminal: Terminal, options: Options) {
  const { print, ask, manual, gh, repoEntry, set, orgEntry, running } = guide;
  const expected = need(options.account, "--account", accountId);
  const actual = known(await outside(async () => {
    const reply = await guide.aws(["sts", "get-caller-identity"]);
    return record(reply) && typeof reply.Account === "string" && accountId.test(reply.Account) ? reply.Account : undefined;
  }), "AWS account");
  if (actual !== expected) stop("AWS account does not match --account");
  const checker: Command = async (program, args) => {
    try {
      return await terminal.command(program, program === "aws" ? [...args, "--no-cli-auto-prompt"]
        : args.map((arg, index) => args[index - 1] === "--repo" ? repoArgs[1]! : arg));
    } catch (error) {
      if (absentStack(error) || awsError(error, "AWSOrganizationsNotInUseException", "DescribeOrganization")) throw error;
      throw new Error("Read failed");
    }
  };
  const check = (subnet?: string) => running("Checking prerequisites", () => checkPrerequisites(checker, subnet, print));
  const initial = new Map((await check(options.subnet)).map(([name, status]) => [name, status]));
  const requirePresent = (name: string) => {
    const status = initial.get(name);
    if (!status || status === "unverified") stop("Could not check " + name + ".");
    if (status !== "present") stop(name + ": fix the prerequisite first.");
  };
  requirePresent("template matches the driver");
  requirePresent("default disk key");
  const { role, values, newStack, stackId } = await ensureStack(guide, options.subnet, requirePresent);
  const version = await ensureDocument(guide);
  const activeStack = known(await guide.readStack(), "controller role");
  if (!activeStack || activeStack.id !== stackId || !usableStack.test(activeStack.status)) return stop("AWS stack changed during setup.");
  const currentRole = need(stackOutput(activeStack, "ControllerRoleArn"), "ControllerRoleArn", roleArn);
  const oldRole = await repoEntry("secret", roleName);
  const roleWritten = await set("secret", roleName, currentRole,
    newStack || options.refreshRole === true || currentRole !== role || predates(oldRole?.updated_at, activeStack.changedAt));
  for (const [name, value] of values) await set("variable", name, value);
  await set("variable", versionName, version);

  const choose = async (name: string, kind: "app" | "group", label: string, url: string, instructions: string[]) => {
    const current = (await repoEntry("variable", name))?.value;
    if (typeof current === "string" && positive.test(current)) {
      const entry = await orgEntry(current, kind);
      if (entry) return { id: current, entry };
    } else await orgEntry(undefined, kind);
    await manual(label, url, instructions);
    const id = need((await ask(kind === "app" ? "App ID: " : "Runner group ID: ")).trim(), name, positive);
    return { id, entry: await orgEntry(id, kind) };
  };
  const app = await choose(appIdName, "app", "Create or find the Windows Install GitHub App.", appUrl,
    ["Set Administration to write and Actions to read.", "Install it on " + repoName + " only and save a private key locally.", settings + "/installations"]);
  const permissions = app.entry?.permissions;
  verify(!!app.entry && record(app.entry.account) && app.entry.account.login === "trig-point"
    && app.entry.repository_selection === "selected" && app.entry.suspended_at === null
    && record(permissions) && permissions.administration === "write" && permissions.actions === "read", "GitHub App installation");
  if (!app.entry) return stop("GitHub App installation is missing.");
  await checkAppScope(guide, app.id, app.entry);
  const keyWritten = await setupAppKey(guide, terminal.fetchApp, app.id, options.keyFile);
  const group = await choose(groupIdName, "group", "Create or find the Windows Install runner group.", groupUrl,
    ["Give " + repoName + " access to the group.", "Allow only " + workflow + "."]);
  verify(!!group.entry && group.entry.visibility === "selected" && group.entry.restricted_to_workflows === true
    && Array.isArray(group.entry.selected_workflows) && group.entry.selected_workflows.length === 1
    && group.entry.selected_workflows[0] === workflow, "Runner group workflow access");
  const repositories = known(await outside(() => completeList(gh, groupPath + "/" + group.id + "/repositories", "repositories")), "runner group repositories");
  verify(repositories?.length === 1 && repositories[0]?.full_name === repo, "Runner group repository access");
  await set("variable", groupIdName, group.id);
  const final = await check();
  const uncheckable = [!roleWritten && roleName, !keyWritten && keyName].filter(Boolean);
  const latest = known(await guide.readStack(), "controller role");
  if (!latest || latest.id !== stackId || stackOutput(latest, "ControllerRoleArn") !== currentRole) return stop("Controller role changed during setup.");
  const ready = !uncheckable.length && final.length > 0 && final.every(([, status]) => status === "present" || status === "answer");
  print("Runner registration still needs a live check.");
  print(uncheckable.length ? "Secret values not checkable: " + uncheckable.join(", ") + "." : ready ? "Route prerequisites ready." : "Route not ready.");
  return ready ? 0 : 1;
}

export function setupPrompt(input: Readable, write: (text: string) => void) {
  const terminal = createInterface({ input, terminal: true });
  let closed = false;
  let pending: AbortController | undefined;
  terminal.once("close", () => { closed = true; pending?.abort(); });
  const ask = async (prompt: string) => {
    if (closed) return undefined;
    write(prompt);
    pending = new AbortController();
    try { return await terminal.question("", { signal: pending.signal }); }
    catch (error) { if (!closed) throw error; return undefined; }
    finally { pending = undefined; write("\n"); }
  };
  return { ask, close: () => terminal.close() };
}
export async function runGuidedSetup(terminal: Terminal, options: Options) {
  const guide = guidedTerminal(terminal);
  try { return await setup(guide, terminal, options); }
  catch (error) {
    terminal.print(error instanceof Stop ? error.message : "Could not finish setup.");
    return error instanceof Stop ? error.status : 1;
  }
}

async function authenticatedApp(fetchApp: typeof fetch, jwt: string): Promise<unknown> {
  const response = await fetchApp(new URL("/app", GITHUB_API_ORIGIN), {
    method: "GET", headers: { Authorization: "Bearer " + jwt, Accept: "application/vnd.github+json" }, redirect: "error",
  });
  if (!response.ok) return undefined;
  return response.json();
}

if (import.meta.main) {
  const started = process.hrtime.bigint();
  const usage = "Usage: node ci/aws-windows-install-setup.mts --account ID [--subnet ID] [--key-file PATH] [--refresh-role]\nSetup only.";
  try {
    const { values } = parseArgs({ options: { account: { type: "string" }, subnet: { type: "string" }, "key-file": { type: "string" },
      "refresh-role": { type: "boolean" }, help: { type: "boolean" } } });
    if (values.help) throw new Stop(usage, 0);
    if (!process.stdin.isTTY) declined();
    if (!process.stdout.isTTY) throw new Stop("Open this script in a terminal.", 2);
    if (values.subnet !== undefined) need(values.subnet, "--subnet", subnetId);
    if (process.env.NODE_DEBUG) throw new Stop("Unset NODE_DEBUG before setup.", 2);
    const { ask, close } = setupPrompt(process.stdin, text => process.stdout.write(text));
    try {
      process.exitCode = await runGuidedSetup({ command: system, ask, fetchApp: fetch, print: line => console.log(line) },
        { account: need(values.account, "--account", accountId), ...(values.subnet && { subnet: values.subnet }), ...(values["key-file"] && { keyFile: values["key-file"] }),
          refreshRole: values["refresh-role"] === true });
    } finally { close(); }
  } catch (error) {
    process.exitCode = error instanceof Stop ? error.status : 2;
    (process.exitCode === 0 ? console.log : console.error)(error instanceof Stop ? error.message : usage);
  }
  await emitHelperRun("aws-windows-install-setup.mts", started, Number(process.exitCode ?? 0), process.env);
}
