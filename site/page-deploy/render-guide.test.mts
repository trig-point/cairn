import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { GITHUB_HOST } from "../../packages/contract/src/config.ts";
import { renderGuide, stageDownloadPage } from "./render-guide.mts";
import { INTERNAL_CLOSE, INTERNAL_OPEN } from "../../scripts/release-notes.mts";
// CI names only this file in this folder, so the front page cases run through it.
import "./publish-home.test.mts";

const diagram = '```mermaid\nflowchart TD\n  Start["A & <B>"] --> End\n```';

void test("the public guide keeps only published anchors and public links, and reports problems to the operator", () => {
  const documents = new Map([
    ["docs/wiki/onboarding.md", '# Install\n\n[Start](install/start.md?mode=host#choose-a-host) [Duplicate](install/start.md#choose-a-host-1) [Delimiter](install/odd%3Fref%3Dother%23tail.md#odd) [Removed](install/start.md#filing-bugs) [Encoded private](https://github.com/%74rig-point/%63airn) [Dotted private](https://github.com./trig-point/cairn) [Git private](https://github.com/trig-point/cairn.git) [Missing](install/missing.md) [Internal](architecture.md) [Bad anchor](install/start.md#absent) [Private](https://github.com/trig-point/cairn) [Unsafe](javascript:alert%281%29) [Malformed](http://[broken) [Encoded](install/%73tart.md#choose-a-host)\n\n[Public](https://nodejs.org/)\n\nOpen a [GitHub issue](https://github.com/trig-point/cairn/issues/new) if it fails.\n\n<a href="https://github.com/trig-point/cairn">Raw private link</a>'],
    ["docs/wiki/install/start.md", '# Start\n\n[Overview](../onboarding.md#install)\n\n## Choose a **host**\n\n## Choose a host\n\n[Here](#choose-a-host)\n\n```sh\ncairn setup\n```\n\n- ## Filing bugs\n\n  Open a GitHub issue.'],
    ["docs/wiki/install/odd?ref=other#tail.md", '# Odd'],
  ]);
  const pages = renderGuide(documents, "a".repeat(40));
  assert.deepEqual([...pages.keys()], ["guide/onboarding.html", "guide/install/start.html", "guide/install/odd?ref=other#tail.html"]);
  const links = new Map<string, string[]>();
  const anchors = new Map<string, Set<string>>();
  for (const [path, html] of pages) {
    const found: string[] = [];
    const ids = new Set<string>();
    function visit(node: DefaultTreeAdapterTypes.Node): void {
      if ("tagName" in node) { const id = node.attrs.find(attribute => attribute.name === "id"); if (id !== undefined) ids.add(id.value); }
      if ("tagName" in node && node.tagName === "a") found.push(node.attrs.find(attribute => attribute.name === "href")!.value);
      if ("childNodes" in node) node.childNodes.forEach(visit);
    }
    visit(parse(html));
    links.set(path, found);
    anchors.set(path, ids);
    assert.doesNotMatch(html, /href="[^"]*(?:github|missing|architecture|absent|javascript)|Open a/u);
    assert.match(html, /Report problems directly to the operator\./u);
  }
  for (const [path, destinations] of links) for (const href of destinations) {
    const target = new URL(href, `https://127.0.0.1/${path.split("/").map(encodeURIComponent).join("/")}`);
    if (target.origin === "https://127.0.0.1" && target.hash) assert.ok(anchors.get(decodeURIComponent(target.pathname.slice(1)))?.has(decodeURIComponent(target.hash.slice(1))), `${path}: ${href}`);
  }
  assert.deepEqual(links.get("guide/onboarding.html"), ["/", "/guide/onboarding.html", "install/start.html?mode=host#choose-a-host", "install/start.html#choose-a-host-1", "install/odd%3Fref%3Dother%23tail.html#odd", "install/start.html#choose-a-host", "https://nodejs.org/"]);
  assert.deepEqual(links.get("guide/install/start.html"), ["/", "/guide/onboarding.html", "../onboarding.html#install", "start.html#choose-a-host"]);
  assert.match(pages.get("guide/install/start.html")!, /id="choose-a-host-1"/u);
  assert.match(pages.get("guide/install/start.html")!, /<code class="language-sh">cairn setup/u);
  for (const input of [new Map(), new Map([["docs/wiki/onboarding.md", "# Install"]]), new Map([...documents, ["docs/wiki/install/start.md", " "]])]) assert.throws(() => renderGuide(input, "a".repeat(40)), /missing|empty/u);
});

void test("only pages with Mermaid fences load Mermaid and keep the diagram source as text", () => {
  const pages = renderGuide(new Map([
    ["docs/wiki/onboarding.md", "# Install"],
    ["docs/wiki/install/start.md", `${diagram}\n\n\`\`\`sh\nprintf '<x>'\n\`\`\``],
  ]), "base");
  const html = pages.get("guide/install/start.html")!;
  assert.ok(html.includes('<pre class="mermaid">flowchart TD\n  Start["A &amp; &lt;B&gt;"] --&gt; End</pre>'));
  assert.ok(html.includes(`<pre><code class="language-sh">printf '&lt;x&gt;'\n</code></pre>`));
  assert.ok(html.includes('<script src="/guide/mermaid.min.js"></script>'));
  const initializer = /<script>([^<]*)<\/script>/u.exec(html)?.[1];
  assert.ok(initializer);
  for (const { dark, theme } of [{ dark: true, theme: "dark" }, { dark: false, theme: "default" }]) {
    const configs: unknown[] = [];
    let runs = 0;
    runInNewContext(initializer, {
      matchMedia(query: string) {
        assert.equal(query, "(prefers-color-scheme: dark)");
        return { matches: dark };
      },
      mermaid: {
        initialize(config: Record<string, unknown>) { configs.push({ ...config }); },
        run() { runs++; },
      },
    });
    assert.deepEqual(configs, [{ startOnLoad: false, securityLevel: "strict", theme }]);
    assert.equal(runs, 1);
  }
  assert.equal(pages.get("guide/onboarding.html"), `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="cairn-build" content="base"><title>Install</title><link rel="stylesheet" href="/guide/style.css"></head><body><main><nav><a href="/">Downloads</a> · <a href="/guide/onboarding.html">Install guide</a></nav><h1 id="install">Install</h1>
<footer>Build <code>base</code>. Report problems directly to the operator.</footer></main></body></html>
`);
});

