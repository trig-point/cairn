import assert from "node:assert/strict";
import test, { before } from "node:test";

import {
  createMemoryHistory,
  type RouterHistory,
} from "@tanstack/react-router";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

interface ProductionRouter {
  parseLocation(location: RouterHistory["location"]): ParsedRouterLocation;
  matchRoutes(location: ParsedRouterLocation): Array<{ routeId: string; search: Record<string, unknown> }>;
  buildLocation(options: { to: string; search: Record<string, unknown> }): { href: string };
}

interface ParsedRouterLocation {
  readonly pathname: string;
  readonly search: Record<string, unknown>;
}

interface ProductionRouterModule {
  createAppRouter(history: RouterHistory): ProductionRouter;
}

let productionRouterModule!: ProductionRouterModule;
let markdownModule!: typeof import("@cairn/chat-view/AgentMarkdown");
let corpusView!: typeof import("../src/features/corpus/markdown-view.tsx");
let architectureLevels!: typeof import("../src/features/architecture/levels.ts");
let architectureModel!: typeof import("../src/features/architecture/cairnArchitecture.ts");

before(async function setupProductionRouterModule() {
  [productionRouterModule, markdownModule, architectureLevels, architectureModel, corpusView] = await loadWebSsrModules([
    "/src/app/router.tsx",
    "@cairn/chat-view/AgentMarkdown",
    "/src/features/architecture/levels.ts",
    "/src/features/architecture/cairnArchitecture.ts",
    "/src/features/corpus/markdown-view.tsx",
  ]) as [ProductionRouterModule, typeof markdownModule, typeof architectureLevels, typeof architectureModel, typeof corpusView];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

function matchRouteIds(initialEntry: string): string[] {
  const history = createMemoryHistory({ initialEntries: [initialEntry] });
  const testRouter = productionRouterModule.createAppRouter(history);
  const location = testRouter.parseLocation(history.location);

  return testRouter.matchRoutes(location).map((match) => String(match.routeId));
}

void test("unknown agent ids still resolve to the agent route", () => {
  assert.deepEqual(matchRouteIds("/agents/unknown-agent"), [
    "__root__",
    "/_authenticated",
    "/_authenticated/agents/$sessionId",
  ]);
});

void test("/architecture resolves to the architecture route, and an unknown box id there falls back to the system level", () => {
  const history = createMemoryHistory({ initialEntries: ["/architecture?level=sidecar&box=no-such-box"] });
  const router = productionRouterModule.createAppRouter(history);
  const matches = router.matchRoutes(router.parseLocation(history.location));
  assert.deepEqual(matches.map((match) => match.routeId), ["__root__", "/_authenticated", "/_authenticated/architecture"]);
  const search = matches.at(-1)!.search as Parameters<typeof architectureLevels.viewOf>[1];
  assert.deepEqual(search, { level: "sidecar", box: "no-such-box" });
  assert.deepEqual(architectureLevels.viewOf(architectureModel.cairnArchitecture, search), { level: null, selected: null });
});

void test("the architecture route keeps the repository from the address", () => {
  const history = createMemoryHistory({ initialEntries: ["/architecture?repo=owner%2Fname"] });
  const router = productionRouterModule.createAppRouter(history);
  const search = router.matchRoutes(router.parseLocation(history.location)).at(-1)!.search;
  assert.deepEqual(architectureLevels.validateArchitectureSearch(search), { repo: "owner/name" });
});

void test("a starting occurrence resolves through its pinned pre-session route", () => {
  assert.deepEqual(
    matchRouteIds("/agents/on/machine-a/lane-one?occurrence=occurrence-lane-one"),
    [
      "__root__",
      "/_authenticated",
      "/_authenticated/agents/on/$nodeId/$agentId",
    ],
  );
});

void test("chat links bare AIDB paths to the validated corpus route and keeps surrounding text", () => {
  const path = "_global/trig-point/cairn/postmortems/foo.md";
  const markup = renderToStaticMarkup(createElement(markdownModule.AgentMarkdown, {
    text: `Open ${path}. Then (${path}), ${path}; ${path}:`,
  }));
  const hrefs = [...markup.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/gu)];
  assert.deepEqual(hrefs.map((match) => [match[1], match[2]]), Array.from({ length: 4 }, () => [
    "/corpus?relativePath=_global%2Ftrig-point%2Fcairn%2Fpostmortems%2Ffoo.md", path,
  ]));
  assert.match(markup, /<\/a>\. Then \(<a.*<\/a>\), <a.*<\/a>; <a.*<\/a>:/u);
  const history = createMemoryHistory({ initialEntries: [hrefs[0]![1]!] });
  const router = productionRouterModule.createAppRouter(history);
  const corpusMatch = router.matchRoutes(router.parseLocation(history.location)).find(({ routeId }) => routeId === "/_authenticated/corpus");
  assert.equal(corpusMatch?.search.relativePath, path);
});

void test("the corpus route decodes the path query once", () => {
  const history = createMemoryHistory({ initialEntries: ["/corpus?relativePath=_global%252Fpersonal%252Fnotes.md"] });
  const router = productionRouterModule.createAppRouter(history);
  const match = router.matchRoutes(router.parseLocation(history.location)).find(({ routeId }) => routeId === "/_authenticated/corpus");
  assert.equal(match?.search.relativePath, "_global%2Fpersonal%2Fnotes.md");
});

void test("chat corpus links open in the current tab and accept prefixed, topic and suffixed paths", () => {
  const text = "Open ./_global/personal/notes.md:42, _topics/work.md and _global/personal/notes.md#summary.";
  const markup = renderToStaticMarkup(createElement(markdownModule.AgentMarkdown, { text }));
  const hrefs = [...markup.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/gu)];
  assert.deepEqual(hrefs.map((match) => [match[1], match[2]]), [
    ["/corpus?relativePath=_global%2Fpersonal%2Fnotes.md", "./_global/personal/notes.md:42"],
    ["/corpus?relativePath=_topics%2Fwork.md", "_topics/work.md"],
    ["/corpus?relativePath=_global%2Fpersonal%2Fnotes.md", "_global/personal/notes.md#summary"],
  ]);
  assert.ok(hrefs.every((match) => !match[0].includes("target=")));
});

