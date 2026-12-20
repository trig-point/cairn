#!/usr/bin/env node
/*
 * The MCP leg of the sidecar's corpus-relay-member-smoke, run as its own process: starts the built
 * MCP bundle under the given Cairn config home, calls aidb_write once, and prints the tool result.
 * Usage: node scripts/relay-write.smoke.mts <xdg-config-home> <scratch-home> <operation-id>
 */
import {connectBundle} from "./smoke-support.mts";

const [configHome, scratchHome, operationId] = process.argv.slice(2);
if (configHome === undefined || scratchHome === undefined || operationId === undefined) {
	process.stderr.write("usage: relay-write.smoke <xdg-config-home> <scratch-home> <operation-id>\n");
	process.exit(64);
}
const environment: Record<string, string> = {
	PATH: process.env.PATH ?? "",
	HOME: scratchHome,
	USERPROFILE: scratchHome,
	XDG_CONFIG_HOME: configHome,
	CAIRN_DISABLE_DENSE: "1",
};
const client = await connectBundle(environment);
try {
	const result = await client.callTool({
		name: "aidb_write",
		arguments: {
			relative_path: "_global/personal/cairn/2026-10-12-mcp-relay-smoke.md",
			content: "# MCP relay smoke\n",
			operation_id: operationId,
		},
	});
	process.stdout.write(`${JSON.stringify(result)}\n`);
} finally {
	await client.close();
}
