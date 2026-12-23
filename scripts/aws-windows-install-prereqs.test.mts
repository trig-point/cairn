import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";
import { checkPrerequisites, stackProblems } from "../ci/aws-windows-install-prereqs.mts";
import { BACKUP_GITHUB_HTTPS_ORIGIN } from "../packages/contract/src/config.ts";

const [template, runner] = await Promise.all([readFile("ci/aws-windows-install-stack.yml", "utf8"), readFile("ci/aws-windows-install-runner.yml", "utf8")]);

void test("the stack template agrees with the driver and the runner document", () => {
  assert.deepEqual(stackProblems(template, runner), []);
  const rejected: [string, string, string][] = [
    ["another image", "AllowedValues: [ami-03447ea9a0de98592]", "AllowedValues: [ami-0123456789abcdef0]"],
    ["another purpose on terminate", "StringEquals: { aws:ResourceTag/repo: trig-point/cairn-install-ops, aws:ResourceTag/purpose: cairn-windows-install }",
      "StringEquals: { aws:ResourceTag/repo: trig-point/cairn-install-ops, aws:ResourceTag/purpose: other }"],
    ["an account number", "Description: Per-run", "Description: 123456789012 Per-run"],
    ["a short-form tag", "VpcId: { Ref: VpcId }", "VpcId: !Ref VpcId"],
    ["an unknown reference", "Roles: [{ Ref: GuestRole }]", "Roles: [{ Ref: GuestRol }]"],
    ["a guest without the parameter lock", "Sid: OnlyRunnerParameters", "Sid: Removed"],
    ["the old subject", "{ 'Fn::Sub': 'repo:trig-point@${GitHubOwnerId}/cairn-install-ops@${GitHubRepositoryId}:ref:refs/heads/main' }", "repo:trig-point/cairn-install-ops:ref:refs/heads/main"],
    ["a looser owner ID pattern", "  GitHubOwnerId:\n    Type: String\n    AllowedPattern: '^[1-9][0-9]*$'", "  GitHubOwnerId:\n    Type: String\n    AllowedPattern: '[0-9]+'"],
    ["a default repository ID", "  GitHubRepositoryId:\n    Type: String\n", "  GitHubRepositoryId:\n    Type: String\n    Default: '31'\n"],
  ];
  const problems = rejected.map(([, from, to]) => (assert.ok(template.includes(from), from), stackProblems(template.replace(from, to), runner)));
  assert.deepEqual(problems.map(found => found[0]), ["template names an identifier", "terminate tags differs from the driver",
    "template names an identifier", "template is not plain YAML", "template has an unknown reference", "guest parameter lock differs from the driver",
    "main-only trust differs from the driver", "GitHubOwnerId parameter differs from the driver", "GitHubRepositoryId parameter differs from the driver"]);
});

