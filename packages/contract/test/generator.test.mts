import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { renderGeneratedFiles } from "../scripts/generator.mts";
import { checkCommandReference, commandReferencePath, renderCommandReference } from "../scripts/command-reference.mts";
import { CAIRN_COMMANDS, CAIRN_COMMANDS_WITHOUT_OPERANDS } from "../src/command-help.ts";
import { CAIRN_TOOLS } from "../src/tool-help.ts";
import {
  type WireMessageTable,
} from "../src/message-table.ts";

type GeneratedSchema = {
  safeParse(input: unknown):
    | { success: true; data: Record<string, unknown> }
    | { success: false };
};

void test("tool access states the host checks for a director tool and an unrestricted tool", () => {
  assert.equal(CAIRN_TOOLS.director_role_set.access.users, "director");
  assert.equal(CAIRN_TOOLS.repository_forget.access.users, "anyone on this machine");
  assert.equal(CAIRN_TOOLS.tracked_work_workflow_setting.access.users, "director");
  const fleetRow = renderCommandReference().split("\n").find(line => line.startsWith("| `fleet_agents_read` |"));
  assert.ok(fleetRow?.includes("A lane sees itself; an orchestrator sees its lanes, directors, and summaries of other orchestrators; the named director sees all visible agents."));
  const workflowDetails = CAIRN_COMMANDS.get("tracked-work workflow-setting")?.[4];
  assert.ok(workflowDetails?.kind === "restriction");
  assert.ok(CAIRN_TOOLS.tracked_work_workflow_setting.access.restriction.includes(workflowDetails.text));
});

void test("MCP tool access uses the same restrictions as the corresponding commands", () => {
  const pairs = [["agent_send", "agent send"],
    ["agent_inbox_read", "agent inbox read"], ["agent_inbox_ack", "agent inbox ack"], ["agent_command", "agent command"],
    ["previous_conversation_read", "agent previous-conversation"],
    ["director_role_set", "director role set"]] as const;
  const commandRestrictions = pairs.map(([, command]) => {
    const details = CAIRN_COMMANDS.get(command)?.[4];
    assert.ok(details?.kind === "restriction", command);
    return details.text;
  });
  assert.deepEqual(pairs.map(([tool]) => CAIRN_TOOLS[tool].access.restriction), commandRestrictions);
});

void test("director stop access describes the tool's own authority", () => {
  assert.equal(CAIRN_TOOLS.director_agent_stop.access.restriction, "Only the named director can use this tool. It stops agents under it, agents it started and agents in its crews. It cannot stop itself or a director.");
});

void test("pull request naming requires a lane ticket", () => {
  assert.equal(CAIRN_TOOLS.pull_request_agent.access.restriction, "A lane names only itself, needs a known ticket, and cannot replace a running worker lane. An orchestrator names itself or its lanes; a director names any agent.");
});

void test("host-backed tool rows state their service conditions", () => {
  const page = renderCommandReference();
  for (const [name, condition] of [
    ["repository_forget", "The host needs a review store."],
    ["repository_renamed", "The host needs a review store and must confirm the rename on GitHub."],
    ["review_run_read", "This machine needs an admitted review store connection."],
    ["aidb_get", "The configured corpus must be readable."],
    ["tracked_work_add_project", "The Linear workspace must be connected."],
  ] as const) {
    const row = page.split("\n").find(line => line.startsWith(`| \`${name}\` |`));
    assert.ok(row?.includes(condition), name);
  }
});

void test("combined MCP operations include their command restrictions", () => {
  for (const [tool, command] of [["director_crew_set", "director crew add"], ["workflow_change", "workflow-change send"],
    ["workflow_change", "workflow-change list"], ["workflow_change", "workflow-change withdraw"], ["design_decision", "decision add"]] as const) {
    const details = CAIRN_COMMANDS.get(command)?.[4];
    assert.ok(details?.kind === "restriction", command);
    assert.ok(CAIRN_TOOLS[tool].access.restriction.includes(details.text), tool);
  }
});

