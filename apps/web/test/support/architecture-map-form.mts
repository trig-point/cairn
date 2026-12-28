// The one written form of Cairn's own map. Other repositories' maps keep whatever form their owners give them.
export const MAP_REWRITE_COMMAND =
  "node apps/web/test/support/check-architecture-model.mts --write apps/web/src/features/architecture/cairn-architecture.json";

// One field per line, so changes to neighbouring boxes merge without a conflict.
export const writtenMap = (model: unknown): string => `${JSON.stringify(model, null, 2)}\n`;

export const mapFormProblem = (text: string): string | undefined =>
  text.replaceAll("\r\n", "\n") === writtenMap(JSON.parse(text)) ? undefined : `the map is not written with one field per line; rewrite it with: ${MAP_REWRITE_COMMAND}`;