void test("staging ships Mermaid only for diagram pages and rejects a missing required asset", context => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-guide-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const missing = join(directory, "missing-mermaid.js");
  const fixture = join(directory, "mermaid-fixture.js");
  writeFileSync(fixture, "/* fixture */\n");

  function stage(name: string, markdown: string, asset: string): string {
    const destination = join(directory, name);
    const responses = new Map([
      ["site/downloads/index.html", "<main>Downloads</main>"],
      ["docs/wiki/install", JSON.stringify([{ type: "file", path: "docs/wiki/install/start.md" }])],
      ["docs/wiki/onboarding.md", "# Install\n\n[Install with an agent](../install-with-an-agent.md) and [Features](features.md#managed-lanes)."],
      ["docs/wiki/install/start.md", markdown],
      ["docs/install-with-an-agent.md", "# Install with an agent\n\n[Install overview](wiki/onboarding.md)"],
      ["docs/wiki/features.md", "# Features\n\n## Managed lanes"],
    ]);
    stageDownloadPage(destination, "base", "trig-point/cairn", "downloads", args => {
      const path = args.at(-1)!.replace(/^repos\/trig-point\/cairn\/contents\//u, "").split("?")[0]!;
      assert.ok(responses.has(path), `Unexpected request: ${path}`);
      return responses.get(path)!;
    }, template => template, () => "", [], asset);
    return join(destination, "guide", "mermaid.min.js");
  }

  assert.equal(existsSync(stage("plain", "# Start", fixture)), false);
  assert.equal(existsSync(stage("empty-fence", "# Start\n\n```\n```", missing)), false);
  assert.equal(readFileSync(stage("diagram", diagram, fixture), "utf8"), "/* fixture */\n");
  assert.throws(() => stage("missing", diagram, missing), { path: missing });

  const guide = join(directory, "plain", "guide");
  const onboarding = readFileSync(join(guide, "onboarding.html"), "utf8");
  assert.match(onboarding, /href="install-with-an-agent\.html">Install with an agent/u);
  assert.match(onboarding, /href="features\.html#managed-lanes">Features/u);
  assert.match(readFileSync(join(guide, "install-with-an-agent.html"), "utf8"), /href="onboarding\.html">Install overview/u);
  assert.match(readFileSync(join(guide, "features.html"), "utf8"), /id="managed-lanes"/u);
});

void test("the guide and the release notes remove links to the next address of the private repository", context => {
  const directory = mkdtempSync(join(tmpdir(), "release-page-next-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const link = `[Change](https://${GITHUB_HOST}/TideWaiter/Harborwall/pull/2)`;
  stageDownloadPage(directory, "base", "trig-point/cairn", "downloads", args => {
    const path = args.at(-1)!;
    if (path.includes("/docs/wiki/install?")) return JSON.stringify([{ type: "file", path: "docs/wiki/install/start.md" }]);
    return path.includes("index.html") ? "<main>Downloads</main>" : link;
  }, template => template, () => "", [{ tag_name: "v2", target_commitish: "base", body: link }]);
  for (const page of [["releases", "index.html"], ["guide", "onboarding.html"]]) {
    const html = readFileSync(join(directory, ...page), "utf8");
    assert.match(html, /<p>Change<\/p>/u);
    assert.doesNotMatch(html, /harborwall/iu);
  }
});

void test("the release page folds internal changes and drops other HTML", context => {
  const directory = mkdtempSync(join(tmpdir(), "release-page-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const body = `### New\n\n- A button ([#2](https://${GITHUB_HOST}/trig-point/cairn/pull/2))\n\n<div>raw</div>\n\n${INTERNAL_OPEN}\n\n- A watcher\n\nEvery change on GitHub: [v1...v2](https://${GITHUB_HOST}/trig-point/cairn/compare/v1...v2)\n\n${INTERNAL_CLOSE}`;
  stageDownloadPage(directory, "base", "trig-point/cairn", "downloads", args => {
    const path = args.at(-1)!;
    if (path.includes("/docs/wiki/install?")) return JSON.stringify([{ type: "file", path: "docs/wiki/install/start.md" }]);
    return path.includes("index.html") ? "<main>Downloads</main>" : "# Page";
  }, template => template, () => "", [{ tag_name: "v2", target_commitish: "base", body }]);
  const page = readFileSync(join(directory, "releases", "index.html"), "utf8");
  assert.match(page, /<details>\n<summary>Changes with nothing new for users<\/summary>[\s\S]*<li>A watcher<\/li>[\s\S]*Every change on GitHub: v1\.\.\.v2<\/p>\n<\/details>/u);
  assert.match(page, /<li>A button \(#2\)<\/li>/u);
  assert.doesNotMatch(page, /<div>|raw/u);
});
