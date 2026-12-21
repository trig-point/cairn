#!/usr/bin/env node
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import { parse, parseDocument } from "yaml";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { BACKUP_GITHUB_HTTPS_ORIGIN, GITHUB_AWS_OIDC_AUDIENCE } from "../packages/contract/src/config.ts";
import { windowsInstallImage, windowsInstallPurpose as purpose } from "./aws-windows-install-lifecycle.mts";
import { windowsInstallParameterPrefix as prefix, windowsInstallRunnerDocument as documentName } from "./aws-windows-install-adapters.mts";
import { installRepository } from "./install-repository.mts";
import { confirmedAbsent, idNumber, outside, record, type Read as OutsideRead } from "./outside-read.mts";

export const repo = installRepository();
export const stack = "cairn-windows-install";
/** Stack parameters that carry the repository's numeric IDs into GitHub's immutable OIDC subject. */
export const subjectParameters = { owner: "GitHubOwnerId", repository: "GitHubRepositoryId" } as const;
const positive = /^[1-9][0-9]*$/u;
/** The host every GitHub read of the repository's IDs is pinned to. */
export const githubHost = new URL(BACKUP_GITHUB_HTTPS_ORIGIN).hostname;
const [repoOwner, repoName] = repo.split("/") as [string, string];
const mainSubject = (owner: string, name: string) => `repo:${owner}/${name}:ref:refs/heads/main`;
const oidcIssuer = "token.actions.githubusercontent.com";
const subjectKey = `${oidcIssuer}:sub`;
const audienceKey = `${oidcIssuer}:aud`;
const githubProvider = `oidc-provider/${oidcIssuer}`;
/** Stack statuses whose outputs are read; an update that rolled back still runs its previous template. */
export const usableStack = /^(?:CREATE|UPDATE|UPDATE_ROLLBACK)_COMPLETE$/u;
export const files = { template: "ci/aws-windows-install-stack.yml", runner: "ci/aws-windows-install-runner.yml" };
// Account-specific IDs stay out of the repo; only the public image the driver pins is allowed.
const identifiers = /\b\d{12}\b|\b(?:subnet|vpc|sg|lt|i|vol|snap|igw|nat|ami)-[0-9a-f]{8,}\b/gu;
const at = (value: unknown, ...path: (string | number)[]): unknown =>
  path.reduce<unknown>((node, key) => (record(node) || Array.isArray(node) ? (node as Record<string, unknown>)[key] : undefined), value);
const text = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value) : "");
const list = (value: unknown) => (Array.isArray(value) ? value : []) as unknown[];
/** IAM accepts a one-element list and its single value alike, so a policy is compared with such lists collapsed. */
const collapsed = (value: unknown): unknown => (Array.isArray(value) ? (value.length === 1 ? collapsed(value[0]) : value.map(collapsed))
  : record(value) ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, collapsed(inner)])) : value);

function statement(template: unknown, role: string, sid: string): unknown {
  return list(at(template, "Resources", role, "Properties", "Policies", 0, "PolicyDocument", "Statement")).find(entry => at(entry, "Sid") === sid);
}
const after = (value: unknown, marker: string) => text(value).split(marker)[1];

