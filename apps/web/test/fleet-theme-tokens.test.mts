import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const webRoot = resolve(import.meta.dirname, "..");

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
});

void test("shared styles define fleet tint edge and bar tokens at their exact mixes", () => {
  const stylesCss = readFileSync(resolve(webRoot, "src/styles.css"), "utf8");
  for (const definition of [
    "--color-caution-tint: color-mix(in srgb, var(--color-caution) 8%, var(--color-surface));",
    "--color-caution-edge: color-mix(in srgb, var(--color-caution) 45%, var(--color-border));",
    "--color-needs-human-tint: color-mix(in srgb, var(--color-needs-human) 8%, var(--color-surface));",
    "--color-needs-human-edge: color-mix(in srgb, var(--color-needs-human) 45%, var(--color-border));",
    "--color-surface-sunk: color-mix(in srgb, var(--color-surface) 45%, var(--color-bg));",
    "--color-surface-sunk-soft: color-mix(in srgb, var(--color-surface) 60%, var(--color-bg));",
    "--fleet-rail-needs-tint: color-mix(in srgb, var(--color-needs-human) 7%, var(--color-surface));",
    "--shadow-inset-bar-caution: inset 3px 0 0 var(--color-caution);",
    "--shadow-inset-bar-needs-human: inset 3px 0 0 var(--color-needs-human);",
    "--step--2: calc(10.5px * var(--ui-zoom));",
  ]) {
    assert.ok(stylesCss.includes(definition), `styles.css missing ${definition}`);
  }
  const darkRailTint = "--fleet-rail-needs-tint: color-mix(in srgb, var(--color-needs-human) 9%, var(--color-surface));";
  assert.equal(stylesCss.split(darkRailTint).length - 1, 2, "both dark blocks must lift the rail tint to 9%");
});
