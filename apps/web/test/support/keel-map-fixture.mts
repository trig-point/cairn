import { readKeel, type KeelRead } from "@cairn/contract/keel";

import type { KeelSection, KeelSections } from "../../src/shared/keel-map/keelMap.ts";

const entry = (task: string, dependsOn: readonly string[], ticket: string | null = null) => ({ task, ticket, noPr: null, dependsOn, complexity: null, gate: null });
const block = { version: 1, tasks: [
  entry("1.1", []), entry("1.2", []), entry("1.3", ["1.1"]),
  entry("2.1", ["1.1", "1.2"], "CAI-1"), entry("2.2", ["2.1", "1.1"]), entry("2.3", []),
] };
/** Alpha spans waves 1 and 2, 1.1 and 1.2 both feed 2.1, 1.1 to 2.2 skips the critical path, and 2.3 has no edge. */
const document = [
  "## 1. Alpha", "", "- [x] 1.1 First", "- [x] 1.2 Second", "- [ ] 1.3 Third", "",
  "## 2. Beta", "", "- [ ] 2.1 Fourth", "- [ ] 2.2 Fifth", "- [ ] 2.3 Alone", "",
  "## Keel", "", "```json keel", JSON.stringify(block), "```", "",
].join("\n");

export const alpha = { id: "alpha", label: "Alpha" };
export const beta = { id: "beta", label: "Beta" };

export const sectionsOf = (pairs: readonly (readonly [string, KeelSection])[]): KeelSections => ({ byTask: new Map(pairs), unassigned: { id: "none", label: "No section" } });
export const fixtureSections = sectionsOf([["1.1", alpha], ["1.2", alpha], ["1.3", alpha], ["2.1", beta], ["2.2", beta], ["2.3", beta]]);

export function readFixture(): Extract<KeelRead, { status: "read" }> {
  const read = readKeel(document, null);
  if (read.status !== "read") throw new Error(`The keel map fixture did not read: ${JSON.stringify(read)}`);
  return read;
}
