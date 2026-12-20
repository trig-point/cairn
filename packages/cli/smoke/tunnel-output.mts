import assert from "node:assert/strict";

function assertTunnelOutput(printed: readonly string[]): void {
  const tunnelLines = printed.filter((line) => line.startsWith("tunnel:"));
  assert.ok(tunnelLines.length > 0, "tunnel output must report registered or waiting");
  for (const line of tunnelLines) {
    assert.match(line, /^tunnel: (?:registered|waiting)\b/u);
    assert.doesNotMatch(line, /running|connected|healthy/iu);
  }
}

export function assertTunnelStepResult(result: Readonly<{ status: string; reason?: string }>, printed: readonly string[], tunnelLabel: string): void {
  for (const line of printed) {
    if (/\btunnel\b/iu.test(line)) assert.doesNotMatch(line, /running|connected|healthy/iu);
  }
  if (result.status === "written") {
    assertTunnelOutput(printed);
    return;
  }
  if (result.status === "refused") {
    assert.equal(typeof result.reason, "string", "refused tunnel step must name its readiness failure");
    const reason = result.reason!;
    const marker = "required services not running:";
    assert.ok(reason.includes(marker), "refused tunnel step must report required services not running");
    const missing = reason.slice(reason.indexOf(marker) + marker.length).split(";")[0]!.split(",").map((name) => name.trim());
    assert.ok(missing.includes(tunnelLabel), `refused tunnel step must name ${tunnelLabel} in the not-running service list`);
    return;
  }
  assert.fail(`unexpected tunnel step status: ${JSON.stringify(result.status)}`);
}
