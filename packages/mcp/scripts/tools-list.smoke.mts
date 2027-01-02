#!/usr/bin/env node
/**
 * Checks approved names and required schemas over the built server's stdio.
 * Usage: node scripts/tools-list.smoke.mts (after `node build.mjs`).
 */
import assert from "node:assert/strict";
import {access, mkdir, readFile, rm, writeFile} from "node:fs/promises";
import {join} from "node:path";

import {processReleaseBuild} from "@cairn/contract/config";
import {agentInstructions, GUIDES, guideWithVersion} from "@cairn/contract/guides";

import {cairnConfig} from "../test/support.mts";
import {connectBundle, createHostReadRelay, report, scratchPublisher} from "./smoke-support.mts";

const EXPECTED: readonly [string, readonly string[]][] = [
	["account_usage_read", []],
	["agent_command", ["agent", "command"]],
	["agent_inbox_ack", ["ids"]],
	["agent_inbox_read", []],
	["agent_send", ["text"]],
	["agents_not_back_dismiss", ["machine", "agentId"]],
	["agents_not_back_read", []],
	["aidb_backlinks", ["relative_path"]],
	["aidb_conventions", []],
	["aidb_disposition_lookup", ["dedupe_key"]],
	["aidb_find_duplicates", []],
	["aidb_get", ["relative_path"]],
	["aidb_graph", []],
	["aidb_propose_topic", ["slug", "title"]],
	["aidb_recurrence", ["query"]],
	["aidb_search", ["query"]],
	["aidb_suggest_bridges", []],
	["aidb_suggest_labels", []],
	["aidb_topics", []],
	["aidb_update", ["relative_path", "mode", "content"]],
	["aidb_write", ["relative_path", "content"]],
	["cockpit_handoff", ["summary"]],
	["create_handoff", ["relative_path", "content", "scope", "summary"]],
	["design_decision", ["action"]],
	["directed_crews_read", []],
	["director_agent_stop", ["agent"]],
	["director_crew_set", ["crew", "action"]],
	["director_pane_size", ["agent", "action"]],
	["director_role_set", ["agent", "action"]],
	["fleet_agents_read", []],
	["gateway_endpoint_change", ["name", "revision", "op"]],
	["gateway_endpoints_read", []],
	["gateway_keys_read", []],
	["guide_read", ["name"]],
	["index_status", []],
	["knowledge_name_topic", ["name", "operator_confirmed"]],
	["knowledge_read", ["topic"]],
	["knowledge_record", ["subject", "event", "level", "evidence", "context"]],
	["lane_copies_read", []],
	["lane_model_settings_read", []],
	["lane_model_settings_write", ["revision", "document"]],
	["lifted_stops", []],
	["machines_read", []],
	["paid_agents_read", []],
	["previous_conversation_read", []],
	["pull_request_agent", ["number"]],
	["receipt_check", ["words"]],
	["repository_forget", ["name"]],
	["repository_renamed", ["from", "to"]],
	["review_findings_record", ["findings", "runId"]],
	["review_model_settings_read", []],
	["review_model_settings_write", ["revision"]],
	["review_repair", ["repo", "repository", "pr", "head", "authors", "requestId"]],
	["review_report_read", ["date"]],
	["review_risk_read", ["repo", "commit"]],
	["review_risk_wrong", ["number"]],
	["review_run_read", []],
	["role_move_read", []],
	["startup_asks_read", []],
	["tracked_work_add_project", ["url"]],
	["tracked_work_board_setting_change", []],
	["tracked_work_board_setting_read", []],
	["tracked_work_may_start", ["key"]],
	["tracked_work_pull_request_read", ["repository"]],
	["tracked_work_ready_read", []],
	["tracked_work_set_orchestrator", ["itemId", "name"]],
	["tracked_work_starts_read", []],
	["tracked_work_workflow_setting", ["itemId"]],
	["workflow_change", ["action"]],
];

/** Every other tool in EXPECTED is a corpus tool, which each session lists. */
const HIDDEN_FROM_LANES = [
	"account_usage_read",
	"agent_command",
	"agents_not_back_dismiss",
	"agents_not_back_read",
	"directed_crews_read",
	"director_agent_stop",
	"director_crew_set",
	"director_pane_size",
	"director_role_set",
	"gateway_endpoint_change",
	"gateway_endpoints_read",
	"gateway_keys_read",
	"lane_copies_read",
	"lane_model_settings_write",
	"lifted_stops",
	"machines_read",
	"paid_agents_read",
	"repository_forget",
	"repository_renamed",
	"review_model_settings_write",
	"review_repair",
	"review_report_read",
	"review_risk_read",
	"review_risk_wrong",
	"review_run_read",
	"role_move_read",
	"startup_asks_read",
	"tracked_work_add_project",
	"tracked_work_board_setting_change",
	"tracked_work_board_setting_read",
	"tracked_work_may_start",
	"tracked_work_pull_request_read",
	"tracked_work_ready_read",
	"tracked_work_set_orchestrator",
	"tracked_work_starts_read",
	"tracked_work_workflow_setting",
];