void test("MCP tool rows state when a shared Mac host server refuses calls", () => {
  const page = renderCommandReference();
  for (const name of ["fleet_agents_read", "workflow_change", "lane_model_settings_write", "agent_command", "agent_send", "agent_inbox_read", "agent_inbox_ack", "previous_conversation_read", "director_agent_stop", "director_role_set", "director_pane_size", "director_crew_set", "tracked_work_set_orchestrator"]) {
    const row = page.split("\n").find(line => line.startsWith(`| \`${name}\` |`));
    assert.ok(row?.includes("any except the Mac host's shared server"), name);
  }
  for (const name of ["design_decision", "pull_request_agent"]) {
    const row = page.split("\n").find(line => line.startsWith(`| \`${name}\` |`));
    assert.ok(row?.includes("only reads on the Mac host's shared server"), name);
  }
});

void test("corpus naming describes confirmation and the host", () => {
  assert.equal(CAIRN_TOOLS.knowledge_name_topic.access.restriction, "The operator must confirm the name and any new topic; writes go to the configured corpus host.");
});

void test("crew setup requires a listed repository", () => {
  assert.match(CAIRN_TOOLS.director_crew_set.access.restriction, /listed repository/iu);
});

void test("the reader-only tool appears with Cairn's own tools", () => {
  const page = renderCommandReference();
  const [tools, internal] = page.split("## Used by Cairn itself");
  assert.ok(!tools?.includes("| `aidb_suggest_topics_for_content` |"));
  assert.ok(internal?.includes("- `aidb_suggest_topics_for_content`:"));
  assert.ok(internal?.includes("Cairn's corpus reader on the host."));
});

void test("the director stop description covers agents outside directed crews", () => {
  assert.equal(CAIRN_TOOLS.director_agent_stop.description, "Stop an agent");
});

void test("the guide describes the director's full stop authority", () => {
  const guide = readFileSync(new URL("../../../docs/wiki/features.md", import.meta.url), "utf8");
  assert.ok(guide.includes("closes an agent under the named director, started by it, or in its crews"));
  const lease = readFileSync(new URL("../../../docs/wiki/session-lease.md", import.meta.url), "utf8");
  assert.ok(lease.includes("an agent under it, started by it, or in its crews"));
  const tool = readFileSync(new URL("../../mcp/src/director-tools.ts", import.meta.url), "utf8");
  assert.ok(tool.includes("stop agents under it, agents it started, or agents in its crews"));
});

void test("tool guidance does not say every tool call is checked by the host", () => {
  assert.ok(!renderCommandReference().includes("The host checks each call."));
});

void test("the command reference check rejects a missing registered tool", () => {
  const generated = renderCommandReference();
  const withoutTool = generated.split("\n").filter(line => !line.startsWith("| `repository_forget` |")).join("\n");
  assert.equal(checkCommandReference(withoutTool, generated), false);
});