void test("chat keeps code, linked paths, URLs, and invalid or local paths out of corpus links", () => {
  const path = "_global/trig-point/cairn/postmortems/foo.md";
  const external = `https://${["example", "com"].join(".")}`;
  const home = ["", "Users", "operator", path].join("/");
  const windowsPath = ["C:", "Users", "operator", path].join("\\");
  const markup = renderToStaticMarkup(createElement(markdownModule.AgentMarkdown, {
    text: [
      `\`${path}\` and <code>${path}</code>`, "", "```", path, "```", "",
      `[${path}](${external}) and ${external}/${path}`, "",
      `[${path}](${home}) and [drive](${windowsPath}) and [file](file://${home})`, "",
      `[local](/corpus?path=${path}) and [relative](reports/foo.md)`, "",
      `${home} ${windowsPath} _global/../foo.md _global/%2e%2e/foo.md _global/fo\u0001o.md`,
    ].join("\n"),
  }));
  const links = [...markup.matchAll(/<a\b[^>]*href="([^"]+)"/gu)].map((match) => match[1]);
  assert.deepEqual(links, [external, `${external}/${path}`]);
  assert.equal((markup.match(/data-chat-local-link=/gu) ?? []).length, 5);
});

void test("unclosed raw chat markup leaves later Corpus links and local path markers intact", () => {
  const path = "_global/trig-point/cairn/postmortems/foo.md";
  const local = "reports/local.md";
  for (const text of [
    `Raw <code> followed by ${path} and ${local} and [file](${local}).`,
    `Raw <a> followed by ${path} and ${local} and [file](${local}).`,
    `<pre>\nraw code\n</pre>\n\nThen ${path} and ${local} and [file](${local}).`,
  ]) {
    const markup = renderToStaticMarkup(createElement(markdownModule.AgentMarkdown, { text }));
    assert.match(markup, /href="\/corpus\?relativePath=_global%2Ftrig-point%2Fcairn%2Fpostmortems%2Ffoo.md"/u, text);
    assert.equal((markup.match(/data-chat-path="reports\/local.md"/gu) ?? []).length, 2, text);
    assert.equal((markup.match(/data-chat-local-link=/gu) ?? []).length, 1, text);
  }
});

/** The text a reader sees and copies, read back from static markup. */
function shownText(element: ReturnType<typeof createElement>): string {
  return renderToStaticMarkup(element)
    .replace(/<[^>]*>/gu, "")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, "\"")
    .replace(/&#x27;/gu, "'")
    .replace(/&amp;/gu, "&")
    .trim();
}

