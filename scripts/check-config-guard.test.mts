import assert from "node:assert/strict";
import test from "node:test";
import { scanSourceTexts } from "./check-config-guard.mts";

const host = ["relay", "example", "com"].join(".");
const workflow = ".github/workflows/install-windows.yml";
const workflowHead = "jobs:\n  windows-uninstall:\n    # Reuses windows-install's Access probe browser on the same guest.\n    env:\n      CAIRN_MODE: cloud\n";
const prefixedOpeners = ["sed -e's|a|b|' input.txt", "re.compile(r's+')", "awk -F's,' '{print}'"];
const cases = [
  { name: "hostnames", inputs: [
    { path: "fixture.txt", sourceText: `# ${host}\nHOST="${host}"\n`, lines: [2] },
    { path: "fixture.mts", sourceText: `// ${host}\nconst host = "${host}";\nimport value from "./value.ts";\n`, lines: [2] },
    { path: workflow, sourceText: `name: Don't read from ${host} today\nenv:\n  HOST: "${host}"\n`, lines: [3] },
  ] },
  { name: "workflow text after a comment apostrophe", inputs: [
    { path: workflow, sourceText: `${workflowHead}    steps:\n${prefixedOpeners.map(control => `      - run: |\n          ${control}\n          echo ok;# the runner's relay is configurable\n          CAIRN_RELAY_HOST='${host}'\n`).join("")}`, lines: [10, 14, 18] },
    { path: workflow, sourceText: `${workflowHead}    runs-on: \${{ fromJSON(inputs.machines == 'cloud' && vars.CAIRN_CLOUD_WINDOWS_HOST_LABELS || '["self-hosted","Windows","cairn-windows-install-guest"]') }}\n`, lines: [] },
  ] },
];
for (const entry of cases) {
  void test(`${entry.name}: rejects fixed values and accepts portable values`, () => {
    for (const { path, sourceText, lines } of entry.inputs) {
      const result = scanSourceTexts([{ path, sourceText }], false);
      assert.deepEqual(result.parseRefusals, [], path);
      const actual = result.hits.map(hit => [hit.path, hit.line, hit.className, hit.detectedValue]);
      assert.deepEqual(actual, lines.map(line => [path, line, "hostname", host]), sourceText);
    }
  });
}

void test("owner identity sentinel tokens produce owner identity hits", () => {
  const workstation = ["owner", "workstation", "sentinel"].join("-");
  const surname = ["owner", "surname", "sentinel"].join("-");
  const handle = ["owner", "handle", "sentinel"].join("-");
  const result = scanSourceTexts([
    { path: "owner-name.txt", sourceText: `${workstation} ${surname}\n` },
    { path: "owner-domain.txt", sourceText: `label = net.${surname}.cairn-connector\nbundle = com.${handle}.aidbhub\n` },
  ], false);
  assert.deepEqual(result.parseRefusals, []);
  const ownerHits = result.hits.filter(hit => hit.className === "owner identity").map(hit => [hit.path, hit.detectedValue]);
  assert.deepEqual(ownerHits, [
    ["owner-name.txt", workstation],
    ["owner-name.txt", surname],
    ["owner-domain.txt", `net.${surname}`],
    ["owner-domain.txt", `com.${handle}`],
  ]);
});