/** Lints the template structure and returns every mismatch with the driver or the runner document. */
export function stackProblems(templateText: string, runnerText: string): string[] {
  const parsed = parseDocument(templateText);
  if (parsed.errors.length || parsed.warnings.length) return ["template is not plain YAML"];
  const template: unknown = parsed.toJS();
  const problems = (templateText.match(identifiers) ?? []).filter(found => found !== windowsInstallImage.id).map(() => "template names an identifier");
  const known = new Set(["AWS::Partition", "AWS::Region", "AWS::AccountId",
    ...Object.keys(at(template, "Resources") ?? {}), ...Object.keys(at(template, "Parameters") ?? {})]);
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!record(node)) return;
    const substituted = [...text(node["Fn::Sub"]).matchAll(/\$\{([\w:]+)\}/gu)].map(found => found[1]);
    if ([node.Ref, at(node, "Fn::GetAtt", 0), ...substituted].map(text).some(name => name && !known.has(name))) problems.push("template has an unknown reference");
    Object.values(node).forEach(visit);
  };
  visit(at(template, "Resources"));
  const data = at(template, "Resources", "LaunchTemplate", "Properties", "LaunchTemplateData");
  const expected: [string, unknown, unknown][] = [
    ["pinned image", at(template, "Parameters", "ImageId", "AllowedValues"), [windowsInstallImage.id]],
    ["launch image", at(data, "ImageId"), { Ref: "ImageId" }],
    ["security group network", at(template, "Resources", "GuestSecurityGroup", "Properties", "VpcId"), { Ref: "VpcId" }],
    ["instance type", at(data, "InstanceType"), windowsInstallImage.instanceType],
    ["IMDSv2", at(data, "MetadataOptions", "HttpTokens"), "required"],
    // A Default would put an ID in the repository, so the whole parameter is compared.
    ...Object.values(subjectParameters).map((name): [string, unknown, unknown] =>
      [`${name} parameter`, at(template, "Parameters", name), { Type: "String", AllowedPattern: positive.source }]),
    ["main-only trust", at(template, "Resources", "ControllerRole", "Properties", "AssumeRolePolicyDocument", "Statement", 0, "Condition",
      "StringEquals", subjectKey), { "Fn::Sub": mainSubject(`${repoOwner}@\${${subjectParameters.owner}}`, `${repoName}@\${${subjectParameters.repository}}`) }],
    ["launch tags", at(statement(template, "ControllerRole", "LaunchTaggedInstance"), "Condition", "StringEquals", "aws:RequestTag/purpose"), purpose],
    ["terminate tags", at(statement(template, "ControllerRole", "TerminateOwned"), "Condition", "StringEquals"),
      { "aws:ResourceTag/repo": repo, "aws:ResourceTag/purpose": purpose }],
    ["command target tags", at(statement(template, "ControllerRole", "RunnerDocumentOnOwned"), "Condition", "StringEquals", "ssm:resourceTag/purpose"), purpose],
    ["runner document", after(at(statement(template, "ControllerRole", "RunnerDocument"), "Resource", "Fn::Sub"), "document/"), documentName],
    ["controller parameter prefix", after(at(statement(template, "ControllerRole", "RunnerParameter"), "Resource", "Fn::Sub"), "parameter"), `${prefix}*`],
    ["guest parameter prefix", after(at(statement(template, "GuestRole", "ReadRunnerParameter"), "Resource", "Fn::Sub"), "parameter"), `${prefix}*`],
    ["guest parameter lock", after(at(statement(template, "GuestRole", "OnlyRunnerParameters"), "NotResource", "Fn::Sub"), "parameter"), `${prefix}*`],
    ["runner document prefix", text(at(parse(runnerText), "parameters", "runnerParameter", "allowedPattern")).startsWith(`^(|${prefix}${purpose}-`), true],
    ["controller tag lock", at(statement(template, "ControllerRole", "TagLock"), "Effect"), "Deny"],
    ["guest tag lock", at(statement(template, "GuestRole", "TagLock"), "Effect"), "Deny"],
  ];
  for (const [name, actual, wanted] of expected) if (!isDeepStrictEqual(actual, wanted)) problems.push(`${name} differs from the driver`);
  return problems;
}

type Command = (program: "aws" | "gh", args: string[]) => Promise<string>;
type Read = { ok: true; value: unknown } | { ok: false; code: string };
type Status = "present" | "missing" | "unverified" | "answer";
type Row = [item: string, status: Status, detail?: string];
type Check = { read: (program: "aws" | "gh", args: string[]) => Promise<Read>; add: (...row: Row) => void };
const execute = promisify(execFile);
const system: Command = async (program, args) => (await execute(program, args, { maxBuffer: 1 << 24, windowsHide: true })).stdout;
const valueOf = (reply: Read | undefined) => (reply?.ok ? reply.value : undefined);
/** A failed read is unverified and reports only its error code. */
const verdict = (reply: Read, good: boolean, detail = ""): [Status, string] => (reply.ok ? [good ? "present" : "missing", good ? "" : detail] : ["unverified", reply.code]);

