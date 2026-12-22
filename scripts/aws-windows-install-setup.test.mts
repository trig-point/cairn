import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import { runGuidedSetup, setupPrompt } from "../ci/aws-windows-install-setup.mts";
import { GITHUB_API_ORIGIN, GITHUB_AWS_OIDC_AUDIENCE } from "../packages/contract/src/config.ts";
const account = "1234".repeat(3);
const stack = "cairn-windows-install", document = "CairnWindowsInstallRunner", repo = "trig-point/cairn-install-ops";
const subnet = "subnet-abcd1234", vpc = "vpc-abcd1234";
const prefix = "CAIRN_AWS_WINDOWS_";
const role = prefix + "INSTALL_ROLE_ARN", key = prefix + "RUNNER_APP_PRIVATE_KEY";
const launch = prefix + "LAUNCH_TEMPLATE_ID", version = prefix + "LAUNCH_TEMPLATE_VERSION", network = prefix + "SUBNET_ID";
const documentVersion = prefix + "RUNNER_DOCUMENT_VERSION", app = prefix + "RUNNER_APP_ID", group = prefix + "RUNNER_GROUP_ID";
const outputArn = "arn:aws:iam::" + account + ":role/" + stack + "-controller";
const stackId = "arn:aws:cloudformation:us-east-1:" + account + ":stack/" + stack + "/abcd1234";
const output = { ControllerRoleArn: outputArn, LaunchTemplateId: "lt-abcd1234", LaunchTemplateVersion: "3", SubnetId: subnet };
const template = await readFile("ci/aws-windows-install-stack.yml", "utf8");
const runner = JSON.stringify(parse(await readFile("ci/aws-windows-install-runner.yml", "utf8")));
const appRow = { id: 12, app_id: 89, app_slug: "fixture-app", account: { login: "trig-point" }, suspended_at: null, repository_selection: "selected",
  permissions: { administration: "write", actions: "read" } };
const groupRow = { id: 57, visibility: "selected", restricted_to_workflows: true,
  selected_workflows: [repo + "/.github/workflows/install-windows.yml@refs/heads/main"] };
const awsError = (code: string, operation: string, detail = "fixture") => Object.assign(new Error("AWS fixture"),
  { code: 254, stderr: 'aws: [ERROR]: An error occurred (' + code + ') when calling the ' + operation + ' operation: ' + detail });
