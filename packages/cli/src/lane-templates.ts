import { readFileSync } from "node:fs";
import { LaneTemplateError, parseLaneTemplatesText, type LaneTemplate } from "@cairn/contract";
import { ConfigResolutionError, resolveLaneTemplatesPath } from "@cairn/contract/config";

export { LaneTemplateError } from "@cairn/contract";

const LANE_TEMPLATES_USAGE = "  cairn lane templates";

type LaneTemplatesOptions = Readonly<{ environment: NodeJS.ProcessEnv; print(line: string): void; warn(line: string): void }>;

function resolveTemplatesPath(environment: NodeJS.ProcessEnv): string {
  try { return resolveLaneTemplatesPath(environment); } catch (error: unknown) {
    if (error instanceof ConfigResolutionError) throw new LaneTemplateError(error.message);
    throw error;
  }
}

function readLaneTemplates(environment: NodeJS.ProcessEnv): Readonly<{ filePath: string; templates: ReadonlyMap<string, LaneTemplate> }> {
  const filePath = resolveTemplatesPath(environment);
  let rawText: string;
  try { rawText = readFileSync(filePath, "utf8"); } catch (error: unknown) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code === "ENOENT") throw new LaneTemplateError(`lane templates file not found: ${filePath}`);
    const detail = typeof code === "string" ? code : error instanceof Error ? error.message : "unreadable";
    throw new LaneTemplateError(`could not read lane templates file ${filePath}: ${detail}`);
  }
  return { filePath, templates: parseLaneTemplatesText(rawText, filePath) };
}

export function loadLaneTemplate(id: string, environment: NodeJS.ProcessEnv = process.env): LaneTemplate {
  const { filePath, templates } = readLaneTemplates(environment);
  const template = templates.get(id);
  if (template === undefined) throw new LaneTemplateError(`unknown lane template "${id}" in ${filePath}`);
  return template;
}

function formatLaneTemplateLine(id: string, template: LaneTemplate): string {
  const pairs: readonly [string, string | undefined][] = [
    ["agentName", template.agentName],
    ["machine", template.machine], ["kind", template.kind], ["folder", template.folder],
    ["model", template.model], ["effort", template.effort],
  ];
  return [id, ...pairs.flatMap(([field, value]) => value === undefined ? [] : [`${field}=${value}`])].join("  ");
}

export function runLaneTemplatesCommand(args: readonly string[], options: LaneTemplatesOptions): number {
  if (args.length === 2 && args[1] === "--help") { options.print(LANE_TEMPLATES_USAGE); return 0; }
  if (args.length !== 1) { options.warn(LANE_TEMPLATES_USAGE); return 2; }
  try {
    const { templates } = readLaneTemplates(options.environment);
    if (templates.size === 0) { options.print("No saved lane templates."); return 0; }
    for (const [id, template] of templates) options.print(formatLaneTemplateLine(id, template));
    return 0;
  } catch (error: unknown) {
    if (error instanceof LaneTemplateError) { options.warn(`cairn: ${error.message}`); return 1; }
    throw error;
  }
}
