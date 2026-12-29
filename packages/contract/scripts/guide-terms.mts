import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const wiki = fileURLToPath(new URL("../../../docs/wiki/", import.meta.url));

// Three or more words joined by hyphens: a name of Cairn's own, unlike "idle" or "running".
const TERM = /^[a-z]+(?:-[a-z]+){2,}$/u;

const anchor = (heading: string): string => heading.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replaceAll(" ", "-");

/** The row's first sentence as a reader of the hover sees it; a sentence that names code is refused. */
function sentence(term: string, cell: string): string {
  const first = (/^.*?\.(?= |$)/u.exec(cell)?.[0] ?? "").replaceAll("`", "");
  if (first === "" || /[()]|\.[a-z]{2,4}\b/u.test(first)) throw new Error(`The guide's row for ${term} needs a first sentence that reads alone: ${first}`);
  return first;
}

function termsOf(page: string): [string, [string, string]][] {
  const terms: [string, [string, string]][] = [];
  let section = "";
  for (const line of readFileSync(join(wiki, page), "utf8").split(/\r?\n/u)) {
    const heading = /^#{1,6} +(.+)$/u.exec(line)?.[1];
    if (heading !== undefined) section = `#${anchor(heading)}`;
    const [before, names, meaning] = line.split(/(?<!\\)\|/u).map((cell) => cell.trim());
    if (before !== "" || names === undefined || meaning === undefined) continue;
    for (const [, term] of names.matchAll(/`([^`]+)`/gu)) {
      if (term !== undefined && TERM.test(term)) terms.push([term, [sentence(term, meaning), `${page}${section}`]]);
    }
  }
  return terms;
}

/** The words only Cairn uses, taken from the tables of the guide. */
export function renderGuideTerms(): string {
  const pages = readdirSync(wiki, { recursive: true, encoding: "utf8" })
    .map((page) => page.replaceAll("\\", "/")).filter((page) => page.endsWith(".md")).sort();
  const terms = new Map<string, [string, string]>();
  for (const [term, row] of pages.flatMap(termsOf)) {
    if (terms.has(term)) throw new Error(`Two guide tables define ${term}`);
    terms.set(term, row);
  }
  if (terms.size === 0) throw new Error("No guide term was found");
  return [
    "// Generated from the tables of docs/wiki by scripts/generate.mts. Do not edit.",
    "export const CAIRN_GUIDE_TERMS: ReadonlyMap<string, readonly [does: string, page: string]> = new Map<string, readonly [string, string]>([",
    ...[...terms].map((entry) => `  ${JSON.stringify(entry)},`),
    "]);",
    "",
  ].join("\n");
}