async function accountRows({ read, add }: Check) {
  const provider = await readGitHubProvider(async args => valueOf(await read("aws", args)));
  if (provider.kind === "unknown") add("GitHub sign-in provider", "unverified", "reply unreadable");
  else if (provider.kind === "absent") add("GitHub sign-in provider", "missing", "create the provider with the stack");
  else if (!provider.value) add("GitHub sign-in provider", "missing", "STS audience missing");
  else add("GitHub sign-in provider", "present");
  const organization = await read("aws", ["organizations", "describe-organization"]);
  const standalone = !organization.ok && organization.code === "AWSOrganizationsNotInUseException";
  if (organization.ok && record(at(organization.value, "Organization"))) {
    add("AWS Organization", "answer", "in an Organization: a service control policy can extend the tag lock, except to the management account and service-linked roles");
  } else if (organization.ok) add("AWS Organization", "unverified", "empty reply");
  else add("AWS Organization", standalone ? "answer" : "unverified", standalone ? "standalone account: the tag lock binds the two roles only" : organization.code);
  const diskKey = await read("aws", ["ec2", "get-ebs-default-kms-key-id"]);
  add("default disk key", ...verdict(diskKey, at(valueOf(diskKey), "KmsKeyId") === "alias/aws/ebs", "a customer key: the controller would also need KMS grants on it"));
  add("image ships aws.exe", "answer", "not readable before the first run; the user data installs it when missing");
}

export function readGitHubProvider(read: (args: string[]) => Promise<unknown>): Promise<OutsideRead<boolean>> {
  return outside(async () => {
    const entries = at(await read(["iam", "list-open-id-connect-providers"]), "OpenIDConnectProviderList");
    if (!Array.isArray(entries)) return undefined;
    const providers: unknown[] = entries;
    const arns = providers.map(entry => text(at(entry, "Arn")));
    if (arns.some(arn => !/^arn:aws:iam::\d{12}:oidc-provider\/\S+$/u.test(arn))) return undefined;
    const github = arns.filter(arn => arn.endsWith(`:${githubProvider}`));
    if (!github.length) return confirmedAbsent;
    if (github.length !== 1) return undefined;
    const ids = at(await read(["iam", "get-open-id-connect-provider", "--open-id-connect-provider-arn", github[0]!]), "ClientIDList");
    return Array.isArray(ids) && ids.every(id => typeof id === "string") ? ids.includes(GITHUB_AWS_OIDC_AUDIENCE) : undefined;
  });
}

/** The repository's numeric IDs from a `gh api repos/<repo>` reply, or the first field that is not a positive integer. */
export function repositoryIds(reply: unknown): { owner: number; repository: number } | { invalid: "id" | "owner.id" } {
  const repository = at(reply, "id"), owner = at(reply, "owner", "id");
  if (!idNumber(repository)) return { invalid: "id" };
  return idNumber(owner) ? { owner, repository } : { invalid: "owner.id" };
}

async function trustRow({ read, add }: Check, controller: string) {
  const role = /^arn:aws:iam::(\d{12}):role\/(?:[\w+=,.@-]+\/)*([\w+=,.@-]+)$/u.exec(controller);
  if (!role) return add("controller trust", "unverified", "controller role ARN unreadable");
  const described = await read("aws", ["iam", "get-role", "--role-name", role[2]!]);
  const repository = await read("gh", ["api", "--hostname", githubHost, `repos/${repo}`]);
  if (!described.ok) return add("controller trust", "unverified", described.code);
  if (!repository.ok) return add("controller trust", "unverified", repository.code);
  const ids = repositoryIds(repository.value);
  const statements = at(described.value, "Role", "AssumeRolePolicyDocument", "Statement");
  if ("invalid" in ids || !(record(statements) || Array.isArray(statements))) return add("controller trust", "unverified", "reply unreadable");
  // The checker does not evaluate IAM semantics, so it accepts only the one statement the template deploys.
  const deploys = (subject: string) => isDeepStrictEqual(collapsed(statements), { Effect: "Allow", Action: "sts:AssumeRoleWithWebIdentity",
    Principal: { Federated: `arn:aws:iam::${role[1]}:${githubProvider}` },
    Condition: { StringEquals: { [audienceKey]: GITHUB_AWS_OIDC_AUDIENCE, [subjectKey]: subject } } });
  if (deploys(mainSubject(`${repoOwner}@${ids.owner}`, `${repoName}@${ids.repository}`))) return add("controller trust", "present", "immutable subject");
  add("controller trust", "missing", deploys(mainSubject(repoOwner, repoName)) ? "trusts only the old repo:OWNER/REPO subject" : "trust policy differs from the reviewed template");
}

