/* The guide tool: the text comes from the contract, so it matches `cairn guide`. */
import {CAIRN_TOOLS} from "@cairn/contract";
import {processReleaseBuild} from "@cairn/contract/config";
import {GUIDES, guideList, guideReadToolInputSchema, guideWithVersion} from "@cairn/contract/guides";

import type {ToolRegistrar} from "./tool-registrar.ts";

export function registerGuideTool(registrar: ToolRegistrar, build: string = processReleaseBuild()): void {
	registrar.registerTool("guide_read", {
		roles: CAIRN_TOOLS.guide_read.listing.roles,
		title: "Read a Cairn guide",
		description: `How to do one thing with Cairn. Read the guide before you do it. Read again after a restart or a shortened conversation.\n${guideList()}`,
		inputSchema: guideReadToolInputSchema,
		annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true},
	}, ({name}) => ({content: [{type: "text", text: guideWithVersion(GUIDES.find((guide) => guide.name === name)!, build)}]}));
}
