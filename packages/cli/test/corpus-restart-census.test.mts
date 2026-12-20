import assert from "node:assert/strict";
import test, { mock } from "node:test";
import fc from "fast-check";
import { parseCorpusCensus, selectCorpusOwners } from "../src/corpus-restart-census.ts";
import { launchFixture } from "./support/corpus-launch-fixture.mts";

mock.module("../src/mcp-mux-runtime.ts", { namedExports: { verifyPinnedMux: ({ environment }: { environment: { HOME: string } }) =>
  Promise.resolve(`${environment.HOME}/.local/share/cairn/tools/mcp-mux/0.31.0/darwin-arm64/mcp-mux`) } });
const { deriveCorpusLaunch } = await import("../src/corpus-launch.ts");
const row = { server_id: "isolated-0123456789abcdef", owner_generation: "original-generation", command: "/installed/node",
  args: ["/installed/packages/mcp/dist/server.mjs"], cwd: "/project", upstream_live: true, upstream_pid: 110,
  materialization_state: "READY", finalization_error: "" };
const status = { daemon: true, engine_name: "mcp-mux", pid: 100, daemon_generation: "daemon-generation",
  owner_count: 1, servers: [row], shutting_down: false, maintenance_error_code: "", maintenance: [] };
const list = [{ ...row, engine_name: "mcp-mux" }];
function refuses(result: unknown, reason: string, stage = "census"): void {
  assert.deepEqual(result, { ok: false, exitCode: 1, stage, reason });
}

void test("R1 complete full-ID and exact-argv join rejects omitted, truncated and fallback lists", () => {
  const second = { ...row, server_id: "isolated-fedcba9876543210" };
  const two = { ...status, owner_count: 2, servers: [row, second] };
  refuses(parseCorpusCensus(two, list), "Incomplete mux list");
  refuses(parseCorpusCensus(two, [list[0], list[0]]), "Duplicate owner ID");
  refuses(parseCorpusCensus({ ...two, servers: [row, row] }, [list[0], list[0]]), "Duplicate owner ID");
  assert.equal(parseCorpusCensus(two, [{ ...second, engine_name: "mcp-mux" }, list[0]]).ok, true);
});

void test("R1 explicit independent zero census and reset remain distinct from missing evidence", () => {
  const zero = { daemon: true, engine_name: "mcp-mux", pid: 200, daemon_generation: "zero-daemon", owner_count: 0,
    servers: [], shutting_down: false, maintenance_error_code: "", maintenance: [] };
  for (const empty of [[], null]) assert.deepEqual(parseCorpusCensus(zero, empty), { ok: true, value: { pid: 200, daemonGeneration: "zero-daemon", owners: [] } });
  for (const empty of [undefined, {}, { servers: [], note: "fallback" }]) refuses(parseCorpusCensus(zero, empty), "Incomplete mux list");
  assert.equal(parseCorpusCensus(status, list).ok, true);
  refuses(parseCorpusCensus(undefined, undefined), "Expected an object");
  assert.equal(parseCorpusCensus(zero, null).ok, true);
});

void test("R2 property: selection equals every independent exact launch across CWDs or refuses the reserved namespace", async () => {
  const fixture = await launchFixture();
  try {
    const definition = await deriveCorpusLaunch({ ...fixture.inputs, platform: "darwin", architecture: "arm64" });
    const expected = { command: definition.registration.args.at(-2)!, args: [definition.registration.args.at(-1)!] };
    fc.assert(fc.property(fc.array(fc.record({ kind: fc.integer({ min: 0, max: 4 }),
      cwd: fc.constantFrom("/first project", "/second project", "/third") }), { maxLength: 30 }), seeds => {
      const target = seeds.map((seed, index) => ({ ...row, server_id: `isolated-${index.toString(16).padStart(16, "0")}`, cwd: seed.cwd,
        command: seed.kind === 1 ? `${expected.command}-near` : expected.command,
        args: seed.kind === 2 ? [...expected.args, "extra"] : seed.kind === 3 ? [`${expected.args[0]}.old`] : [...expected.args],
        ...(seed.kind === 4 ? { owner_generation: "" } : {}) }));
      const parsed = parseCorpusCensus({ ...status, owner_count: target.length, servers: target }, target.map(owner => ({ ...owner, engine_name: "mcp-mux" })));
      const exactIds = seeds.flatMap((seed, index) => seed.kind === 0 ? [`isolated-${index.toString(16).padStart(16, "0")}`] : []);
      const hasMismatch = seeds.some(seed => seed.kind !== 0);
      if (!parsed.ok) { assert.equal(seeds.some(seed => seed.kind === 4), true); refuses(parsed, "Invalid owner generation"); return; }
      const selected = selectCorpusOwners(parsed.value, expected);
      if (hasMismatch) refuses(selected, "Unexpected owner launch", "selection");
      else { assert.equal(selected.ok, true); if (selected.ok) assert.deepEqual(selected.value.map(owner => owner.server_id), exactIds); }
    }), { numRuns: 200 });
    const census = { pid: 100, daemonGeneration: "generation", owners: [{ ...row, ...expected }] };
    assert.equal(selectCorpusOwners(census, expected).ok, true);
    for (const invalid of [{ command: "relative", args: expected.args }, { ...expected, args: [] }, { ...expected, args: ["relative"] },
      { ...expected, args: [...expected.args, "extra"] }]) refuses(selectCorpusOwners(census, invalid), "Invalid expected launch", "selection");
    refuses(selectCorpusOwners({ ...census, owners: [census.owners[0]!, census.owners[0]!] }, expected), "Duplicate owner ID", "selection");
    for (const args of [undefined, null, {}, [3]]) refuses(selectCorpusOwners(census,
      { ...expected, args } as unknown as typeof expected), "Invalid expected launch", "selection");
  } finally { await fixture.cleanup(); }
});
