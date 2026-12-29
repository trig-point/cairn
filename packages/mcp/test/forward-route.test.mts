import assert from "node:assert/strict";
import {test} from "node:test";

import {NO_CORPUS_CONFIGURED_MESSAGE} from "@cairn/contract";

import {resolveWriteRoute} from "../src/forward/route.ts";
import {resolveCorpusRelaySocketPath} from "@cairn/contract/config";

import {cairnConfig, configHome} from "./support.mts";

void test("no Cairn config file at all keeps today's behaviour: the write runs on this machine", async () => {
	const home = await configHome();
	const route = await resolveWriteRoute({XDG_CONFIG_HOME: home.XDG_CONFIG_HOME});
	assert.equal(route.route, "local");
});

void test("a config with no canonical corpus node has no corpus configured, so the write is refused NO_CORPUS", async () => {
	const home = await configHome(cairnConfig({nodeId: "mac", sidecarPort: 8420}));
	const route = await resolveWriteRoute({XDG_CONFIG_HOME: home.XDG_CONFIG_HOME});
	assert.deepEqual(route, {route: "refuse", code: "NO_CORPUS", message: NO_CORPUS_CONFIGURED_MESSAGE});
});

void test("a machine that is not canonical relays through its connector's socket, with no token or origin", async () => {
	const home = await configHome(cairnConfig({nodeId: "gpu-box", canonicalNodeId: "mac", sidecarPort: 8420, connectorStateRoot: "/connector-state"}));
	const route = await resolveWriteRoute({XDG_CONFIG_HOME: home.XDG_CONFIG_HOME});
	assert.deepEqual(route, {
		route: "forward",
		target: {socketPath: resolveCorpusRelaySocketPath("/connector-state"), nodeId: "gpu-box", canonicalNodeId: "mac", replyTimeoutMilliseconds: 22_000},
	});
});

void test("a machine that is not canonical and has no connector refuses, rather than writing its own copy", async () => {
	const home = await configHome(cairnConfig({nodeId: "gpu-box", canonicalNodeId: "mac", sidecarPort: 8420}));
	const route = await resolveWriteRoute({XDG_CONFIG_HOME: home.XDG_CONFIG_HOME});
	assert.equal(route.route, "refuse");
	assert.equal(route.route === "refuse" ? route.code : undefined, "config-invalid");
});

void test("a config that exists but does not load refuses without its path or parser details", async () => {
	const config = {...cairnConfig({nodeId: "gpu-box", canonicalNodeId: "mac", sidecarPort: 8420}), notAKey: true};
	const home = await configHome(config, "CAI-2073-sentinel-");
	const route = await resolveWriteRoute({XDG_CONFIG_HOME: home.XDG_CONFIG_HOME});
	assert.ok(route.route === "refuse");
	assert.equal(route.code, "config-invalid");
	assert.ok(route.message.includes("the Cairn config is invalid"), route.message);
	assert.ok(route.message.includes("the write was not sent"), route.message);
	assert.equal(route.message.includes("CAI-2073-sentinel"), false);
	assert.equal(route.message.includes("invalid key"), false);
});