async function networkRow({ read, add }: Check, subnet: string | undefined) {
  if (!subnet) return add("guest network", "unverified", "pass --subnet before the stack exists");
  const subnets = await read("aws", ["ec2", "describe-subnets", "--subnet-ids", subnet]);
  let tables = await read("aws", ["ec2", "describe-route-tables", "--filters", `Name=association.subnet-id,Values=${subnet}`]);
  if (tables.ok && !list(at(tables.value, "RouteTables")).length) tables = await read("aws", ["ec2", "describe-route-tables", "--filters",
    `Name=vpc-id,Values=${text(at(valueOf(subnets), "Subnets", 0, "VpcId"))}`, "Name=association.main,Values=true"]);
  if (!subnets.ok || !tables.ok) return add("guest network", "unverified", subnets.ok ? verdict(tables, false)[1] : subnets.code);
  const route = list(at(tables.value, "RouteTables", 0, "Routes"))
    .find(entry => at(entry, "DestinationCidrBlock") === "0.0.0.0/0" && at(entry, "State") === "active");
  const publicAddress = at(subnets.value, "Subnets", 0, "MapPublicIpOnLaunch") === true;
  const gateway = text(at(route, "GatewayId")).startsWith("igw-") && publicAddress ? "internet gateway, public address" : "";
  const outbound = at(route, "NatGatewayId") ? "NAT gateway" : gateway;
  add("guest network", outbound ? "present" : "missing", outbound || `no default route out${publicAddress ? "" : " and no public address"}; VPC endpoints are not read`);
}

async function permissionRows({ read, add }: Check, controller: string) {
  const arn = (service: string, resource: string) => `arn:aws:${service}:${windowsInstallImage.region}:${controller.split(":")[4] ?? ""}:${resource}`;
  const instance = arn("ec2", "instance/i-00000000000000000");
  const context = (entries: [string, string][]) => JSON.stringify(entries.map(([key, value]) => ({ ContextKeyName: key, ContextKeyValues: [value], ContextKeyType: "string" })));
  const owned = context([["aws:ResourceTag/repo", repo], ["aws:ResourceTag/purpose", purpose], ["aws:ResourceTag/run", "1"], ["aws:ResourceTag/attempt", "1"]]);
  const cases: Record<string, [item: string, action: string, resource: string, context: string, decision: string][]> = {
    controller: [
      ["terminate an owned machine", "ec2:TerminateInstances", instance, owned, "allowed"],
      ["terminate an untagged machine", "ec2:TerminateInstances", instance, "[]", "implicitDeny"],
      ["tag at launch", "ec2:CreateTags", instance, context([["ec2:CreateAction", "RunInstances"]]), "allowed"],
      ["retag after launch", "ec2:CreateTags", instance, "[]", "explicitDeny"],
      ["remove a tag", "ec2:DeleteTags", instance, "[]", "explicitDeny"],
      ["write a runner parameter", "ssm:PutParameter", arn("ssm", `parameter${prefix}probe`), "[]", "allowed"],
      ["write another parameter", "ssm:PutParameter", arn("ssm", "parameter/probe"), "[]", "implicitDeny"],
      ["run another document", "ssm:SendCommand", arn("ssm", "document/AWS-RunPowerShellScript"), "[]", "implicitDeny"],
    ],
    guest: [
      ["read a runner parameter", "ssm:GetParameter", arn("ssm", `parameter${prefix}probe`), "[]", "allowed"],
      ["read another parameter", "ssm:GetParameter", arn("ssm", "parameter/probe"), "[]", "explicitDeny"],
      ["retag after launch", "ec2:CreateTags", instance, "[]", "explicitDeny"],
    ],
  };
  let failure: string | undefined;
  for (const [role, rows] of Object.entries(cases)) {
    const wrong: string[] = [];
    for (const [item, action, resource, entries, decision] of failure ? [] : rows) {
      const result = await read("aws", ["iam", "simulate-principal-policy", "--policy-source-arn", controller.replace(/role\/.*$/u, `role/${stack}-${role}`),
        "--action-names", action, "--resource-arns", resource, "--context-entries", entries]);
      if (!result.ok) { failure = result.code; break; }
      if (at(result.value, "EvaluationResults", 0, "EvalDecision") !== decision) wrong.push(item);
    }
    if (failure) add(`${role} permissions`, "unverified", failure);
    else add(`${role} permissions`, wrong.length ? "missing" : "present", wrong.join(", "));
  }
}

