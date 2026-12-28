import type { RiskFacts } from "./score.ts";

/** Files a tool writes, so a reviewer need not read them. */
export const PRODUCED = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|uv\.lock|poetry\.lock)$|(^|\/)generated\/|__snapshots__\/|\.snap$|\.min\.js$/i;
export const GENERATED = new RegExp(`${PRODUCED.source}|(^|\\/)fixtures?\\/|golden|(^|\\/)dist\\/`, "i");
export const TEST = /(\.test\.|\.spec\.|(^|\/)tests?\/|__tests__\/|e2e\/)/i;
const BUILD = /\.github\/(workflows|actions)\/|ruleset|codeowners|(^|\/)package\.json$|lockfile|install-manifest|(^|\/)Dockerfile|\.ya?ml$/i;
// Markdown that instructs an agent or specifies behaviour is not documentation.
const INSTRUCTIONS = /(^|\/)(skills|commands|agents|hooks|rules|openspec)\/|(^|\/)(AGENTS|CLAUDE|SKILL)\.md$/;

export interface ChangedFile {
  readonly filename: string;
  readonly previousFilename?: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly submodule?: boolean;
}

const isDoc = (path: string) => /\.(md|mdx|txt)$/i.test(path) && !INSTRUCTIONS.test(path);
export const isProductionPath = (path: string) => !TEST.test(path) && !isDoc(path) && !GENERATED.test(path);

export const changedLines = (file: ChangedFile) => file.additions + file.deletions;
const total = (files: readonly ChangedFile[]) => files.reduce((sum, file) => sum + changedLines(file), 0);

export type DiffFacts = Omit<RiskFacts, "prs30" | "hot60"> & {
  /** Some file's change is not in its line counts: binary, submodule, file mode or a bare rename. */
  readonly linesNotCounted: boolean;
};

export function diffFacts(files: readonly ChangedFile[]): DiffFacts {
  const written = files.filter((file) => !GENERATED.test(file.filename));
  const lines = total(written);
  const added = written.reduce((sum, file) => sum + file.additions, 0);
  const areas = new Set(files.map((file) => {
    const parts = file.filename.split("/");
    return parts.slice(0, parts.length > 2 ? 2 : 1).join("/");
  }));
  const changes = written.map(changedLines).filter((count) => count > 0);
  const spread = -changes.reduce((sum, count) => sum + (count / lines) * Math.log2(count / lines), 0);
  return {
    lines, files: files.length, areas: areas.size,
    entropy: changes.length > 1 ? Math.min(1, spread / Math.log2(changes.length)) : 0,
    tests: lines ? total(written.filter((file) => TEST.test(file.filename))) / lines : 0,
    docs: lines ? total(written.filter((file) => isDoc(file.filename))) / lines : 0,
    deleted: lines ? 1 - added / lines : 0,
    fresh: files.length ? files.filter((file) => file.status === "added").length / files.length : 0,
    linesNotCounted: files.some((file) => file.submodule === true || changedLines(file) === 0),
    ci: Number(files.some((file) => isProductionPath(file.filename) && BUILD.test(file.filename))),
  };
}
