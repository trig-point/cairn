import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { runOpenCommand } from "../src/open-command.ts";

async function world(context: TestContext, answer: { status: number; body: object }, opens: boolean) {
  const home = await mkdtemp(join(tmpdir(), "cairn-open-"));
  const asked: Array<string | undefined> = [];
  const server = createServer((request, response) => {
    asked.push(request.headers.authorization);
    response.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => { server.close(); await rm(home, { recursive: true, force: true }); });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  await mkdir(join(home, "cairn"), { recursive: true });
  const built = buildInstallConfig({ role: "host", nodeId: "open-host", browserOrigin: "https://127.0.0.1", tunnelName: "none", environment: { HOME: home, XDG_CONFIG_HOME: home, XDG_STATE_HOME: home } });
  await writeFile(join(home, "cairn", "config.json"), JSON.stringify({ ...built, sidecar: { ...built.sidecar, port: address.port, authToken: "passphrase-of-this-test" } }), { mode: 0o600 });
  const opened: string[] = [];
  const printed: string[] = [];
  const run = () => runOpenCommand([], {
    environment: { HOME: home, XDG_CONFIG_HOME: home, XDG_STATE_HOME: home, APPDATA: home }, signal: new AbortController().signal,
    browser: { open: url => { opened.push(url); return Promise.resolve(opens); }, highlight: text => text },
    print: line => { printed.push(line); }, warn: line => { printed.push(line); },
  });
  return { run, asked, opened, printed, stop: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}

const granted = { status: 200, body: { code: "one-time-code", origin: "http://localhost:4319" } };

void test("cairn open opens the page with the code and prints neither", async context => {
  const opening = await world(context, granted, true);
  assert.equal(await opening.run(), 0);
  assert.deepEqual(opening.asked, ["Bearer passphrase-of-this-test"]);
  assert.deepEqual(opening.opened, ["http://localhost:4319/signin#code=one-time-code"]);
  assert.deepEqual(opening.printed, ["Opened Cairn in your browser."]);
});

void test("cairn open prints address and code on separate lines when no browser opens, and the host's reason when refused", async context => {
  const none = await world(context, granted, false);
  assert.equal(await none.run(), 0);
  assert.equal(none.printed.length, 2);
  assert.ok(none.printed[0]!.includes("http://localhost:4319") && !none.printed[0]!.includes("one-time-code"));
  assert.equal(none.printed[1], "one-time-code");
  const refused = await world(context, { status: 409, body: { error: "Another program answers on this port at localhost" } }, true);
  assert.equal(await refused.run(), 1);
  assert.deepEqual(refused.printed, ["Another program answers on this port at localhost"]);
  assert.deepEqual(refused.opened, []);
});

void test("cairn open names a host that does not answer by its error code only", async context => {
  const gone = await world(context, granted, true);
  await gone.stop();
  assert.equal(await gone.run(), 1);
  assert.deepEqual(gone.printed, ["Cairn's host is not answering on this computer (ECONNREFUSED)."]);
});