async function githubRows({ read, add }: Check, outputs: Record<string, string> | undefined, runner: string) {
  const variables = await read("gh", ["variable", "list", "--repo", repo, "--json", "name,value"]);
  const variable = new Map(list(valueOf(variables)).map(entry => [text(at(entry, "name")), text(at(entry, "value"))]));
  // Each variable must match the shape the driver accepts; the first three must also equal the stack's outputs.
  const shapes: Record<string, [output: string, shape: RegExp]> = {
    SUBNET_ID: ["SubnetId", /^subnet-[0-9a-f]+$/u], LAUNCH_TEMPLATE_ID: ["LaunchTemplateId", /^lt-[0-9a-f]+$/u],
    LAUNCH_TEMPLATE_VERSION: ["LaunchTemplateVersion", positive], RUNNER_DOCUMENT_VERSION: ["", positive], RUNNER_GROUP_ID: ["", positive], RUNNER_APP_ID: ["", positive],
  };
  const wrong = Object.entries(shapes).filter(([name, [output, shape]]) => {
    const value = variable.get(`CAIRN_AWS_WINDOWS_${name}`) ?? "";
    return !shape.test(value) || (outputs && output && value !== outputs[output]);
  }).map(([name]) => `CAIRN_AWS_WINDOWS_${name}`);
  add("repository variables", ...verdict(variables, !wrong.length, `missing, malformed or different from the stack: ${wrong.join(", ")}`));
  const secrets = await read("gh", ["secret", "list", "--repo", repo, "--json", "name"]);
  const absent = ["CAIRN_AWS_WINDOWS_INSTALL_ROLE_ARN", "CAIRN_AWS_WINDOWS_RUNNER_APP_PRIVATE_KEY"]
    .filter(name => !list(valueOf(secrets)).some(entry => at(entry, "name") === name));
  if (secrets.ok && !absent.length) add("repository secrets", "present", "values not checkable");
  else add("repository secrets", ...verdict(secrets, false, absent.join(", ")));
  const version = variable.get("CAIRN_AWS_WINDOWS_RUNNER_DOCUMENT_VERSION") ?? "";
  if (!variables.ok) return add("runner document", "unverified", variables.code);
  if (!positive.test(version)) return add("runner document", "missing", "set CAIRN_AWS_WINDOWS_RUNNER_DOCUMENT_VERSION first");
  const published = await read("aws", ["ssm", "get-document", "--name", documentName, "--document-version", version, "--document-format", "JSON"]);
  const same = runnerDocumentMatches(valueOf(published), runner);
  if (published.ok && same === undefined) return add("runner document", "unverified", "reply unreadable");
  add("runner document", ...verdict(published, same === true, "differs from ci/aws-windows-install-runner.yml"));
}

export function runnerDocumentMatches(reply: unknown, runner: string): boolean | undefined {
  try { return isDeepStrictEqual(JSON.parse(text(at(reply, "Content"))), parse(runner)); } catch { return undefined; }
}