void test("the template's security statements match their reviewed text", () => {
  const stack: unknown = parse(template);
  const dig = (...path: (string | number)[]) => path.reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], stack);
  const sid = (role: string, name: string) => (dig("Resources", role, "Properties", "Policies", 0, "PolicyDocument", "Statement") as { Sid: string }[]).find(entry => entry.Sid === name);
  const arn = (resource: string) => ({ "Fn::Sub": `arn:\${AWS::Partition}:${resource}` });
  const ec2 = (resource: string) => arn(`ec2:\${AWS::Region}:\${AWS::AccountId}:${resource}`);
  const fromTemplate = { ArnEquals: { "ec2:LaunchTemplate": ec2("launch-template/${LaunchTemplate}") } };
  const tagLock = { Sid: "TagLock", Effect: "Deny", Action: ["ec2:CreateTags", "ec2:DeleteTags"], Resource: ec2("instance/*"),
    Condition: { StringNotEquals: { "ec2:CreateAction": "RunInstances" } } };
  const reviewed: [string, unknown, unknown][] = [
    ["launch tagged instances", sid("ControllerRole", "LaunchTaggedInstance"), { Sid: "LaunchTaggedInstance", Effect: "Allow", Action: "ec2:RunInstances",
      Resource: ec2("instance/*"), Condition: { StringEquals: { "aws:RequestTag/repo": "trig-point/cairn-install-ops", "aws:RequestTag/purpose": "cairn-windows-install",
        "ec2:InstanceType": "t3a.medium", "ec2:MetadataHttpTokens": "required" }, Null: { "aws:RequestTag/run": "false", "aws:RequestTag/attempt": "false" },
      "ForAllValues:StringEquals": { "aws:TagKeys": ["repo", "purpose", "run", "attempt"] }, ...fromTemplate } }],
    ["launch from the template", sid("ControllerRole", "LaunchFromTemplate"), { Sid: "LaunchFromTemplate", Effect: "Allow", Action: "ec2:RunInstances",
      Resource: [ec2("network-interface/*"), ec2("launch-template/${LaunchTemplate}"), ec2("subnet/${SubnetId}"), ec2("security-group/${GuestSecurityGroup}"),
        arn("ec2:${AWS::Region}::image/${ImageId}")], Condition: fromTemplate }],
    ["launch encrypted volumes", sid("ControllerRole", "LaunchEncryptedVolume"), { Sid: "LaunchEncryptedVolume", Effect: "Allow", Action: "ec2:RunInstances",
      Resource: ec2("volume/*"), Condition: { Bool: { "ec2:Encrypted": "true" }, ...fromTemplate } }],
    ["command owned machines", sid("ControllerRole", "RunnerDocumentOnOwned"), { Sid: "RunnerDocumentOnOwned", Effect: "Allow", Action: "ssm:SendCommand",
      Resource: ec2("instance/*"), Condition: { StringEquals: { "ssm:resourceTag/repo": "trig-point/cairn-install-ops", "ssm:resourceTag/purpose": "cairn-windows-install" },
        Null: { "ssm:resourceTag/run": "false", "ssm:resourceTag/attempt": "false" } } }],
    ["outbound rules", dig("Resources", "GuestSecurityGroup", "Properties", "SecurityGroupEgress"),
      ([["tcp", 443], ["tcp", 7844], ["udp", 7844]] as const).map(([IpProtocol, port]) => ({ IpProtocol, FromPort: port, ToPort: port, CidrIp: "0.0.0.0/0" }))],
    ["instance metadata", dig("Resources", "LaunchTemplate", "Properties", "LaunchTemplateData", "MetadataOptions"),
      { HttpEndpoint: "enabled", HttpTokens: "required", HttpPutResponseHopLimit: 1 }],
    ["controller trust", dig("Resources", "ControllerRole", "Properties", "AssumeRolePolicyDocument", "Statement"), [{ Effect: "Allow", Action: "sts:AssumeRoleWithWebIdentity",
      Principal: { Federated: { "Fn::If": ["CreateOidc", { Ref: "GitHubOidcProvider" }, arn("iam::${AWS::AccountId}:oidc-provider/token.actions.githubusercontent.com")] } },
      Condition: { StringEquals: { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com", "token.actions.githubusercontent.com:sub": { "Fn::Sub": `repo:trig-point@\${GitHubOwnerId}/cairn-install-ops@\${GitHubRepositoryId}:ref:refs/heads/main` } } } }]],
    ["pass the guest role", sid("ControllerRole", "PassGuestRole"), { Sid: "PassGuestRole", Effect: "Allow", Action: "iam:PassRole", Resource: { "Fn::GetAtt": ["GuestRole", "Arn"] },
      Condition: { StringEquals: { "iam:PassedToService": "ec2.amazonaws.com" } } }],
    ["terminate owned machines", sid("ControllerRole", "TerminateOwned"), { Sid: "TerminateOwned", Effect: "Allow", Action: "ec2:TerminateInstances",
      Resource: arn("ec2:${AWS::Region}:${AWS::AccountId}:instance/*"), Condition: { StringEquals: { "aws:ResourceTag/repo": "trig-point/cairn-install-ops",
        "aws:ResourceTag/purpose": "cairn-windows-install" }, Null: { "aws:ResourceTag/run": "false", "aws:ResourceTag/attempt": "false" } } }],
    ["controller tag lock", sid("ControllerRole", "TagLock"), tagLock],
    ["guest tag lock", sid("GuestRole", "TagLock"), tagLock],
    ["guest parameter lock", sid("GuestRole", "OnlyRunnerParameters"), { Sid: "OnlyRunnerParameters", Effect: "Deny",
      Action: ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"], NotResource: arn("ssm:${AWS::Region}:${AWS::AccountId}:parameter/cairn/windows-install/*") }],
    ["no inbound rule", dig("Resources", "GuestSecurityGroup", "Properties", "SecurityGroupIngress"), undefined],
  ];
  for (const [name, actual, expected] of reviewed) assert.deepEqual(actual, expected, name);
});

// Made-up IDs: the owner is 7 and the repository 31.
const immutableTrust = "repo:trig-point@7/cairn-install-ops@31:ref:refs/heads/main", oldTrust = "repo:trig-point/cairn-install-ops:ref:refs/heads/main";
const controllerRole = "arn:aws:iam::123456789012:role/cairn-windows-install-controller";
// The fake keys each reply on its first two arguments; the repository read starts `api --hostname`.
const repositoryRead = "api --hostname";
const otherSubject = "repo:other/other:ref:refs/heads/main";
// The statement the stack template deploys, written out by hand; a row changes one part of it.
function trusted(subject: unknown, changes: Record<string, unknown> = {}, conditions: Record<string, unknown> = {}) {
  return { Effect: "Allow", Action: "sts:AssumeRoleWithWebIdentity",
    Principal: { Federated: "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" },
    Condition: { StringEquals: { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com", "token.actions.githubusercontent.com:sub": subject }, ...conditions },
    ...changes };
}
function trustReplies(subject: unknown, statements: unknown = [trusted(subject)]): Record<string, unknown> {
  return {
    "iam get-role": { Role: { AssumeRolePolicyDocument: { Statement: statements } } },
    [repositoryRead]: { id: 31, owner: { id: 7 } },
  };
}

void test("the trust row names which subject form the deployed controller role trusts", async () => {
  const failed = (stderr: string) => Object.assign(new Error("failed"), { stderr });
  const differs = "trust policy differs from the reviewed template";
  const cases: [name: string, overrides: Record<string, unknown>, status: string, detail: string, role?: string][] = [
    ["immutable subject", trustReplies(immutableTrust), "present", "immutable subject"],
    ["a single Statement object", trustReplies(immutableTrust, trusted(immutableTrust)), "present", "immutable subject"],
    ["Action and sub as one-element lists", trustReplies(immutableTrust, [trusted([immutableTrust], { Action: ["sts:AssumeRoleWithWebIdentity"] })]),
      "present", "immutable subject"],
    ["another principal", trustReplies(immutableTrust, [trusted(immutableTrust, { Principal: { AWS: "arn:aws:iam::123456789012:root" } })]), "missing", differs],
    ["a wrong audience", trustReplies(immutableTrust, [trusted(immutableTrust, { Condition: { StringEquals: {
      "token.actions.githubusercontent.com:aud": "another-audience", "token.actions.githubusercontent.com:sub": immutableTrust } } })]), "missing", differs],
    ["an extra StringNotEquals condition", trustReplies(immutableTrust, [trusted(immutableTrust, {},
      { StringNotEquals: { "token.actions.githubusercontent.com:sub": otherSubject } })]), "missing", differs],
    ["an Allow for another action beside it", trustReplies(immutableTrust,
      [trusted(immutableTrust), { Effect: "Allow", Action: "sts:AssumeRole", Principal: { AWS: "arn:aws:iam::123456789012:root" } }]), "missing", differs],
    ["a Deny beside it", trustReplies(immutableTrust, [trusted(immutableTrust), trusted(otherSubject, { Effect: "Deny" })]), "missing", differs],
    ["sub list with another subject", trustReplies(immutableTrust, [trusted([otherSubject, immutableTrust])]), "missing", differs],
    ["old subject only", trustReplies(oldTrust), "missing", "trusts only the old repo:OWNER/REPO subject"],
    ["neither subject", trustReplies("repo:trig-point/cairn-install-ops:ref:refs/heads/other"), "missing", differs],
    ["unreadable controller role ARN", trustReplies(immutableTrust), "unverified", "controller role ARN unreadable", "cairn-windows-install-controller"],
    ["failed role read", { ...trustReplies(immutableTrust), "iam get-role":
      failed("An error occurred (NoSuchEntity) when calling the GetRole operation: x") }, "unverified", "NoSuchEntity"],
    ["failed repository read", { ...trustReplies(immutableTrust), [repositoryRead]: failed("gh: Not Found (HTTP 404)") }, "unverified", "404"],
    ["unreadable trust document", { ...trustReplies(immutableTrust), "iam get-role": { Role: { AssumeRolePolicyDocument: {} } } }, "unverified", "reply unreadable"],
    ["repository IDs not numbers", { ...trustReplies(immutableTrust), [repositoryRead]: { id: "31", owner: { id: 7 } } }, "unverified", "reply unreadable"],
  ];
  for (const [name, overrides, status, detail, role = controllerRole] of cases) {
    const replies = new Map(Object.entries({ "cloudformation describe-stacks": { Stacks: [{ StackStatus: "CREATE_COMPLETE",
      Outputs: [{ OutputKey: "ControllerRoleArn", OutputValue: role }] }] }, ...overrides }));
    const asked: string[][] = [];
    const rows = await checkPrerequisites((_program, args) => {
      asked.push(args);
      const reply = replies.get(args.slice(0, 2).join(" "));
      if (reply instanceof Error) return Promise.reject(reply);
      return Promise.resolve(reply === undefined ? "" : JSON.stringify(reply));
    }, undefined, () => undefined);
    assert.deepEqual(rows.find(([item]) => item === "controller trust")?.slice(1), [status, detail], name);
    if (role !== controllerRole) continue;
    assert.ok(asked.some(args => args.join(" ").startsWith("iam get-role --role-name cairn-windows-install-controller")), name);
    assert.ok(asked.some(args => args.join(" ") === `api --hostname ${new URL(BACKUP_GITHUB_HTTPS_ORIGIN).hostname} repos/trig-point/cairn-install-ops`), name);
  }
});

void test("the template check and the controller trust row refuse the public repository's subject", async () => {
  const installSubject = "repo:trig-point@${GitHubOwnerId}/cairn-install-ops@${GitHubRepositoryId}";
  assert.ok(template.includes(installSubject));
  const publicTemplate = template.replace(installSubject, "repo:trig-point@${GitHubOwnerId}/cairn@${GitHubRepositoryId}");
  const replies = new Map(Object.entries({ "cloudformation describe-stacks": { Stacks: [{ StackStatus: "CREATE_COMPLETE",
    Outputs: [{ OutputKey: "ControllerRoleArn", OutputValue: controllerRole }] }] }, ...trustReplies("repo:trig-point@7/cairn@31:ref:refs/heads/main") }));
  const rows = await checkPrerequisites((_program, args) => {
    const reply = replies.get(args.slice(0, 2).join(" "));
    return Promise.resolve(reply === undefined ? "" : JSON.stringify(reply));
  }, undefined, () => undefined);
  assert.deepEqual({ template: stackProblems(publicTemplate, runner), trust: rows.find(([item]) => item === "controller trust")?.slice(1) },
    { template: ["main-only trust differs from the driver"], trust: ["missing", "trust policy differs from the reviewed template"] });
});

void test("an UPDATE_ROLLBACK_COMPLETE stack reads its outputs like UPDATE_COMPLETE", async () => {
  for (const status of ["UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"]) {
    const replies = new Map(Object.entries({ "cloudformation describe-stacks": { Stacks: [{ StackStatus: status,
      Outputs: [{ OutputKey: "ControllerRoleArn", OutputValue: controllerRole }] }] }, ...trustReplies(immutableTrust) }));
    const rows = await checkPrerequisites((_program, args) => {
      const reply = replies.get(args.slice(0, 2).join(" "));
      return Promise.resolve(reply === undefined ? "" : JSON.stringify(reply));
    }, undefined, () => undefined);
    const row = (item: string) => rows.find(([name]) => name === item)?.slice(1, 2);
    assert.deepEqual([row("stack"), row("controller trust")], [["present"], ["present"]], status);
  }
});

void test("the prerequisite check reports each item without printing an identifier", async () => {
  const account = "123456789012", role = `arn:aws:iam::${account}:role/cairn-windows-install-controller`;
  const fail = (stderr: string) => Promise.reject(Object.assign(new Error("failed"), { stderr }));
  const replies = new Map(Object.entries({
    "organizations describe-organization": "An error occurred (AWSOrganizationsNotInUseException) when calling the DescribeOrganization operation: x",
    "secret list": `gh: Must have admin rights to Repository. (HTTP 403) ${role}`,
    "iam list-open-id-connect-providers": { OpenIDConnectProviderList: [{ Arn: `arn:aws:iam::${account}:oidc-provider/token.actions.githubusercontent.com` }] },
    "cloudformation describe-stacks": { Stacks: [{ StackStatus: "CREATE_COMPLETE", Outputs: [["ControllerRoleArn", role], ["LaunchTemplateId", "lt-0123456789abcdef0"],
      ["LaunchTemplateVersion", "1"], ["SubnetId", "subnet-0123456789abcdef0"]].map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] },
    "iam get-open-id-connect-provider": { ClientIDList: ["sts.amazonaws.com"] },
    "ec2 get-ebs-default-kms-key-id": { KmsKeyId: "alias/aws/ebs" },
    "ec2 describe-subnets": { Subnets: [{ VpcId: "vpc-0123456789abcdef0", MapPublicIpOnLaunch: true }] },
    "ec2 describe-route-tables": { RouteTables: [{ Routes: [{ DestinationCidrBlock: "0.0.0.0/0", GatewayId: "igw-0123456789abcdef0", State: "active" }] }] },
    "cloudformation get-template": { TemplateBody: template },
    "iam simulate-principal-policy": { EvaluationResults: [{ EvalDecision: "allowed" }] },
    "variable list": ["SUBNET_ID:subnet-0123456789abcdef0", "LAUNCH_TEMPLATE_ID:lt-0123456789abcdef0", "LAUNCH_TEMPLATE_VERSION:1",
      "RUNNER_DOCUMENT_VERSION:1", "RUNNER_GROUP_ID:4", "RUNNER_APP_ID:"].map(pair => pair.split(":")).map(([name, value]) => ({ name: `CAIRN_AWS_WINDOWS_${name}`, value })),
    "ssm get-document": { Content: JSON.stringify(parse(runner)) },
    ...trustReplies(immutableTrust),
  }));
  const lines: string[] = [];
  const rows = await checkPrerequisites(async (_program, args) => {
    const reply = replies.get(args.slice(0, 2).join(" "));
    return typeof reply === "string" ? fail(reply) : JSON.stringify(reply);
  }, undefined, line => lines.push(line));
  assert.deepEqual(Object.fromEntries(rows.map(([item, status]) => [item, status])), {
    "template matches the driver": "present", "GitHub sign-in provider": "present", "AWS Organization": "answer",
    "default disk key": "present", "image ships aws.exe": "answer", stack: "present", "guest network": "present", "stack runs the reviewed template": "present",
    "controller permissions": "missing", "guest permissions": "missing", "controller trust": "present", "repository variables": "missing", "repository secrets": "unverified",
    "runner document": "present",
  });
  assert.match(String(rows.find(([item]) => item === "guest permissions")?.[2]), /^read another parameter, retag after launch$/u);
  assert.doesNotMatch(lines.join("\n"), /\d{12}|(?:subnet|vpc|lt|igw)-[0-9a-f]{8,}|arn:/u);
});

void test("the driver expects the configured install repository in the stack's trust and tags", async () => {
  const saved = process.env.CAIRN_INSTALL_REPOSITORY;
  process.env.CAIRN_INSTALL_REPOSITORY = "example-org/install-ops";
  try {
    // The repository is read when the module loads, so this case loads its own copy.
    const url = new URL("../ci/aws-windows-install-prereqs.mts", import.meta.url);
    url.search = "?repository=configured";
    const configured = await import(url.href) as typeof import("../ci/aws-windows-install-prereqs.mts");
    const renamed = template.replaceAll("trig-point/cairn-install-ops", "example-org/install-ops").replace("trig-point@", "example-org@").replace("/cairn-install-ops@", "/install-ops@");
    assert.deepEqual(configured.stackProblems(renamed, runner), []);
    assert.deepEqual(configured.stackProblems(template, runner), ["main-only trust differs from the driver", "terminate tags differs from the driver"]);
  } finally {
    if (saved === undefined) delete process.env.CAIRN_INSTALL_REPOSITORY;
    else process.env.CAIRN_INSTALL_REPOSITORY = saved;
  }
});