void test("the command reference check accepts the generated page and rejects a missing command", () => {
  const generated = renderCommandReference();
  const withoutCommand = new Map(CAIRN_COMMANDS);
  withoutCommand.delete("lane start");
  assert.equal(checkCommandReference(generated, generated), true);
  assert.equal(checkCommandReference(renderCommandReference(withoutCommand), generated), false);
  assert.deepEqual([CAIRN_COMMANDS.get("agent report")?.[0], CAIRN_COMMANDS.get("role-move start")?.[0]],
    ["Agent hooks attempt to pass a status report to the local relay.", "Reports that moving the host or gateways is unavailable."]);
  assert.deepEqual(CAIRN_COMMANDS.get("tracked-work workflow-setting"), ["Reads or changes a project's post-merge statuses or workflow repository.",
    "tracked-work-states.md#project-post-merge-settings", ["anyone on this machine"], "host", { kind: "restriction", text: "Requires a tracked project item ID." }]);
  assert.equal(CAIRN_COMMANDS_WITHOUT_OPERANDS.has("tracked-work workflow-setting"), false);
  const restrictions = [
    ["lane resume", "Muse sessions can resume only on macOS."],
    ["lane pull-request", "A lane names only itself, needs a ticket unless it opened the pull request, and cannot replace a running worker lane. An orchestrator names itself or its lanes; a director names any agent."],
    ["lane stop", "An orchestrator stops its lanes; the named director stops agents under it, agents it started, or agents in its crews. Nobody can stop themselves or a director."],
    ["agent send", "A lane writes up its chain; an orchestrator writes to its agents, other orchestrators or the director. The named director writes to any other agent; repeat an ID from the same pane and machine."],
    ["director post", "The agent needs a saved role; its machine's crew, if set, must match the crew of the director's machine."],
    ["director status", "Saving needs a saved role; the agent's machine crew, if set, must match the crew of the director's machine. Only the named director reads statuses."],
    ...["director read", "director ack", "director escalate", "director crew remove"]
      .map(name => [name, "Only the named director can use this command."]),
    ...["director role set", "director role clear"].map(name => [name, "Only the named director can give or take back this role. The director cannot change its own role or one set by you."]),
    ["director crew add", "Only the named director can add an orchestrator it started in a listed repository. If the orchestrator's machine has a crew, it must match the crew of the director's machine."],
    ...["agent inbox read", "agent inbox ack"].map(name => [name, "An agent can use only its own inbox from its machine."]),
    ["workflow-change send", "The caller must be in a registered agent pane."],
    ["workflow-change list", "A registered agent can see only its own changes on the machine that submitted them."],
    ["workflow-change withdraw", "A registered agent can withdraw only its own changes from the machine that submitted them."],
    ...["decision add", "decision build", "decision pivot"].map(name => [name, "The caller must be in a registered agent pane."]),
    ["profile --member resume-claude", "A session with a pinned profile requires macOS."],
    ["revoke", "Only the host can revoke another machine."],
    ["review-panel ship", "A review runs only on a machine with review admission."],
    ["review-panel record", "For a run stored on another machine, use --machine."],
    ...["install", "setup", "setup install"].map(name => [name, "A new member needs approval on the host."]),
    ["machine rename", "--node works only on the host."],
    ["ask post", "Reuse an ID only from the machine that posted it."],
    ["ask get", "Any paired machine can read an ask; an answer that holds a key is returned only to the posting machine."],
    ...["ask update", "ask withdraw", "answer get"].map(name => [name, "Use the machine that posted it."]),
    ["answer post", "Reuse an ID only from the machine that posted it."],
  ];
  assert.deepEqual(restrictions.map(([name]) => [name, CAIRN_COMMANDS.get(name!)?.[4]]),
    restrictions.map(([name, text]) => [name, { kind: "restriction", text }]));

  const machines = [
    ["host", ["tracked-work backup", "tracked-work clear-merge-observations", "host-state save", "host-state restore", "knowledge reads", "open"]],
    ["Windows host", ["host-state check-restore"]],
    ["Apple silicon Mac", ["mcp prepare", "mcp reset", "mcp install", "mcp restart-corpus"]],
    ["macOS", ["sign-herdr", "bot-round-sweep install", "profile --member stage-claude", "profile --member launch-claude", "profile --codex install", "profile --codex check"]],
    ["macOS or Windows", ["backup init"]],
    ["macOS, Linux or Windows", ["review-panel activate"]],
    ["macOS or Linux machine named in the calibration plan", ["review-panel calibrate"]],
    ["machine with review admission", ["review-panel", "review-repair", "review-panel ship run"]],
    ["any", ["profile --member resume-claude", "role-move start"]],
    ["gateway machine", ["model-gateway open", "model-gateway close", "model-gateway endpoint add"]],
    ["machine with the gateway record, including gateways on other Docker hosts", ["model-gateway stop"]],
    ["machine that runs the move", ["role-move go-back", "role-move end-wait"]],
    ["machine with the move's record", ["role-move status", "role-move end"]],
    ["machine named in the backup job", ["backup run"]],
    ["machine with the waiting review", ["review-panel store"]],
  ] as const;
  assert.deepEqual(machines.flatMap(([, names]) => names.map(name => [name, CAIRN_COMMANDS.get(name)?.[3]])),
    machines.flatMap(([machine, names]) => names.map(name => [name, machine])));
  for (const [machine, names] of machines) {
    for (const name of names) {
      const row = generated.split("\n").find(line => line.startsWith(`| \`cairn ${name}\` |`));
      assert.ok(row?.endsWith(`| ${machine === "host" ? "host only" : machine} |`), name);
    }
  }
  assert.ok(generated.includes("A command can refuse for other reasons and will say why."));
  const agentMessages = readFileSync(new URL("../../../docs/wiki/agent-messages.md", import.meta.url), "utf8");
  assert.ok(agentMessages.includes("An orchestrator writes to the agents below it, other orchestrators and the director."));
});