const REPORT_PREFIX = "_global/personal/cairn/reports";
const INDEXED_REPORT = `${REPORT_PREFIX}/2026-09-22-fleet-rollout-report.md`;
const LEGACY_REPORT = "_global/personal/cairn/2026-09-22-fleet-rollout-report.md";
const NEW_REPORT = `${REPORT_PREFIX}/2026-09-23-fleet-rollout-report.md`;
const REPORT_CONTENT = "---\nDataClass: internal\ncrew: fleet\n---\n# Fleet rollout\n";

const publisher = await scratchPublisher("tools-list-smoke");
const relay = await createHostReadRelay();
const configHome = join(publisher.directory, "config-home");
await mkdir(join(configHome, "cairn"), {recursive: true});
await writeFile(join(configHome, "cairn", "config.json"), JSON.stringify({
	...cairnConfig({
		nodeId: "mac",
		canonicalNodeId: "mac",
		sidecarPort: 8420,
		connectorStateRoot: relay.stateRoot,
		corpusPublisher: relay.corpusPublisher,
	}),
	paths: {sessionRoot: join(publisher.directory, "sessions"), corpusRoot: join(publisher.directory, "corpus-snapshots")},
}));
await mkdir(join(publisher.authoringRoot, REPORT_PREFIX), {recursive: true});
await writeFile(join(publisher.authoringRoot, INDEXED_REPORT), REPORT_CONTENT);
await writeFile(join(publisher.authoringRoot, LEGACY_REPORT), "# Fleet rollout\n");
const environment = {PATH: process.env.PATH ?? "", XDG_CONFIG_HOME: configHome, ...publisher.environment};
await relay.startReader(environment);
const client = await connectBundle(environment);
try {
	const lane = await connectBundle({...environment, CAIRN_AGENT_KIND: "lane"});
	try {
		const names = (await lane.listTools()).tools.map((tool) => tool.name).sort();
		report("LANE TOOLS", names);
		assert.deepEqual(names, EXPECTED.map(([name]) => name).filter((name) => !HIDDEN_FROM_LANES.includes(name)));
	} finally { await lane.close(); }
	const orchestrator = await connectBundle({...environment, CAIRN_AGENT_KIND: "orchestrator"});
	try {
		const names = (await orchestrator.listTools()).tools.map(tool => tool.name).sort();
		assert.deepEqual(names, EXPECTED.map(([name]) => name).filter(name => !["director_agent_stop", "review_model_settings_write"].includes(name)));
	} finally { await orchestrator.close(); }
	const director = await connectBundle({...environment, CAIRN_AGENT_KIND: "director"});
	try {
		assert.deepEqual((await director.listTools()).tools.map(tool => tool.name).sort(), EXPECTED.map(([name]) => name));
	} finally { await director.close(); }
	const {tools} = await client.listTools();
	const names = tools.map((tool) => tool.name).sort();
	report("TOOLS", names);
	report("COUNT", names.length);
	assert.deepEqual(names, EXPECTED.map(([name]) => name));
	for (const [name, required] of EXPECTED) {
		const schema = tools.find((tool) => tool.name === name)!.inputSchema;
		assert.equal(schema.type, "object", name);
		assert.deepEqual([...(schema.required ?? [])].sort(), [...required].sort(), `${name}: required fields`);
		for (const field of required) {
			const fieldType = field === "operator_confirmed" ? "boolean"
				: name === "knowledge_read" || name === "knowledge_record" && field === "context" ? "object"
				: (name === "review_risk_wrong" || name === "pull_request_agent") && field === "number" || name === "review_repair" && field === "pr" ? "integer"
				: name === "review_repair" && field === "authors" || name === "review_findings_record" && field === "findings"
					|| name === "agent_inbox_ack" && field === "ids" ? "array" : "string";
			if (name === "knowledge_record" && field === "subject") {
				const subject = schema.properties?.subject;
				assert.ok(subject && "oneOf" in subject && Array.isArray(subject.oneOf), "knowledge_record.subject distinguishes topics and terms");
			} else if (name === "knowledge_record" && field === "evidence") {
				assert.partialDeepStrictEqual(schema.properties?.[field], {anyOf: [{type: "string"}, {type: "object", required: ["question", "answer", "reason"]}]});
			} else if (name === "tracked_work_set_orchestrator" && field === "name") {
				assert.partialDeepStrictEqual(schema.properties?.[field], {type: ["string", "null"]});
			} else if (name === "review_model_settings_write" && field === "revision") {
				assert.partialDeepStrictEqual(schema.properties?.[field], {anyOf: [{type: "string"}, {type: "string"}]});
			} else if (name === "lane_model_settings_write" && field === "document") {
				const document: unknown = schema.properties?.[field];
				assert.ok(typeof document === "object" && document !== null && "anyOf" in document);
				const options = document.anyOf;
				assert.ok(Array.isArray(options) && options.some((entry: unknown) =>
					typeof entry === "object" && entry !== null && "type" in entry && entry.type === "null"));
			} else {
				assert.partialDeepStrictEqual(schema.properties?.[field], {type: fieldType}, `${name}.${field}`);
			}
		}
		if (["aidb_write", "aidb_update", "aidb_propose_topic", "create_handoff", "knowledge_record", "knowledge_name_topic"].includes(name)) {
			assert.partialDeepStrictEqual(schema.properties?.operation_id, {type: "string"}, `${name}.operation_id`);
			assert.ok(!schema.required?.includes("operation_id"), `${name}: operation_id stays optional`);
		}
		if (name === "knowledge_record") {
			assert.partialDeepStrictEqual(schema.properties?.event, {enum: ["attested", "level-lowered", "answered-question", "prompted-elaboration"]});
			assert.ok(!Object.hasOwn(schema.properties ?? {}, "source"));
		}
		if (name === "tracked_work_pull_request_read") {
			assert.partialDeepStrictEqual(schema.properties?.number, {type: "integer"}, `${name}.number`);
		}
		if (name === "create_handoff") {
			const status = schema.properties?.status;
			assert.partialDeepStrictEqual(status, {type: "string", enum: ["active", "sealed", "stale"]});
			assert.ok(status && typeof status === "object" && !Object.hasOwn(status, "default"));
		}
	}
	report("SCHEMAS", "PASS");

	assert.equal(client.getInstructions(), agentInstructions());
	const releaseBuild = processReleaseBuild();
	for (const guide of GUIDES) {
		const reply = await client.callTool({name: "guide_read", arguments: {name: guide.name}});
		assert.deepEqual(reply.content, [{type: "text", text: guideWithVersion(guide, releaseBuild)}], guide.name);
	}
	report("GUIDES", "start text and guide_read passed");

	const conventions = await client.callTool({name: "aidb_conventions", arguments: {}});
	assert.equal(conventions.isError, undefined);
	assert.match(JSON.stringify(conventions.content), /Orchestration report \(orchestration-report\).*Required frontmatter: DataClass/u, "aidb_conventions documents orchestration reports");
	const invalid = await client.callTool({
		name: "aidb_write", arguments: {relative_path: NEW_REPORT, content: "# Fleet rollout\n"},
	});
	assert.equal(invalid.isError, true);
	assert.match(JSON.stringify(invalid.content), /CONVENTION_VIOLATION.*requires these frontmatter fields.*DataClass/u);
	const stagedReport = join(publisher.authoringRoot, "_inbox", NEW_REPORT);
	await assert.rejects(access(stagedReport), {code: "ENOENT"});
	const written = await client.callTool({
		name: "aidb_write", arguments: {relative_path: NEW_REPORT, content: REPORT_CONTENT},
	});
	assert.equal(written.isError, undefined);
	assert.match(JSON.stringify(written.content), /Staged to _inbox/u);
	assert.match(await readFile(stagedReport, "utf8"), /DataClass: internal/u);
	const searchResult = await client.callTool({
		name: "aidb_search", arguments: {query: "Fleet rollout", regex: true, kind: "orchestration-report"},
	});
	assert.equal(searchResult.isError, undefined);
	const hits = JSON.stringify(searchResult.content);
	assert.ok(hits.includes(INDEXED_REPORT));
	assert.match(hits, /\[orchestration-report, matched/u);
	assert.ok(!hits.includes(LEGACY_REPORT), "the kind filter excludes older files named report");
	report("ORCHESTRATION REPORT", "conventions, refusal, staged write, and kind-filtered search passed");
	report("RESULT", "PASS");
} finally {
	await client.close();
	await relay.close();
	await rm(publisher.directory, {recursive: true, force: true});
}