export function reviewedTemplateMatches(reply: unknown, template: string): boolean | undefined {
  const body = at(reply, "TemplateBody");
  return typeof body === "string" && body.length > 0 ? body === template : undefined;
}

/** Read-only AWS and GitHub calls; rows carry fixed wording only, never an ID, ARN or value. */
export async function checkPrerequisites(command: Command, subnet: string | undefined, print: (line: string) => void) {
  const rows: Row[] = [];
  const started = Date.now();
  const check: Check = {
    read: async (program, args) => {
      try {
        const reply = await command(program, program === "aws" ? [...args, "--region", windowsInstallImage.region, "--output", "json", "--no-cli-pager"] : args);
        return { ok: true, value: reply.trim() ? JSON.parse(reply) as unknown : undefined };
      } catch (error) {
        const stderr = text(at(error, "stderr"));
        return { ok: false, code: /\(([\w.]+)\) when calling/u.exec(stderr)?.[1] ?? /HTTP (\d{3})/u.exec(stderr)?.[1] ?? "unreadable" };
      }
    },
    add: (...row) => {
      rows.push(row);
      print(`[${Math.round((Date.now() - started) / 1000)}s] ${row[0]}: ${row[1]}${row[2] ? ` (${row[2]})` : ""}`);
    },
  };
  const [template, runner] = await Promise.all([readFile(files.template, "utf8"), readFile(files.runner, "utf8")]);
  const problems = stackProblems(template, runner);
  check.add("template matches the driver", problems.length ? "missing" : "present", problems.join("; "));
  await accountRows(check);
  const described = await check.read("aws", ["cloudformation", "describe-stacks", "--stack-name", stack]);
  const rawStatus = text(at(valueOf(described), "Stacks", 0, "StackStatus"));
  const status = /^(?:CREATE|UPDATE|UPDATE_ROLLBACK|ROLLBACK|DELETE|IMPORT|IMPORT_ROLLBACK)_(?:COMPLETE|FAILED|IN_PROGRESS|COMPLETE_CLEANUP_IN_PROGRESS)$/u.test(rawStatus) ? rawStatus : "";
  const outputs = usableStack.test(status) ? Object.fromEntries(list(at(valueOf(described), "Stacks", 0, "Outputs"))
    .map(output => [text(at(output, "OutputKey")), text(at(output, "OutputValue"))])) : undefined;
  if (described.ok && !status) check.add("stack", "unverified", "reply unreadable");
  else if (described.ok || described.code === "ValidationError") check.add("stack", outputs ? "present" : "missing", outputs ? "" : status);
  else check.add("stack", "unverified", described.code);
  await networkRow(check, subnet ?? outputs?.SubnetId);
  if (outputs) {
    const body = await check.read("aws", ["cloudformation", "get-template", "--stack-name", stack, "--template-stage", "Original"]);
    const matches = reviewedTemplateMatches(valueOf(body), template);
    if (body.ok && matches === undefined) check.add("stack runs the reviewed template", "unverified", "reply unreadable");
    else check.add("stack runs the reviewed template", ...verdict(body, matches === true, "deployed template differs"));
    await permissionRows(check, outputs.ControllerRoleArn ?? "");
    await trustRow(check, outputs.ControllerRoleArn ?? "");
  }
  await githubRows(check, outputs, runner);
  return rows;
}

if (import.meta.main) {
  const started = process.hrtime.bigint();
  const [verb, flag, subnet, ...rest] = process.argv.slice(2);
  if (verb !== "check" || rest.length || (flag !== undefined && (flag !== "--subnet" || !subnet))) {
    console.error("usage: node ci/aws-windows-install-prereqs.mts check [--subnet <subnet id>]");
    process.exitCode = 2;
  } else {
    const rows = await checkPrerequisites(system, subnet, line => console.log(line));
    process.exitCode = rows.some(([, status]) => status === "missing" || status === "unverified") ? 1 : 0;
  }
  await emitHelperRun("aws-windows-install-prereqs.mts", started, process.exitCode, process.env);
}
