import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { runEndpointCommand } from "../src/cliproxy-endpoint-command.ts";
import type { ModelGatewayDockerAdapter } from "../src/model-gateway-runtime.ts";

void test("an endpoint command refuses bad arguments without echoing them", async () => {
  const typed = "sk-typed-by-mistake";
  const adapter = { run: () => Promise.reject(new Error("Docker was reached")) } as unknown as ModelGatewayDockerAdapter;
  const rows: ReadonlyArray<readonly [readonly string[], number]> = [
    [["add", "local", "--key", typed], 2], [["key", "local", typed], 2], [["add", "local", "--base-url", "https://example.test"], 2],
    [["change", "local"], 2], [["add", "local", "--base-url", "https://u:" + typed + "@example.test", "--model", "m"], 1],
  ];
  for (const [args, code] of rows) {
    const lines: string[] = [];
    const environment = { HOME: join(tmpdir(), "cairn-endpoint-none") };
    assert.equal(await runEndpointCommand(args, { environment, adapter, print: line => { lines.push(line); } }), code, args.join(" "));
    assert.equal(lines.join("\n").includes(typed), false);
  }
});
