#!/usr/bin/env node
// Reduces a raw `codex debug models` capture (500 KB of prompts per model) to the fields the
// connector reads, so a fixture is the vendor's own output rather than a list someone typed.
// Usage: node project.mts <raw-capture.json> <machine> <codex-version> <captured-at> > <out.json>
import { readFileSync } from "node:fs";

const [capturePath, machine, codexVersion, capturedAt] = process.argv.slice(2);
if (capturePath === undefined || machine === undefined || codexVersion === undefined || capturedAt === undefined) {
  process.stderr.write("usage: project.mts <raw-capture.json> <machine> <codex-version> <captured-at>\n");
  process.exit(2);
}
const raw = readFileSync(capturePath, "utf8").replace(/^\uFEFF/u, "");
const catalog = JSON.parse(raw) as { models: Array<Record<string, unknown>> };
const projection = {
  _capture: { command: "codex debug models", machine, codexVersion, capturedAt },
  models: catalog.models.map((model) => ({
    slug: model.slug,
    display_name: model.display_name,
    visibility: model.visibility,
    priority: model.priority,
    supported_reasoning_levels: (model.supported_reasoning_levels as Array<{ effort: unknown }> | undefined)
      ?.map(({ effort }) => ({ effort })),
  })),
};
process.stdout.write(`${JSON.stringify(projection, null, 2)}\n`);