const WINDOWS_PATH_MESSAGES: ReadonlyArray<readonly [message: string, shown: string]> = [
  [String.raw`Saved to C:\work\.cache\_old\(1)\[a]\#2\-b.mp4.`, String.raw`Saved to C:\work\.cache\_old\(1)\[a]\#2\-b.mp4.`],
  [String.raw`- C:\work\.cache\_old\[a]`, String.raw`C:\work\.cache\_old\[a]`],
  [String.raw`## Output in C:\work\.cache`, String.raw`Output in C:\work\.cache`],
  [`| File |\n|---|\n| ${String.raw`C:\work\.cache\_a\(b)`}|`, `File${String.raw`C:\work\.cache\_a\(b)`}`],
  [`| ${String.raw`C:\work\|`} next |\n|---|`, String.raw`C:\work| next`],
  [String.raw`[C:\work\.cache](#top)`, String.raw`C:\work\.cache`],
  [String.raw`Share \\server\share\.hidden\_x is up`, String.raw`Share \\server\share\.hidden\_x is up`],
  [String.raw`In C:\Program Files\Cairn\.cache now`, String.raw`In C:\Program Files\Cairn.cache now`],
  [String.raw`In C:\Program Files\über\.cache`, String.raw`In C:\Program Files\über.cache`],
  [String.raw`In C:\Program Files\My App\.config now`, String.raw`In C:\Program Files\My App.config now`],
  [String.raw`Saved to C:\work\.cache and renamed max\_retries`, String.raw`Saved to C:\work\.cache and renamed max_retries`],
  [String.raw`In C:\repo\__tests__\a.ts and C:\repo\__init__.py`, String.raw`In C:\repo\__tests__\a.ts and C:\repo\__init__.py`],
  [String.raw`__C:\work\a__, then`, String.raw`C:\work\a, then`],
  [String.raw`Edited C:\repo\app.ts, _not_ src\main.ts`, String.raw`Edited C:\repo\app.ts, not src\main.ts`],
  [String.raw`__C:\repo\app.ts__ (see src\main.ts)`, String.raw`C:\repo\app.ts (see src\main.ts)`],
  [String.raw`__C:\work__'s output`, String.raw`C:\work's output`],
  [String.raw`Saved to C:\work\.cache. See docs\a\_b.md.`, String.raw`Saved to C:\work\.cache. See docs\a_b.md.`],
  [`\uFEFF${String.raw`\\server\share is up`}`, String.raw`\\server\share is up`],
  [String.raw`\*not bold\* C:\work\.cache and \*not bold\*`, String.raw`*not bold* C:\work\.cache and *not bold*`],
  [String.raw`**C:\work\.cache** (C:\work\_a).`, String.raw`C:\work\.cache (C:\work\_a).`],
  ["Run `C:\\work\\.cache` now", "Run C:\\work\\.cache now"],
  [`${String.raw`C:\work\.cache` + "\\"}\nnext`, `${String.raw`C:\work\.cache` + "\\"}\nnext`],
];

void test("a Windows path in an agent's message is shown with every backslash the agent wrote", () => {
  for (const [message, shown] of WINDOWS_PATH_MESSAGES) {
    assert.equal(shownText(createElement(markdownModule.AgentMarkdown, { text: message })), shown, message);
  }
});

void test("a local document path keeps its backslashes, bare or as a link's target", () => {
  const path = String.raw`C:\work\.notes\_plan.md`;
  // Prose before a link never pulls the link's target into the path, so its escape still applies.
  const linked = String.raw`C:\a.txt is done, see [plan](docs\a\_b.md)`;
  for (const [text, named] of [[`Read ${path} first`, path], [`[plan](${path})`, path], [linked, String.raw`docs\a_b.md`], [String.raw`[\\build-server](docs\a\_b.md)`, String.raw`docs\a_b.md`]] as const) {
    const markup = renderToStaticMarkup(createElement(markdownModule.AgentMarkdown, { text }));
    assert.equal([...markup.matchAll(/data-chat-path="([^"]*)"/gu)].at(-1)?.[1], named, text);
  }
});

void test("the corpus reader shows a Windows path with every backslash", () => {
  const path = String.raw`C:\work\.cache\_old`;
  for (const wikilinkResolver of [undefined, () => null]) {
    const view = createElement(corpusView.MarkdownView, { markdown: `Saved to ${path}`, ...(wikilinkResolver === undefined ? {} : { wikilinkResolver }) });
    assert.equal(shownText(view), `Saved to ${path}`, String(wikilinkResolver));
  }
});
