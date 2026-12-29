import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import GithubSlugger from "github-slugger";
import { Marked } from "marked";
import { parseFragment, serialize, type DefaultTreeAdapterTypes } from "parse5";
import { CAIRN_SOURCE_REPOSITORIES } from "../../packages/contract/src/config-values.ts";
import type { PublicRelease } from "../../scripts/deploy-release.mts";
import { INTERNAL_CLOSE, INTERNAL_OPEN } from "../../scripts/release-notes.mts";

type Node = DefaultTreeAdapterTypes.ChildNode;
type Parent = DefaultTreeAdapterTypes.ParentNode;
type Element = DefaultTreeAdapterTypes.Element;
const escape = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const encodePath = (path: string): string => path.split("/").map(encodeURIComponent).join("/");
const outputPath = (source: string): string => source.replace(/^docs\/(?:wiki\/)?/u, "guide/").replace(/\.md$/u, ".html");
const text = (node: Node): string => "value" in node ? node.value : "childNodes" in node ? node.childNodes.map(text).join("") : "";
const elements = (parent: Parent): Element[] => parent.childNodes.flatMap(node => "tagName" in node ? [node, ...elements(node)] : []);
const mermaidScripts = '<script src="/guide/mermaid.min.js"></script><script>mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "default" }); mermaid.run();</script>';

const privateRepositories = CAIRN_SOURCE_REPOSITORIES.map(name => name.replaceAll(".", String.raw`\.`)).join("|");
const privatePath = new RegExp(String.raw`(?:^|/)(?:${privateRepositories})(?:\.git)?(?:/|$)|/issues(?:/|$)`, "iu");

function publicDestination(target: URL): string | undefined {
  if (target.protocol !== "https:") return undefined;
  let pathname: string;
  try { pathname = decodeURIComponent(target.pathname); } catch { return undefined; }
  if (["github.com", "api.github.com", "raw.githubusercontent.com"].includes(target.hostname.replace(/\.$/u, "")) && privatePath.test(pathname)) return undefined;
  return target.href;
}

function destination(href: string, source: string, pages: ReadonlyMap<string, { anchors: Set<string> }>): string | undefined {
  let target: URL;
  try { target = new URL(href, `https://127.0.0.1/${encodePath(source)}`); } catch { return undefined; }
  if (target.origin !== "https://127.0.0.1") return publicDestination(target);
  let path: string;
  let anchor: string;
  try { path = decodeURIComponent(target.pathname.slice(1)); anchor = decodeURIComponent(target.hash.slice(1)); } catch { return undefined; }
  const page = pages.get(path);
  if (page === undefined || (anchor !== "" && !page.anchors.has(anchor))) return undefined;
  return `${encodePath(posix.relative(posix.dirname(outputPath(source)), outputPath(path)))}${target.search}${target.hash}`;
}

function rewriteIssueInstructions(tree: Parent): void {
  for (const element of elements(tree)) {
    if (["p", "li"].includes(element.tagName) && /\b(?:open|file|create|submit|report)\b[^.!?\n]{0,100}\b(?:issues?|bug reports?)\b|\bgithub issues\b/iu.test(text(element))) {
      element.childNodes = [{ nodeName: "#text", value: "Report problems directly to the operator.", parentNode: element }];
    }
  }
}

function rewritePageLinks(tree: Parent, source: string, pages: ReadonlyMap<string, { anchors: Set<string> }>): void {
  for (const element of elements(tree)) {
    if (element.tagName !== "a") continue;
    const href = element.attrs.find(attribute => attribute.name === "href");
    const rewritten = href === undefined ? undefined : destination(href.value, source, pages);
    if (rewritten !== undefined && href !== undefined) { href.value = rewritten; continue; }
    const parent = element.parentNode;
    if (parent === null) continue;
    parent.childNodes.splice(parent.childNodes.indexOf(element), 1, ...element.childNodes);
    for (const child of element.childNodes) child.parentNode = parent;
  }
}

