import { readFile } from "node:fs/promises";
import { configSchema } from "@cairn/contract/config";
import { serializeConfig, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import type { CorpusInitContext } from "./corpus-context.ts";
import type { CorpusInputs, LocalCorpusInputs } from "./corpus-preflight.ts";

export async function commitCorpusConfig(inputs: CorpusInputs | LocalCorpusInputs, context: CorpusInitContext): Promise<void> {
  if (inputs.config.connector === undefined) throw new Error("CORPUS_CONNECTOR_MISSING");
  if (await readFile(inputs.paths.configPath, "utf8") !== inputs.configText) throw new Error("CORPUS_CONFIG_CHANGED_DURING_PUBLICATION");
  if (await readFile(inputs.paths.publisherConfigPath, "utf8") !== inputs.publisherText) throw new Error("CORPUS_PUBLISHER_CHANGED");
  const next = { ...inputs.config, corpus: { ...inputs.config.corpus, canonicalNodeId: inputs.nodeId },
    connector: { ...inputs.config.connector, corpusPublisher: { ...inputs.command } } };
  const text = serializeConfig(next, inputs.paths.configPath);
  if (text !== inputs.configText) await writeConfigFileAtomically(inputs.paths.configPath, text, { replaceExisting: true }, context.writeOperations);
  const actual = await readFile(inputs.paths.configPath, "utf8");
  const parsed = configSchema.parse(JSON.parse(actual));
  if (actual !== text || parsed.corpus?.canonicalNodeId !== inputs.nodeId || JSON.stringify(parsed.connector?.corpusPublisher) !== JSON.stringify(inputs.command)) throw new Error("CORPUS_CONFIG_READBACK_FAILED");
}
