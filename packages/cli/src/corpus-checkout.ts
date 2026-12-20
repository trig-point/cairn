import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { assertBootstrapFiles, type BootstrapTemplate } from "@cairn/corpus-core";
import { authoringFiles } from "./corpus-files.ts";

export async function verifyCorpusFiles(root: string, template: BootstrapTemplate): Promise<void> {
  const files = [];
  for (const path of await authoringFiles(root)) files.push({ path, mode: "100644" as const, text: await readFile(join(root, path), "utf8") });
  assertBootstrapFiles(files, template);
}
