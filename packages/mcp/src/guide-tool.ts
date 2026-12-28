/* The guide tool: the text comes from the contract, so it matches `cairn guide`. */
import {AGENT_ROLES} from "@cairn/contract";
import {GUIDES, guideList, guideReadToolInputSchema} from "@cairn/contract/guides";

import type {ToolRegistrar} from "./tool-registrar.ts";

export function registerGuideTool(registrar: ToolRegistrar): void {
	registrar.registerTool("guide_read", {
		roles: AGENT_ROLES,
		title: "Read a Cairn guide",
		description: `How to do one thing with Cairn. Read the guide before you do it.\n${guideList()}`,
		inputSchema: guideReadToolInputSchema,
		annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true},
	}, ({name}) => ({content: [{type: "text", text: GUIDES.find((guide) => guide.name === name)!.text}]}));
}
