import dns from "node:dns";
import { pbkdf2 } from "node:crypto";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { mock } from "node:test";
import { mockTelemetryGit } from "./telemetry-git-fixture.mts";

const root = process.env.CAIRN_TELEMETRY_PROBE_ROOT;
if (root && process.env.CAIRN_TELEMETRY_SCENARIO === "dns") {
  const originalLookup = dns.lookup;
  Object.defineProperty(dns, "lookup", { value: (...argumentsList: unknown[]) => {
    pbkdf2("fixture", "fixture", 2_147_483_647, 32, "sha512", () => {});
    const result: unknown = Reflect.apply(originalLookup, dns, argumentsList);
    writeFileSync(join(root, "dns-started.json"), JSON.stringify({
      nativeLookup: process.getActiveResourcesInfo().includes("GetAddrInfoReqWrap"),
    }));
    return result;
  } });
}
const scenario = process.env.CAIRN_TELEMETRY_SCENARIO;
if (scenario === "clock") {
  process.once("exit", mockTelemetryGit(mock, { kind: "clock" }));
} else if (["stepped", "dns", "git"].includes(scenario ?? "") && process.channel === undefined) {
  // The parent spends the budget by writing a line. The transport child inherits this preload but has an IPC channel and no stdin pipe.
  process.once("exit", mockTelemetryGit(mock, scenario === "git" ? { kind: "stalled" } : { kind: "clock" }));
  process.stdin.unref();
  process.stdin.once("data", () => mock.timers.tick(2_000));
} else if (root && scenario === "invalid") {
  process.once("exit", mockTelemetryGit(mock, { kind: "unexpected", marker: join(root, "git-started") }));
}
syncBuiltinESMExports();