void test("the committed command reference matches the generated page", () => {
  assert.equal(checkCommandReference(readFileSync(commandReferencePath, "utf8"), renderCommandReference()), true);
});

const optionMatrixTable = {
  matrix: {
    direction: "client-to-server",
    fields: {
      type: { kind: "literal", value: "matrix" },
      requiredString: { kind: "string", minLength: 1 },
      optionalString: { kind: "string", optional: true },
      nullableString: { kind: "string", minLength: 1, nullable: true },
      optionalNullableString: {
        kind: "string",
        minLength: 1,
        optional: true,
        nullable: true,
      },
      boundedNumber: { kind: "number", min: 1, max: 3 },
      boundedInteger: { kind: "integer", min: 1, max: 3 },
      booleanValue: { kind: "boolean" },
      base64Value: { kind: "base64" },
      literalValue: { kind: "literal", value: "fixed" },
      enumValue: { kind: "enum", values: ["first", "second"] },
      arrayValue: {
        kind: "array",
        items: { kind: "string", minLength: 1 },
        minItems: 1,
      },
      objectValue: {
        kind: "object",
        fields: { nested: { kind: "string", minLength: 1 } },
      },
    },
  },
} as const satisfies WireMessageTable;

const validOptionMatrixMessage = {
  type: "matrix",
  requiredString: "required",
  optionalString: "present",
  nullableString: "present",
  optionalNullableString: "present",
  boundedNumber: 2,
  boundedInteger: 2,
  booleanValue: true,
  base64Value: "AQ==",
  literalValue: "fixed",
  enumValue: "first",
  arrayValue: ["item"],
  objectValue: { nested: "value" },
};

function withMatrixChanges(changes: Record<string, unknown>): Record<string, unknown> {
  return { ...validOptionMatrixMessage, ...changes };
}

async function loadMatrixSchema(): Promise<GeneratedSchema> {
  const fixtureDirectory = mkdtempSync(join(process.cwd(), ".contract-generator-test-"));
  try {
    const generatedFiles = renderGeneratedFiles(optionMatrixTable);
    for (const [fileName, content] of generatedFiles) {
      writeFileSync(join(fixtureDirectory, fileName), content, "utf8");
    }
    const validatorUrl = `${pathToFileURL(join(fixtureDirectory, "validators.ts")).href}?fixture=${encodeURIComponent(fixtureDirectory)}`;
    const generatedModule = (await import(validatorUrl)) as { matrixSchema: GeneratedSchema };
    return generatedModule.matrixSchema;
  } finally {
    rmSync(fixtureDirectory, { recursive: true, force: true });
  }
}

