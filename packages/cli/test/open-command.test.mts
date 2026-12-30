import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { LOCAL_SIGN_IN_FILE_NAME, LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_PATH, LOCAL_SIGN_IN_REPAIR, PERSON_CHECK_RECOVERY_FILE_NAME, PERSON_CHECK_RECOVERY_FLAG } from "@cairn/contract";
import { configSchema, resolveFleetStatePath } from "@cairn/contract/config";
import { startSidecar } from "@cairn/sidecar";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { runOpenCommand } from "../src/open-command.ts";

async function world(context: TestContext, answer: { status: number; body: object }, opens: boolean, local = false) {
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
  const environment = { HOME: home, XDG_CONFIG_HOME: home, XDG_STATE_HOME: home, APPDATA: home };
  const built = buildInstallConfig({ role: "host", nodeId: "open-host", environment,
    ...(local ? { hostMode: "local" } as const : { browserOrigin: "https://127.0.0.1", tunnelName: "none" }) });
  await writeFile(join(home, "cairn", "config.json"), JSON.stringify({ ...built, sidecar: { ...built.sidecar, port: address.port, authToken: "passphrase-of-this-test" } }), { mode: 0o600 });
  const opened: string[] = [];
  const printed: string[] = [];
  const run = (args: readonly string[] = []) => runOpenCommand(args, {
    environment, signal: new AbortController().signal,
    browser: { open: url => { opened.push(url); return Promise.resolve(opens); }, highlight: text => text },
    print: line => { printed.push(line); }, warn: line => { printed.push(line); },
  });
  return { run, asked, opened, printed, environment, stop: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}

const granted = { status: 200, body: { code: "one-time-code", origin: "http://localhost:4319" } };

void test("cairn open opens the page with the code and prints neither", async context => {
  const opening = await world(context, granted, true);
  assert.equal(await opening.run(), 0);
  assert.deepEqual(opening.asked, ["Bearer passphrase-of-this-test"]);
  assert.deepEqual(opening.opened, ["http://localhost:4319/signin#code=one-time-code"]);
  assert.deepEqual(opening.printed, ["Opened Cairn in your browser."]);
});

void test("cairn open writes a code-bound recovery permit only on a local install", async context => {
  const worldLocal = await world(context, granted, true, true);
  assert.equal(await worldLocal.run([PERSON_CHECK_RECOVERY_FLAG]), 0);
  assert.deepEqual(worldLocal.opened, ["http://localhost:4319/signin#code=one-time-code"]);
  const permitPath = (environment: NodeJS.ProcessEnv) => join(dirname(resolveFleetStatePath(undefined, environment)), PERSON_CHECK_RECOVERY_FILE_NAME);
  assert.equal(await readFile(permitPath(worldLocal.environment), "utf8"), createHash("sha256").update("one-time-code").digest("base64url"));
  const web = await world(context, granted, true);
  assert.equal(await web.run([PERSON_CHECK_RECOVERY_FLAG]), 1);
  assert.deepEqual(web.asked, []);
  await assert.rejects(readFile(permitPath(web.environment), "utf8"), { code: "ENOENT" });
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
  const unreadableReply = { error: LOCAL_SIGN_IN_REPAIR };
  assert.deepEqual(Object.keys(unreadableReply), ["error"]);
  const unreadable = await world(context, { status: 503, body: unreadableReply }, true);
  assert.equal(await unreadable.run(), 1);
  assert.deepEqual(unreadable.printed, [LOCAL_SIGN_IN_REPAIR]);
  assert.deepEqual(unreadable.opened, []);
});

void test("cairn open names a host that does not answer by its error code only", async context => {
  const gone = await world(context, granted, true);
  await gone.stop();
  assert.equal(await gone.run(), 1);
  assert.deepEqual(gone.printed, ["Cairn's host is not answering on this computer (ECONNREFUSED)."]);
});

void test("cairn open recovers a damaged sign-in file and tells the operator how to recover an unreadable one", async context => {
  const home = await mkdtemp(join(tmpdir(), "cairn-open-repair-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  for (const damage of ["damaged", "unreadable"] as const) {
    const root = join(home, damage);
    const environment = { HOME: root, XDG_CONFIG_HOME: root, XDG_STATE_HOME: root, APPDATA: root };
    const configDirectory = join(root, "cairn");
    await mkdir(configDirectory, { recursive: true });
    const path = join(configDirectory, LOCAL_SIGN_IN_FILE_NAME);
    if (damage === "damaged") await writeFile(path, "{", { mode: 0o600 });
    else await mkdir(path);
    const built = buildInstallConfig({ role: "host", nodeId: "open-host", browserOrigin: "https://127.0.0.1", tunnelName: "none", environment });
    const sidecarConfig = { ...built.sidecar, authToken: "passphrase-of-this-test", port: 0 };
    const sidecar = await startSidecar(configSchema.parse({ ...built, sidecar: sidecarConfig }).sidecar, { localSignIns: { path } });
    try {
      await writeFile(join(configDirectory, "config.json"), JSON.stringify({ ...built, sidecar: { ...sidecarConfig, port: sidecar.address.port } }), { mode: 0o600 });
      const printed: string[] = [];
      const signedIn: boolean[] = [];
      const run = () => runOpenCommand([], {
        environment, signal: new AbortController().signal,
        browser: { open: async address => {
          const { origin, hash } = new URL(address);
          const code = new URLSearchParams(hash.slice(1)).get("code");
          assert.ok(code);
          const redeemed = await fetch(origin + LOCAL_SIGN_IN_PATH, {
            method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ code }),
          });
          assert.equal(redeemed.status, 200, damage);
          const { signIn } = await redeemed.json() as { signIn: string };
          const reading = await fetch(origin + LOCAL_SIGN_IN_PATH, { headers: { [LOCAL_SIGN_IN_HEADER]: signIn } });
          signedIn.push(reading.ok && (await reading.json() as { person: boolean }).person);
          return true;
        }, highlight: text => text },
        print: line => printed.push(line), warn: line => printed.push(line),
      });
      if (damage === "unreadable") {
        assert.equal(await run(), 1);
        assert.deepEqual(printed.splice(0), [LOCAL_SIGN_IN_REPAIR]);
        assert.deepEqual(signedIn, []);
        await rename(path, path + ".backup");
      }
      assert.equal(await run(), 0, damage);
      assert.deepEqual(signedIn, [true], damage);
      assert.deepEqual(printed, ["Opened Cairn in your browser."]);
    } finally {
      await sidecar.close();
    }
  }
});
