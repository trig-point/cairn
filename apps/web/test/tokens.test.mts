import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

const webRoot = resolve(import.meta.dirname, "..");
const stylesCss = readFileSync(resolve(webRoot, "src/styles.css"), "utf8");
const themeCss = readFileSync(resolve(webRoot, "src/shared/ui/theme.css"), "utf8");

function readBlock(source: string, marker: string): string {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing block marker: ${marker}`);
  const openBrace = source.indexOf("{", start);
  assert.notEqual(openBrace, -1, `missing opening brace for ${marker}`);
  let depth = 0;
  for (let index = openBrace; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}") depth -= 1;
    if (depth === 0) return source.slice(openBrace + 1, index);
  }
  throw new Error(`unclosed block for ${marker}`);
}

const rootBlock = readBlock(stylesCss, ":root {");
const mediaDarkBlock = readBlock(readBlock(stylesCss, "@media (prefers-color-scheme: dark)"), ':root:not([data-theme="light"])');
const dataDarkBlock = readBlock(stylesCss, ':root[data-theme="dark"]');
const themeInlineBlock = readBlock(themeCss, "@theme inline");

const rootTokens = [
  "--spacing-scale",
  "--radius",
  "--radius-control",
  "--radius-card",
  "--radius-pill",
  "--diagram-card-radius",
  "--diagram-action-radius",
  "--diagram-chip-radius",
  "--shadow-xs",
  "--shadow-sm",
  "--shadow-md",
  "--shadow-lg",
  "--shadow-floating",
  "--shadow-inset-accent",
  "--z-sticky",
  "--z-dropdown",
  "--z-overlay",
  "--z-modal",
  "--z-toast",
  "--z-tooltip",
  "--z-progress",
  "--code-bg",
  "--code-fg",
  "--code-border",
] as const;

const darkTokens = [
  "--shadow-xs",
  "--shadow-sm",
  "--shadow-md",
  "--shadow-lg",
  "--code-bg",
  "--code-fg",
  "--code-border",
] as const;

const themeMappings = [
  "--radius-control",
  "--radius-card",
  "--radius-pill",
  "--shadow-xs",
  "--shadow-sm",
  "--shadow-md",
  "--shadow-lg",
  "--color-code-bg",
  "--color-code-fg",
  "--color-code-border",
] as const;

void test("styles.css defines semantic radius, shadow, z-index, spacing, and code tokens", () => {
  for (const token of rootTokens) {
    assert.match(rootBlock, new RegExp(`${token}\\s*:`), `missing ${token} in :root`);
  }
  for (const token of darkTokens) {
    assert.match(mediaDarkBlock, new RegExp(`${token}\\s*:`), `missing ${token} in prefers-color-scheme dark block`);
    assert.match(dataDarkBlock, new RegExp(`${token}\\s*:`), `missing ${token} in data-theme="dark" block`);
  }
  for (const token of themeMappings) {
    assert.match(themeInlineBlock, new RegExp(`${token}\\s*:`), `missing ${token} in theme.css @theme inline`);
  }
});

void test("spacing steps compose --spacing-scale and only grow", () => {
  assert.match(rootBlock, /--spacing-scale:\s*1;/u);
  const pxValues: number[] = [];
  for (let step = 1; step <= 6; step += 1) {
    const match = new RegExp(`--spacing-${String(step)}:\\s*calc\\((\\d+(?:\\.\\d+)?)px\\s*\\*\\s*var\\(--ui-zoom\\)\\s*\\*\\s*var\\(--spacing-scale\\)\\);`, "u").exec(rootBlock);
    assert.ok(match !== null, `--spacing-${String(step)} must multiply px by var(--ui-zoom) and var(--spacing-scale)`);
    pxValues.push(Number(match[1]));
  }
  for (let index = 1; index < pxValues.length; index += 1) {
    assert.ok(pxValues[index]! > pxValues[index - 1]!, `spacing step ${String(index + 1)} (${String(pxValues[index])}px) must exceed step ${String(index)} (${String(pxValues[index - 1])}px)`);
  }
});

void test("z-index tokens keep non-decreasing layering order", () => {
  const ordered = ["--z-sticky", "--z-dropdown", "--z-overlay", "--z-modal", "--z-toast", "--z-tooltip", "--z-progress"] as const;
  const values = ordered.map((token) => {
    const match = new RegExp(`${token}:\\s*(\\d+);`, "u").exec(rootBlock);
    assert.ok(match !== null, `missing numeric ${token}`);
    return Number(match[1]);
  });
  for (let index = 1; index < values.length; index += 1) {
    assert.ok(values[index]! >= values[index - 1]!, `${ordered[index]!} must be >= ${ordered[index - 1]!}`);
  }
});

void test("migrated stylesheets use tokens for z-index, box-shadow, and non-zero border-radius", () => {
  const files = [
    "src/app/layout/Shell.css",
    "src/shared/diagram/diagram.css",
    "src/features/tracked-work/map/MapView.css",
    "src/features/settings/fleet/FleetSettingsSection.css",
  ] as const;
  for (const file of files) {
    const css = readFileSync(resolve(webRoot, file), "utf8");
    assert.doesNotMatch(css, /z-index:\s*\d+/u, `${file} has hardcoded z-index`);
    for (const [, value = ""] of css.matchAll(/box-shadow:\s*([^;]+);/gu)) {
      assert.match(value.trim(), /^(?:var\(--[\w-]+\)|none)$/u, `${file} has hardcoded box-shadow: ${value}`);
    }
    for (const [, value = ""] of css.matchAll(/border-radius:\s*([^;]+);/gu)) {
      assert.match(value.trim(), /^(?:var\(--[\w-]+\)|0)$/u, `${file} has hardcoded non-zero border-radius: ${value}`);
    }
  }
});

void test("TokenProof renders every owned token family cleanly", async () => {
  const [tokenProofModule] = await loadWebSsrModules(["/src/shared/tokens/TokenProof.tsx"]) as [
    { TokenProof: typeof import("../src/shared/tokens/TokenProof.tsx").TokenProof },
  ];
  const html = renderToStaticMarkup(createElement(tokenProofModule.TokenProof));
  for (const heading of ["Surfaces and ink", "Type", "Spacing", "Radius", "Shadows", "Layers", "Code", "Diagram"]) {
    assert.ok(html.includes(`<h2>${heading}</h2>`), `TokenProof missing section ${heading}`);
  }
  for (const token of rootTokens.filter((name) => name !== "--spacing-scale")) {
    assert.ok(html.includes(token), `TokenProof missing token ${token}`);
  }
  assert.ok(!html.includes("\u2014"), "TokenProof must not contain em dashes");
});

const fleetCssFiles = [
  "src/features/fleet/overview/FleetOverview.css",
  "src/features/fleet/dashboard/FleetDashboard.css",
  "src/features/fleet/components/FleetRail.css",
  "src/features/fleet/components/GroupBox.css",
  "src/shared/components/NeedsYouStrip.css",
  "src/features/fleet/components/RailRowMenu.css",
] as const;

void test("fleet and needs-you stylesheets contain no ad-hoc color mixes", () => {
  for (const file of fleetCssFiles) {
    const css = readFileSync(resolve(webRoot, file), "utf8");
    assert.ok(!css.includes("color-mix("), `${file} still mixes colors locally`);
    assert.ok(!/border-radius:\s*var\(--radius\);/u.test(css), `${file} still uses the raw radius token`);
  }
  const railRowMenuCss = readFileSync(resolve(webRoot, "src/features/fleet/components/RailRowMenu.css"), "utf8");
  assert.match(railRowMenuCss, /z-index:\s*var\(--z-dropdown\);/u, "RailRowMenu.css z-index must use --z-dropdown");
  assert.match(railRowMenuCss, /box-shadow:\s*var\(--shadow-floating\);/u, "RailRowMenu.css shadow must use --shadow-floating");
  const fleetOverviewCss = readFileSync(resolve(webRoot, "src/features/fleet/overview/FleetOverview.css"), "utf8");
  assert.ok(fleetOverviewCss.includes("box-shadow: var(--shadow-ring-accent);"), "FleetOverview.css highlighted card must use the outer ring token");
});

void test("shared styles define fleet tint edge and bar tokens at their exact mixes", () => {
  for (const definition of [
    "--color-caution-tint: color-mix(in srgb, var(--color-caution) 8%, var(--color-surface));",
    "--color-caution-edge: color-mix(in srgb, var(--color-caution) 45%, var(--color-border));",
    "--color-needs-human-tint: color-mix(in srgb, var(--color-needs-human) 8%, var(--color-surface));",
    "--color-needs-human-edge: color-mix(in srgb, var(--color-needs-human) 45%, var(--color-border));",
    "--color-surface-sunk: color-mix(in srgb, var(--color-surface) 45%, var(--color-bg));",
    "--color-surface-sunk-soft: color-mix(in srgb, var(--color-surface) 60%, var(--color-bg));",
    "--shadow-inset-bar-caution: inset 3px 0 0 var(--color-caution);",
    "--shadow-inset-bar-needs-human: inset 3px 0 0 var(--color-needs-human);",
    "--shadow-ring-accent: 0 0 0 1px var(--color-accent);",
  ]) {
    assert.ok(rootBlock.includes(definition), `:root missing ${definition}`);
  }
  const lightRailTint = "--fleet-rail-needs-tint: color-mix(in srgb, var(--color-needs-human) 7%, var(--color-surface));";
  const darkRailTint = "--fleet-rail-needs-tint: color-mix(in srgb, var(--color-needs-human) 9%, var(--color-surface));";
  assert.ok(rootBlock.includes(lightRailTint), ":root must define the rail tint at 7%");
  assert.ok(!rootBlock.includes(darkRailTint), ":root must not define the rail tint at 9%");
  assert.ok(mediaDarkBlock.includes(darkRailTint), "prefers-color-scheme dark block must lift the rail tint to 9%");
  assert.ok(!mediaDarkBlock.includes(lightRailTint), "prefers-color-scheme dark block must not keep the rail tint at 7%");
  assert.ok(dataDarkBlock.includes(darkRailTint), "data-theme dark block must lift the rail tint to 9%");
  assert.ok(!dataDarkBlock.includes(lightRailTint), "data-theme dark block must not keep the rail tint at 7%");
});