void test("the generated option matrix enforces every field option", async () => {
  const matrixSchema = await loadMatrixSchema();
  const assertAccepted = (input: unknown, description: string): void => {
    assert.equal(matrixSchema.safeParse(input).success, true, description);
  };
  const assertRejected = (input: unknown, description: string): void => {
    assert.equal(matrixSchema.safeParse(input).success, false, description);
  };

  assertAccepted(withMatrixChanges({ optionalString: undefined }), "optional accepts undefined");
  assertRejected(withMatrixChanges({ optionalString: null }), "optional rejects null");
  assertAccepted(withMatrixChanges({ nullableString: null }), "nullable accepts null");
  assertRejected(withMatrixChanges({ nullableString: undefined }), "nullable rejects undefined");
  assertAccepted(
    withMatrixChanges({ optionalNullableString: undefined }),
    "optional nullable accepts undefined",
  );
  assertAccepted(
    withMatrixChanges({ optionalNullableString: null }),
    "optional nullable accepts null",
  );
  assertRejected(withMatrixChanges({ requiredString: "" }), "minLength rejects empty strings");
  assertAccepted(withMatrixChanges({ boundedNumber: 1 }), "min accepts its lower bound");
  assertRejected(withMatrixChanges({ boundedNumber: 0 }), "min rejects values below its bound");
  assertAccepted(withMatrixChanges({ boundedNumber: 3 }), "max accepts its upper bound");
  assertRejected(withMatrixChanges({ boundedNumber: 4 }), "max rejects values above its bound");
  assertAccepted(withMatrixChanges({ boundedInteger: 2 }), "integer accepts whole numbers");
  assertRejected(withMatrixChanges({ boundedInteger: 1.5 }), "integer rejects fractions");
  assertAccepted(withMatrixChanges({ booleanValue: false }), "boolean accepts booleans");
  assertRejected(withMatrixChanges({ booleanValue: "true" }), "boolean rejects strings");
  assertAccepted(withMatrixChanges({ base64Value: "AQ==" }), "base64 accepts encoded bytes");
  assertRejected(withMatrixChanges({ base64Value: "not base64" }), "base64 rejects invalid bytes");
  assertAccepted(withMatrixChanges({ literalValue: "fixed" }), "literal accepts its value");
  assertRejected(withMatrixChanges({ literalValue: "other" }), "literal rejects other values");
  assertAccepted(withMatrixChanges({ enumValue: "second" }), "enum accepts listed values");
  assertRejected(withMatrixChanges({ enumValue: "third" }), "enum rejects unlisted values");
  assertAccepted(withMatrixChanges({ arrayValue: ["item", "another"] }), "array accepts items");
  assertRejected(withMatrixChanges({ arrayValue: [] }), "minItems rejects empty arrays");
  assertRejected(withMatrixChanges({ arrayValue: [""] }), "array item minLength rejects empty strings");
  assertAccepted(withMatrixChanges({ objectValue: { nested: "updated" } }), "object accepts fields");
  const unknownFieldResult = matrixSchema.safeParse(
    withMatrixChanges({ objectValue: { nested: "value", unexpected: true }, future: 1 }),
  );
  assert.equal(unknownFieldResult.success, true, "wire objects accept unknown fields");
  if (!unknownFieldResult.success) {
    throw new Error("expected wire object with unknown fields to validate");
  }
  assert.deepEqual(unknownFieldResult.data.objectValue, { nested: "value" });
  assert.equal(Object.hasOwn(unknownFieldResult.data, "future"), false);
});

