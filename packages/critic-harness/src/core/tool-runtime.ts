import { corpusAvailabilityLine } from "@cairn/contract";
import { CAIRN_TOOL_NAMES, isEvalContamination } from "./tool-schema.ts";

export interface CriticToolRuntime {
  close(): void;
  isEvalContamination(name: string): boolean;
  run(name: string, argumentsValue: Record<string, unknown>): Promise<string>;
}

interface CriticCairnClient {
  close(): void;
  callTool(name: string, argumentsValue: Record<string, unknown>): Promise<string>;
}

export interface CriticToolAdapters {
  createCairn(): CriticCairnClient;
  runRepoTool(repoRoot: string, name: string, argumentsValue: Record<string, unknown>): string | Promise<string>;
  grepOutputCap: number;
  fileReadCap: number;
}

function corpusPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1_024 &&
    !/^(?:[\\/]|[a-z]:)/iu.test(value) && !Array.from(value).some((character) => character.charCodeAt(0) < 32) &&
    !value.split(/[\\/]/u).includes("..");
}

async function runCairnTool(
  getClient: () => CriticCairnClient,
  name: string,
  argumentsValue: Record<string, unknown>,
  { grepOutputCap, fileReadCap }: CriticToolAdapters,
): Promise<string> {
  try {
    if (name === "cairn_search") {
      const { query, path_prefix, kind, ...extra } = argumentsValue;
      if (typeof query !== "string" || !query.trim() || query.length > 2_000 || Object.keys(extra).length ||
          (path_prefix !== undefined && !corpusPath(path_prefix)) ||
          (kind !== undefined && (typeof kind !== "string" || !/^[\w-]{1,64}$/u.test(kind)))) {
        return "ERROR: invalid corpus search arguments";
      }
      const output = await getClient().callTool("aidb_search", {
        query: query.trim(),
        ...(path_prefix === undefined ? {} : { path_prefix }),
        ...(kind === undefined ? {} : { kind }),
      });
      return output.length > grepOutputCap
        ? `${output.slice(0, grepOutputCap)}\n... [truncated; refine the query]`
        : output || "(no Cairn results)";
    }
    const { path, ...extra } = argumentsValue;
    if (!corpusPath(path) || Object.keys(extra).length) return "ERROR: invalid corpus path";
    const output = await getClient().callTool("aidb_get", {
      relative_path: path,
    });
    return output.length > fileReadCap
      ? `${output.slice(0, fileReadCap)}\n... [truncated]`
      : output || "(no such Cairn doc)";
  } catch (error) {
    // Any other failure can name documents, so only a refusal about availability is passed on.
    const line = error instanceof Error ? corpusAvailabilityLine(error.message) : undefined;
    return `cairn ${name} unavailable (${line ?? "corpus read failed"}); proceed with code tools`;
  }
}

export function createToolRuntime(
  repoRoot: string,
  adapters: CriticToolAdapters,
  evalMode = false,
): CriticToolRuntime {
  let cairn: CriticCairnClient | null = null;
  let closed = false;

  const getCairn = (): CriticCairnClient => {
    cairn ??= adapters.createCairn();
    return cairn;
  };

  return {
    close(): void {
      if (closed) return;
      closed = true;
      cairn?.close();
    },
    isEvalContamination(name: string): boolean {
      return isEvalContamination(evalMode, name);
    },
    async run(
      name: string,
      argumentsValue: Record<string, unknown>,
    ): Promise<string> {
      if (CAIRN_TOOL_NAMES.has(name)) {
        return runCairnTool(getCairn, name, argumentsValue, adapters);
      }
      return adapters.runRepoTool(repoRoot, name, argumentsValue);
    },
  };
}