function evaluate(args: string[]) {
  const action = args[args.indexOf("--action-names") + 1], resource = args[args.indexOf("--resource-arns") + 1];
  const context = args[args.indexOf("--context-entries") + 1], otherParameter = !resource?.includes("windows-install");
  if (action === "ec2:DeleteTags" || (action === "ec2:CreateTags" && context === "[]") || (action === "ssm:GetParameter" && otherParameter))
    return "explicitDeny";
  if (action === "ssm:SendCommand" || (action === "ssm:PutParameter" && otherParameter) || (action === "ec2:TerminateInstances" && context === "[]"))
    return "implicitDeny";
  return "allowed";
}
type WaitState = { stack: string; rollback: boolean; updateEnd: string; updatedAt: string; deployed: string; changeSet: { status: string } };
function waitFor(waiter: string | undefined, state: WaitState) {
  if (waiter === "stack-delete-complete") { state.stack = ""; return undefined; }
  if (waiter === "change-set-create-complete") {
    if (state.changeSet.status === "FAILED") throw new Error("Waiter ChangeSetCreateComplete failed");
    return undefined;
  }
  if (waiter === "stack-update-complete") {
    state.updatedAt = "2026-01-04T00:00:00Z";
    if (state.rollback) { state.stack = state.updateEnd; throw awsError("Failure", "DescribeStacks"); }
    Object.assign(state, { stack: "UPDATE_COMPLETE", deployed: template });
    return undefined;
  }
  state.stack = state.rollback ? "ROLLBACK_COMPLETE" : "CREATE_COMPLETE";
  if (state.rollback) { state.rollback = false; throw awsError("Failure", "DescribeStacks"); }
  return undefined;
}
function fixture() {
  // Made-up repository IDs; a case replaces them to test a malformed GitHub reply.
  const state = { stack: "", document: "", provider: false, rollback: false, broken: "", scope: "", creating: 0,
    repository: { id: 31, owner: { id: 7 } } as unknown, created: [] as string[],
    deployed: template, updatedAt: "", updateEnd: "UPDATE_ROLLBACK_COMPLETE", changeSet: { status: "CREATE_COMPLETE", reason: "", args: [] as string[],
      changes: [{ Action: "Modify", LogicalResourceId: "ControllerRole", ResourceType: "AWS::IAM::Role", Replacement: "False" }] as Record<string, string>[] } };
  const stackOutputs: Record<string, string> = { ...output };
  const vars = new Map<string, string>(), secrets = new Map<string, string>();
  const lines: string[] = [], writes: string[] = [], reads: string[] = [], answers: string[] = [];
  const source = (field: string, values: unknown[]) => [{ total_count: values.length, [field]: values }];
  const providerClients = () => [state.broken === "audience" ? "another-audience" : GITHUB_AWS_OIDC_AUDIENCE];
  const identity = () => state.broken === "identity" ? {} : { Account: account };
  const describe = () => {
    if (!state.stack) throw awsError("ValidationError", "DescribeStacks", "Stack with id " + stack + " does not exist");
    if (state.broken === "empty") return undefined;
    if (state.broken === "failed") throw awsError("AccessDenied", "DescribeStacks", outputArn);
    return { Stacks: [{ StackName: stack, StackId: stackId, StackStatus: state.stack, CreationTime: "2026-01-02T00:00:00Z",
      ...(state.updatedAt && { LastUpdatedTime: state.updatedAt }),
      Outputs: Object.entries(stackOutputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] };
  };
  const aws = (args: string[]) => {
    const operation = args.slice(0, 2).join(" ");
    reads.push(operation);
    switch (operation) {
      case "iam list-open-id-connect-providers":
        return { OpenIDConnectProviderList: state.provider ? [{ Arn: "arn:aws:iam::" + account + ":oidc-provider/token.actions.githubusercontent.com" }] : [] };
      case "iam get-open-id-connect-provider": return { ClientIDList: providerClients() };
      case "sts get-caller-identity": return identity();
      case "organizations describe-organization": return { Organization: { Id: "fixture" } };
      case "ec2 get-ebs-default-kms-key-id": return { KmsKeyId: "alias/aws/ebs" };
      case "ec2 describe-subnets": return { Subnets: [{ SubnetId: subnet, VpcId: vpc, MapPublicIpOnLaunch: true }] };
      case "ec2 describe-route-tables": return { RouteTables: [{ Routes: state.broken === "network" ? [] : [{ DestinationCidrBlock: "0.0.0.0/0", State: "active", GatewayId: "igw-abcd1234" }] }] };
      case "cloudformation describe-stacks": return describe();
      case "cloudformation create-stack":
        if (state.stack || state.broken === "write") throw awsError(state.stack ? "AlreadyExistsException" : "AccessDenied", "CreateStack", outputArn);
        writes.push(operation + " " + args.find(arg => arg.startsWith("ParameterKey=CreateGitHubOidcProvider")));
        state.created = args;
        state.provider = true;
        state.stack = "CREATE_IN_PROGRESS";
        return { StackId: stackId };
      case "cloudformation get-template": return { TemplateBody: state.deployed };
      case "cloudformation create-change-set": writes.push(operation); state.changeSet.args = args; return { Id: "fixture", StackId: stackId };
      case "cloudformation describe-change-set":
        return { Status: state.changeSet.status, StatusReason: state.changeSet.reason, ExecutionStatus: "AVAILABLE",
          Changes: state.changeSet.changes.map(ResourceChange => ({ Type: "Resource", ResourceChange })) };
      case "cloudformation execute-change-set": writes.push(operation); state.stack = "UPDATE_IN_PROGRESS"; return undefined;
      case "cloudformation delete-change-set": writes.push(operation); return undefined;
      case "cloudformation delete-stack": writes.push(operation); state.stack = "DELETE_IN_PROGRESS"; return undefined;
      case "cloudformation wait": return waitFor(args[2], state);
      case "iam get-role": return { Role: { AssumeRolePolicyDocument: { Statement: [{ Effect: "Allow", Action: "sts:AssumeRoleWithWebIdentity",
        Principal: { Federated: "arn:aws:iam::" + account + ":oidc-provider/token.actions.githubusercontent.com" }, Condition: { StringEquals: {
        "token.actions.githubusercontent.com:aud": GITHUB_AWS_OIDC_AUDIENCE,
        "token.actions.githubusercontent.com:sub": "repo:trig-point@7/cairn-install-ops@31:ref:refs/heads/main" } } }] } } };
      case "iam simulate-principal-policy": return { EvaluationResults: [{ EvalDecision: evaluate(args) }] };
      case "ssm describe-document":
        if (state.document) return { Document: { Name: document, DocumentVersion: state.document, Status: state.creating-- > 0 ? "Creating" : "Active" } };
        throw awsError("InvalidDocument", "DescribeDocument");
      case "ssm create-document": writes.push(operation); state.document = "7"; return { DocumentDescription: { DocumentVersion: "7" } };
      case "ssm get-document": return { Content: runner };
      default: throw new Error("Unexpected AWS command");
    }
  };
  const gh = (args: string[], input?: string) => {
    const variableRows = [...vars].map(([name, value]) => ({ name, value }));
    const secretRows = [...secrets].map(([name, value]) => ({ name, updated_at: value === "stale" ? "2026-01-01T00:00:00Z" : "2026-01-03T00:00:00Z" }));
    if (args[0] === "api") {
      const path = args.at(-1) ?? "";
      if (path === "repos/" + repo) return state.repository;
      if (path.startsWith("apps/")) return { id: 89, owner: { login: "trig-point" } };
      if (path.startsWith("user/memberships/")) return { state: "active", role: "admin" };
      if (path.startsWith("user/installations/") && state.scope === "denied") throw new Error("Scope unavailable");
      const fullName = path.startsWith("user/installations/") && state.scope === "wrong" ? "trig-point/another" : repo;
      switch (path.split("/").at(-1)) {
        case "variables": return source("variables", variableRows);
        case "secrets": return source("secrets", secretRows);
        case "installations": return source("installations", [appRow]);
        case "runner-groups": return source("runner_groups", [groupRow]);
        case "repositories": return source("repositories", [{ id: 31, full_name: fullName }]);
      }
    }
    const [kind, action, name] = args;
    const settings = kind === "variable" ? vars : secrets;
    if (action === "list") return kind === "variable" ? variableRows : secretRows;
    if (!name || action !== "set") throw new Error("Unexpected GitHub command");
    writes.push(kind + " " + action + " " + name);
    settings.set(name, input ?? "");
    return "fixture success";
  };
  const proof = { jwt: "", signedBy: "" };
  const run = (options: { account?: string; keyFile?: string; subnet?: string } = {}, ask = () => Promise.resolve(answers.shift())) => runGuidedSetup({
    command: (program, args, input) => Promise.resolve().then(() => JSON.stringify(program === "aws" ? aws(args) : gh(args, input)) ?? ""),
    ask, pause: () => Promise.resolve(),
    print: line => lines.push(line),
    fetchApp: (url, init) => {
      assert.deepEqual([url, init?.method, init?.redirect], [new URL("/app", GITHUB_API_ORIGIN), "GET", "error"]);
      proof.jwt = new Headers(init?.headers).get("Authorization")?.replace(/^Bearer /u, "") ?? "";
      return Promise.resolve(proof.signedBy ? Response.json({ id: Number(proof.signedBy) }) : new Response(null, { status: 401 }));
    },
  }, { subnet, account, ...options });
  const seed = () => {
    Object.assign(state, { stack: "CREATE_COMPLETE", document: "7", provider: true });
    secrets.set(role, outputArn).set(key, "previous");
    for (const [name, value] of [[launch, output.LaunchTemplateId], [version, "3"], [network, subnet], [documentVersion, "7"], [app, "89"], [group, "57"]])
      vars.set(name!, value!);
  };
  return { state, stackOutputs, vars, secrets, lines, writes, reads, answers, run, seed, proof };
}
async function createKey(context: TestContext, type: "rsa" | "ed25519") {
  const folder = await mkdtemp(join(tmpdir(), "cairn-guided-test-")), keyFile = join(folder, "key");
  context.after(() => rm(folder, { recursive: true, force: true }));
  const { privateKey } = type === "rsa" ? generateKeyPairSync(type, { modulusLength: 2048 }) : generateKeyPairSync(type);
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return writeFile(keyFile, pem, { mode: 0o600 }).then(() => ({ keyFile, pem }));
}
const create = (provider: boolean) => "cloudformation create-stack ParameterKey=CreateGitHubOidcProvider,ParameterValue=" + provider;
void test("walks setup in order without printing the account or private key", async context => {
  const fake = fixture(), { keyFile, pem } = await createKey(context, "rsa");
  fake.proof.signedBy = "89";
  fake.state.creating = 2;
  fake.answers.push(...Array<string>(7).fill("go"), "go", "done", "89", "go", "go", "go", "done", "57", "go");
  assert.equal(await fake.run({ keyFile }), 0);
  assert.deepEqual(fake.writes, [create(true), "ssm create-document", "secret set " + role,
    ...[launch, version, network, documentVersion, app].map(name => "variable set " + name), "secret set " + key, "variable set " + group]);
  assert.equal(fake.vars.get(documentVersion) === "7" && fake.secrets.get(role) === outputArn && fake.secrets.get(key) === pem, true);
  assert.equal(fake.lines.some(line => line.includes(account) || line.includes(pem.split("\n")[1]!) || line.includes(fake.proof.jwt)), false);
  const [header, claims, signature] = fake.proof.jwt.split(".");
  assert.equal(verify("RSA-SHA256", Buffer.from(header + "." + claims), createPublicKey(pem), Buffer.from(signature!, "base64url")), true);
  const { iss, iat, exp } = JSON.parse(Buffer.from(claims!, "base64url").toString()) as { iss: string; iat: number; exp: number };
  assert.deepEqual([iss, exp - iat], ["89", 120]);
  assert.equal(fake.lines.at(-1), "Route prerequisites ready.");
  assert.ok(["Install it on cairn-install-ops only and save a private key locally.", "Only cairn-install-ops is selected.",
    "Give cairn-install-ops access to the group."].every(line => fake.lines.includes(line)));
});
void test("create-stack carries the repository and owner IDs read from GitHub", async () => {
  const fake = fixture();
  fake.answers.push("go", "no");
  assert.equal(await fake.run(), 0);
  assert.deepEqual(fake.state.created.filter(arg => arg.startsWith("ParameterKey=GitHub")),
    ["ParameterKey=GitHubOwnerId,ParameterValue=7", "ParameterKey=GitHubRepositoryId,ParameterValue=31"]);
  const preview = fake.lines.find(line => line.startsWith("aws cloudformation create-stack")) ?? "";
  assert.match(preview, /ParameterKey=GitHubOwnerId,ParameterValue="\$GITHUB_OWNER_ID" ParameterKey=GitHubRepositoryId,ParameterValue="\$GITHUB_REPOSITORY_ID"/u);
});
void test("a missing or malformed repository ID stops before create-stack, naming the field", async () => {
  const cases: [unknown, string][] = [
    [{ owner: { id: 7 } }, "id"], [{ id: 0, owner: { id: 7 } }, "id"], [{ id: 31 }, "owner.id"], [{ id: 31, owner: { id: "7" } }, "owner.id"],
    [{ id: 31, owner: { id: 7.5 } }, "owner.id"],
  ];
  for (const [repository, field] of cases) {
    const fake = fixture();
    fake.state.repository = repository;
    assert.equal(await fake.run({}, () => Promise.resolve("go")), 1);
    assert.equal(fake.lines.at(-1), "Missing or invalid repository " + field + ".");
    assert.deepEqual(fake.writes, []);
  }
});
void test("declining or closing input stops without a write", async () => {
  for (const eof of [false, true]) {
    const fake = fixture();
    const input = new PassThrough();
    const prompt = setupPrompt(input, text => { if (text.startsWith("Type go")) input.end(eof ? undefined : "no\n"); });
    try { assert.equal(await fake.run({}, () => prompt.ask("Type go")), 0); } finally { prompt.close(); input.destroy(); }
    assert.equal(fake.lines.at(-1), "Stopped.");
    assert.deepEqual(fake.writes, []);
  }
});
void test("resumes at the first unfinished repository setting", async () => {
  const fake = fixture();
  Object.assign(fake.state, { stack: "CREATE_COMPLETE", document: "7", provider: true });
  fake.secrets.set(role, outputArn);
  fake.vars.set(launch, output.LaunchTemplateId);
  fake.answers.push("go", "no");
  assert.equal(await fake.run(), 0);
  assert.deepEqual(fake.writes, ["variable set " + version]);
});
void test("failed and empty stack read-backs stop before the document", async () => {
  for (const broken of ["failed", "empty"]) {
    const fake = fixture();
    fake.state.broken = broken;
    fake.answers.push("go", "go");
    assert.equal(await fake.run(), 1);
    assert.equal(fake.lines.at(-1), "Could not check AWS stack.");
    assert.equal(fake.reads.includes("ssm describe-document"), false);
  }
});
void test("names a missing carried value before any repository write", async () => {
  const fake = fixture();
  delete fake.stackOutputs.ControllerRoleArn;
  fake.answers.push("go", "go");
  assert.equal(await fake.run(), 1);
  assert.equal(fake.lines.at(-1), "Missing or invalid ControllerRoleArn.");
  assert.deepEqual(fake.writes, [create(true)]);
});
void test("offers a separate delete and retry after a failed first create", async () => {
  const fake = fixture();
  fake.state.rollback = true;
  fake.answers.push("go", "go", "go", "go", "no");
  assert.equal(await fake.run(), 0);
  assert.ok(fake.lines.includes("Stack is in ROLLBACK_COMPLETE."));
  assert.deepEqual(fake.writes, [create(true), "cloudformation delete-stack", create(false)]);
});
void test("names unchecked secrets and rewrites stale bindings with consent", async context => {
  const fake = fixture(), { keyFile } = await createKey(context, "rsa");
  fake.seed();
  assert.equal(await fake.run(), 1);
  assert.equal(fake.lines.at(-1), "Secret values not checkable: " + role + ", " + key + ".");
  fake.vars.set(app, "81");
  fake.secrets.set(role, "stale");
  fake.proof.signedBy = "89";
  fake.answers.push("go", "go", "done", "89", keyFile, "go", "go");
  assert.equal(await fake.run(), 0);
  assert.deepEqual(fake.writes, ["secret set " + role, "variable set " + app, "secret set " + key]);
});
void test("rejects wrong App scope and asks when scope cannot be read", async () => {
  for (const [scope, answer] of [["wrong", "confirm"], ["denied", "confirm"], ["denied", "no"]]) {
    const fake = fixture();
    fake.seed();
    fake.state.scope = scope!;
    fake.answers.push(answer!);
    assert.equal(await fake.run(), answer === "no" ? 0 : 1);
    assert.ok(fake.lines.includes(scope === "wrong" ? "GitHub App has access to another repository."
      : answer === "no" ? "Stopped." : "GitHub App scope: confirmed by you."));
    assert.deepEqual(fake.writes, []);
  }
});
void test("blocks an incompatible provider or a runner document stuck creating", async () => {
  for (const broken of ["audience", "document"]) {
    const fake = fixture();
    fake.seed();
    Object.assign(fake.state, { broken, creating: 99 });
    assert.equal(await fake.run(), 1);
    assert.equal(fake.lines.at(-1), broken === "audience" ? "GitHub sign-in provider lacks the STS audience." : "Runner document status: Creating.");
    assert.equal(fake.reads.filter(read => read === "ssm describe-document").length, broken === "document" ? 16 : 0);
    assert.deepEqual(fake.writes, []);
  }
});
void test("create refuses a racing stack and sanitizes failed writes", async () => {
  for (const raced of [true, false]) {
    const fake = fixture();
    assert.equal(await fake.run({}, () => {
      if (raced) fake.state.stack = "CREATE_COMPLETE";
      else fake.state.broken = "write";
      return Promise.resolve("go");
    }), 1);
    assert.equal(fake.lines.at(-1), "Creating the stack failed: " + (raced ? "stack already exists" : "access denied") + ".");
    assert.ok(fake.reads.includes("cloudformation create-stack"));
    assert.deepEqual(fake.writes, []);
  }
});
void test("rejects a non-RSA App key before writing credentials", async context => {
  const fake = fixture(), { keyFile } = await createKey(context, "ed25519");
  fake.seed();
  assert.equal(await fake.run({ keyFile }), 1);
  assert.equal(fake.lines.at(-1), "Use an RSA GitHub App private key.");
  assert.deepEqual(fake.writes, []);
});
void test("an App key must authenticate as the selected App before either credential write", async context => {
  const fake = fixture(), { keyFile } = await createKey(context, "rsa");
  fake.seed();
  fake.vars.set(app, "81");
  for (const [signedBy, message] of [["81", "GitHub App key does not match the selected App."], ["", "Could not check GitHub App key."]] as const) {
    fake.proof.signedBy = signedBy;
    fake.answers.splice(0, fake.answers.length, "go", "done", "89", "go", "go");
    assert.equal(await fake.run({ keyFile }), 1);
    assert.equal(fake.lines.at(-1), message);
    assert.deepEqual(fake.writes, []);
  }
});
void test("rejects a wrong or unreadable AWS account before any write", async () => {
  for (const broken of ["wrong", "identity"]) {
    const fake = fixture();
    fake.state.broken = broken;
    assert.equal(await fake.run({ account: "5678".repeat(3) }, () => Promise.resolve("go")), 1);
    assert.deepEqual(fake.lines, [broken === "wrong" ? "AWS account does not match --account" : "Could not check AWS account."]);
    assert.deepEqual(fake.writes, []);
  }
});
const older = template.replace("Per-run Windows Install machine", "Older Windows Install machine");
const changeSet = ["cloudformation create-change-set"], deleted = [...changeSet, "cloudformation delete-change-set"];
void test("a differing template updates the stack through a change set and shows no ID", async () => {
  const fake = fixture();
  fake.seed();
  fake.state.deployed = older;
  fake.answers.push("go", "go", "go");
  assert.equal(await fake.run(), 1);
  assert.deepEqual(fake.writes, [...changeSet, "cloudformation execute-change-set", "secret set " + role]);
  const args = fake.state.changeSet.args;
  assert.deepEqual([args[args.indexOf("--change-set-type") + 1], args[args.indexOf("--capabilities") + 1], args[args.indexOf("--template-body") + 1]],
    ["UPDATE", "CAPABILITY_NAMED_IAM", "file://ci/aws-windows-install-stack.yml"]);
  assert.deepEqual(args.filter(arg => arg.startsWith("ParameterKey=")), ["ParameterKey=CreateGitHubOidcProvider,UsePreviousValue=true",
    "ParameterKey=VpcId,UsePreviousValue=true", "ParameterKey=SubnetId,UsePreviousValue=true",
    "ParameterKey=GitHubOwnerId,ParameterValue=7", "ParameterKey=GitHubRepositoryId,ParameterValue=31"]);
  assert.ok(fake.lines.includes("Modify ControllerRole (AWS::IAM::Role), replacement False."));
  assert.deepEqual(fake.reads.filter(read => read === "cloudformation get-template").length, 4);
  assert.ok(fake.lines.indexOf("AWS stack: present.") > fake.lines.findIndex(line => line.startsWith("aws cloudformation wait stack-update-complete")));
  const preview = fake.lines.find(line => line.startsWith("aws cloudformation create-change-set")) ?? "";
  assert.match(preview, /ParameterKey=GitHubOwnerId,ParameterValue="\$GITHUB_OWNER_ID" ParameterKey=GitHubRepositoryId,ParameterValue="\$GITHUB_REPOSITORY_ID"/u);
  assert.equal(fake.lines.some(line => new RegExp("\\b(?:7|31|" + account + ")\\b|arn:aws", "u").test(line)), false);
});
void test("declining the stack update applies nothing and deletes the change set", async () => {
  const fake = fixture();
  fake.seed();
  fake.state.deployed = older;
  fake.answers.push("go", "no", "go");
  assert.equal(await fake.run(), 1);
  assert.deepEqual(fake.writes, deleted);
  assert.equal(fake.lines.at(-1), "Stack update not applied. Rerun setup to update the stack.");
});
void test("a change set that removes or replaces a resource is deleted before execute", async () => {
  // "None" leaves the Replacement field out, which a Modify must not be trusted without.
  for (const [action, replacement] of [["Remove", "None"], ["Modify", "True"], ["Modify", "Conditional"], ["Modify", "None"]] as const) {
    const fake = fixture();
    fake.seed();
    fake.state.deployed = older;
    fake.state.changeSet.changes = [{ Action: action, LogicalResourceId: "GuestRole", ResourceType: "AWS::IAM::Role",
      ...(replacement !== "None" && { Replacement: replacement }) }];
    fake.answers.push("go", "go");
    assert.equal(await fake.run(), 1);
    assert.deepEqual(fake.writes, deleted);
    assert.ok(fake.lines.includes("aws cloudformation delete-stack --stack-name " + stack + " --region us-east-1"));
    assert.equal(fake.lines.at(-1), "Stack update may remove or replace a resource.");
  }
});
void test("a change set that fails to create stops with its named message and never executes", async () => {
  for (const [reason, message] of [["The submitted information didn't contain changes. Submit different information to create a change set.",
    "Stack update has no changes."], ["fixture", "Stack update change set failed."]]) {
    const fake = fixture();
    fake.seed();
    Object.assign(fake.state, { deployed: older, changeSet: { ...fake.state.changeSet, status: "FAILED", reason } });
    fake.answers.push("go", "go");
    assert.equal(await fake.run(), 1);
    assert.deepEqual(fake.writes, deleted);
    assert.equal(fake.lines.at(-1), message);
  }
});
void test("a stack update that rolls back stops", async () => {
  for (const [updateEnd, ...ending] of [
    ["UPDATE_ROLLBACK_COMPLETE", "Stack update rolled back.", "The stack still runs its previous template. Rerun setup to update it again."],
    ["UPDATE_ROLLBACK_FAILED", "Stack update wait failed: other. Stack status: UPDATE_ROLLBACK_FAILED.", "Finish the rollback, then rerun setup:",
      "aws cloudformation continue-update-rollback --stack-name " + stack + " --region us-east-1"]]) {
    const fake = fixture();
    fake.seed();
    Object.assign(fake.state, { deployed: older, rollback: true, updateEnd });
    fake.answers.push("go", "go");
    assert.equal(await fake.run(), 1);
    assert.deepEqual(fake.writes, [...changeSet, "cloudformation execute-change-set"]);
    assert.deepEqual(fake.lines.slice(-ending.length), ending);
  }
});
void test("a matching template, after a create or a rolled-back update, creates no change set", async () => {
  for (const status of ["CREATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"]) {
    const fake = fixture();
    fake.seed();
    fake.state.stack = status;
    assert.equal(await fake.run(), 1);
    assert.ok(fake.lines.includes("AWS stack: present."));
    assert.deepEqual([fake.writes, fake.reads.includes("cloudformation create-change-set")], [[], false]);
  }
});
void test("declining the change set at the create prompt creates and deletes nothing", async () => {
  const fake = fixture();
  fake.seed();
  fake.state.deployed = older;
  fake.answers.push("no");
  assert.equal(await fake.run(), 1);
  assert.deepEqual([fake.writes, fake.reads.includes("cloudformation create-change-set")], [[], false]);
  assert.equal(fake.lines.at(-1), "Stack update not applied. Rerun setup to update the stack.");
});
void test("a declined change set delete names the change set left and keeps the stop reason", async () => {
  const fake = fixture();
  fake.seed();
  fake.state.deployed = older;
  fake.answers.push("go", "no", "no");
  assert.equal(await fake.run(), 1);
  assert.deepEqual(fake.writes, changeSet);
  const left = fake.lines.find(line => line.startsWith("Change set left. Delete it with: aws cloudformation delete-change-set --stack-name " + stack));
  assert.match(left ?? "", /--change-set-name cairn-windows-install-update-\d+ --region us-east-1$/u);
  assert.equal(fake.lines.at(-1), "Stack update not applied. Rerun setup to update the stack.");
});
void test("a differing template with another subnet stops before any change set", async () => {
  const fake = fixture();
  fake.seed();
  fake.state.deployed = older;
  assert.equal(await fake.run({ subnet: "subnet-ef567890" }, () => Promise.resolve("go")), 1);
  assert.equal(fake.lines.at(-1), "The stack uses a different subnet.");
  assert.deepEqual([fake.writes, fake.reads.includes("cloudformation create-change-set")], [[], false]);
});
void test("a differing template without a present guest network stops before any change set", async () => {
  const fake = fixture();
  fake.seed();
  Object.assign(fake.state, { deployed: older, broken: "network" });
  assert.equal(await fake.run({}, () => Promise.resolve("go")), 1);
  assert.equal(fake.lines.at(-1), "guest network: fix the prerequisite first.");
  assert.deepEqual([fake.writes, fake.reads.includes("cloudformation create-change-set")], [[], false]);
});
