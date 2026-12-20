import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export const TRANSPARENT = new Set(["TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression"]);

export const unwrap = (node) => (TRANSPARENT.has(node.type) ? unwrap(node.expression) : node);

export function findVariable(scope, name) {
  for (let current = scope; current !== null; current = current.upper) {
    const variable = current.set.get(name);
    if (variable !== undefined) return variable;
  }
  return undefined;
}

export const repoPath = (cwd, path) => relative(cwd, path).split(sep).join("/");

/**
 * The repository-relative source file an import specifier names, or undefined. Relative specifiers resolve against
 * the importing file; `@cairn/...` specifiers resolve through `packages`, a map from package specifier to source file.
 */
export function resolveSpecifier(cwd, filename, specifier, packages) {
  if (specifier.startsWith("@cairn/")) return packages[specifier];
  if (!specifier.startsWith(".")) return undefined;
  const base = resolve(dirname(filename), specifier);
  const stem = base.replace(/\.[cm]?js$/u, "");
  const candidates = [base, `${stem}.ts`, `${stem}.mts`, `${stem}.tsx`, join(base, "index.ts")];
  const found = candidates.find((candidate) => /\.(?:m?ts|tsx)$/u.test(candidate) && existsSync(candidate));
  return found === undefined ? undefined : repoPath(cwd, found);
}