export function renderGuide(documents: ReadonlyMap<string, string>, commit: string): Map<string, string> {
  if (!documents.has("docs/wiki/onboarding.md") || ![...documents.keys()].some(path => path.startsWith("docs/wiki/install/"))) throw new Error("Install guide is missing onboarding or install pages");
  const markdown = new Marked({ renderer: {
    html: () => "",
    image: ({ text: label }) => escape(label),
    code({ lang, text: source }) {
      return lang?.trim().split(/\s/u, 1)[0] === "mermaid" ? `<pre class="mermaid">${escape(source)}</pre>\n` : false;
    },
  } });
  const pages = new Map([...documents].map(([source, content]) => {
    if (content.trim() === "") throw new Error(`Install guide is empty: ${source}`);
    const tree = parseFragment(markdown.parse(content, { async: false }));
    rewriteIssueInstructions(tree);
    const slugger = new GithubSlugger();
    const anchors = new Set<string>();
    for (const element of elements(tree)) {
      if (/^h[1-6]$/u.test(element.tagName)) {
        const id = slugger.slug(text(element));
        anchors.add(id);
        element.attrs.push({ name: "id", value: id });
      }
    }
    return [source, { tree, anchors }] as const;
  }));
  const output = new Map<string, string>();
  for (const [source, { tree }] of pages) {
    rewritePageLinks(tree, source, pages);
    const pageElements = elements(tree);
    const title = pageElements.find(element => element.tagName === "h1");
    const hasMermaid = pageElements.some(element => element.tagName === "pre" && element.attrs.some(attribute => attribute.name === "class" && attribute.value === "mermaid"));
    output.set(outputPath(source), `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="cairn-build" content="${escape(commit)}"><title>${escape(title === undefined ? "Cairn install guide" : text(title))}</title><link rel="stylesheet" href="/guide/style.css"></head><body><main><nav><a href="/">Downloads</a> · <a href="/guide/onboarding.html">Install guide</a></nav>${serialize(tree)}<footer>Build <code>${escape(commit.slice(0, 9))}</code>. Report problems directly to the operator.</footer></main>${hasMermaid ? mermaidScripts : ""}</body></html>\n`);
  }
  return output;
}

export function writeGuide(directory: string, documents: ReadonlyMap<string, string>, commit: string): boolean {
  const pages = renderGuide(documents, commit);
  for (const [path, html] of pages) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), html);
  }
  return [...pages.values()].some(html => html.includes(mermaidScripts));
}

function renderReleases(releases: PublicRelease[]): string {
  const markdown = new Marked({ renderer: {
    html: ({ text: source }) => [INTERNAL_OPEN, INTERNAL_CLOSE].includes(source.trim()) ? source : "",
    image: ({ text: label }) => escape(label),
    link({ href, tokens, text: linkText }) {
      const label = this.parser.parseInline(tokens);
      const url = URL.parse(href);
      const target = url === null ? undefined : publicDestination(url);
      if (target !== undefined) return '<a href="' + escape(target) + '">' + label + "</a>";
      return linkText === href || linkText === url?.href ? "" : label;
    },
  } });
  const notes = releases.map(release => '<article id="' + escape(release.tag_name) + '"><h2>' + escape(release.tag_name) + "</h2>"
    + markdown.parse(release.body, { async: false }) + "</article>").join("\n");
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Cairn release notes</title>'
    + '<link rel="stylesheet" href="/guide/style.css"><main><nav><a href="/">Downloads</a></nav><h1>Release notes</h1>' + notes + "</main></html>\n";
}

export function stageDownloadPage(directory: string, commit: string, repository: string, host: string, command: (args: readonly string[]) => string, renderPage: (template: string, commit: string, date: string, host: string) => string, latestRedirects: (commit: string, host: string) => string, releases: PublicRelease[] = [], mermaidSource = join(dirname(fileURLToPath(import.meta.url)), "node_modules", "mermaid", "dist", "mermaid.min.js")): void {
  const contents = (path: string) => `repos/${repository}/contents/${encodePath(path)}?ref=${encodeURIComponent(commit)}`;
  const readContent = (path: string) => command(["api", "-H", "Accept: application/vnd.github.raw+json", contents(path)]);
  const template = readContent("site/downloads/index.html");
  if (template.trim() === "") throw new Error(`Downloads page template is empty at ${commit}`);
  const entries: unknown = JSON.parse(command(["api", contents("docs/wiki/install")]));
  if (!Array.isArray(entries)) throw new Error("Cannot list the selected build's install guide");
  const paths = ["docs/wiki/onboarding.md", "docs/wiki/features.md", "docs/install-with-an-agent.md", ...entries.flatMap((entry: { type?: unknown; path?: unknown }) =>
    entry.type === "file" && typeof entry.path === "string" && /^docs\/wiki\/install\/[^/]+\.md$/u.test(entry.path) ? [entry.path] : [])];
  const documents = new Map(paths.map(path => [path, readContent(path)]));
  if (writeGuide(directory, documents, commit)) {
    cpSync(mermaidSource, join(directory, "guide", "mermaid.min.js"));
  }
  cpSync(new URL("./guide.css", import.meta.url), join(directory, "guide", "style.css"));
  const page = renderPage(template, commit, new Date().toISOString().slice(0, 10), host);
  writeFileSync(join(directory, "index.html"), page.replace("</main>", '<p><a href="/releases/">Release notes</a></p></main>'));
  mkdirSync(join(directory, "releases"), { recursive: true });
  writeFileSync(join(directory, "releases", "index.html"), renderReleases(releases));
  writeFileSync(join(directory, "_redirects"), latestRedirects(commit, host));
  writeFileSync(join(directory, "_headers"), "/latest/*\n  Cache-Control: no-store\n");
}