const refinementMatrixTable = {
  gate: {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "gate" },
      code: { kind: "enum", values: ["gated", "other"] },
      requiredWhenGated: { kind: "string", minLength: 1, optional: true, nullable: true },
      nullWhenOther: { kind: "string", minLength: 1, nullable: true },
      absentOrNullWhenOther: { kind: "string", minLength: 1, optional: true, nullable: true },
      lower: { kind: "integer", min: 0 },
      upper: { kind: "integer", min: 0 },
    },
    refinements: [
      {
        kind: "field-nullability",
        field: "requiredWhenGated",
        when: { field: "code", operator: "equals", value: "gated" },
        requirement: "non-null",
      },
      {
        kind: "field-nullability",
        field: "nullWhenOther",
        when: { field: "code", operator: "equals", value: "other" },
        requirement: "null",
      },
      {
        kind: "field-nullability",
        field: "absentOrNullWhenOther",
        when: { field: "code", operator: "equals", value: "other" },
        requirement: "absent-or-null",
      },
      { kind: "field-order", lowerField: "lower", upperField: "upper" },
    ],
  },
} as const satisfies WireMessageTable;

const validGateMessage = {
  type: "gate",
  code: "other",
  requiredWhenGated: null,
  nullWhenOther: null,
  lower: 1,
  upper: 2,
};

async function loadGateSchema(): Promise<GeneratedSchema> {
  const fixtureDirectory = mkdtempSync(join(process.cwd(), ".contract-refinement-test-"));
  try {
    const generatedFiles = renderGeneratedFiles(refinementMatrixTable);
    for (const [fileName, content] of generatedFiles) {
      writeFileSync(join(fixtureDirectory, fileName), content, "utf8");
    }
    const validatorUrl = `${pathToFileURL(join(fixtureDirectory, "validators.ts")).href}?fixture=${encodeURIComponent(fixtureDirectory)}`;
    const generatedModule = (await import(validatorUrl)) as { gateSchema: GeneratedSchema };
    return generatedModule.gateSchema;
  } finally {
    rmSync(fixtureDirectory, { recursive: true, force: true });
  }
}

void test("the generated refinement matrix enforces every refinement kind and requirement", async () => {
  const gateSchema = await loadGateSchema();
  const withGateChanges = (changes: Record<string, unknown>): Record<string, unknown> => ({
    ...validGateMessage,
    ...changes,
  });
  const assertAccepted = (input: unknown, description: string): void => {
    assert.equal(gateSchema.safeParse(input).success, true, description);
  };
  const assertRejected = (input: unknown, description: string): void => {
    assert.equal(gateSchema.safeParse(input).success, false, description);
  };

  assertAccepted(validGateMessage, "the baseline gate message validates");

  assertRejected(
    withGateChanges({ code: "gated", requiredWhenGated: null, nullWhenOther: "present" }),
    "non-null rejects null when its condition holds",
  );
  assertRejected(
    withGateChanges({ code: "gated", requiredWhenGated: undefined, nullWhenOther: "present" }),
    "non-null rejects an absent field when its condition holds",
  );
  assertAccepted(
    withGateChanges({ code: "gated", requiredWhenGated: "present", nullWhenOther: "present" }),
    "non-null accepts a value when its condition holds",
  );

  assertRejected(withGateChanges({ nullWhenOther: "present" }), "null rejects a value");
  assertRejected(
    withGateChanges({ nullWhenOther: undefined }),
    "null rejects an absent field, which is why absent-or-null exists",
  );
  assertAccepted(withGateChanges({ nullWhenOther: null }), "null accepts an explicit null");

  assertRejected(
    withGateChanges({ absentOrNullWhenOther: "present" }),
    "absent-or-null rejects a value",
  );
  assertAccepted(
    withGateChanges({ absentOrNullWhenOther: null }),
    "absent-or-null accepts an explicit null",
  );
  assertAccepted(
    withGateChanges({ absentOrNullWhenOther: undefined }),
    "absent-or-null accepts an absent field",
  );
  assertAccepted(
    withGateChanges({ code: "gated", requiredWhenGated: "present", absentOrNullWhenOther: "present" }),
    "absent-or-null permits a value when its condition does not hold",
  );

  assertRejected(withGateChanges({ lower: 3, upper: 2 }), "field-order rejects an inverted pair");
  assertAccepted(withGateChanges({ lower: 2, upper: 2 }), "field-order accepts an equal pair");
});
