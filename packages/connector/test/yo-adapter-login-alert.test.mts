import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ASK_COMMAND_DEADLINE_MILLISECONDS } from "@cairn/contract/connect-retry";

import { ASK_CHILD_MILLISECONDS, createLoginAlert, serviceLoginAlert } from "../src/yo-adapter/login-alert.ts";

void test("concurrent expiry and restart share one ask until success withdraws it", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "yo-login-alert-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const posted: string[] = [];
  const withdrawn: string[] = [];
  const start = () => createLoginAlert({
    check: () => Promise.resolve("absent"),
    statePath: join(directory, "alert.json"),
    post: (id) => { posted.push(id); return Promise.resolve(); },
    withdraw: (id) => { withdrawn.push(id); return Promise.resolve(); },
    log: (message) => assert.fail(message),
  });
  const first = start();
  await Promise.all([first.expired(), first.expired()]);
  const restarted = start();
  await restarted.expired();
  assert.equal(posted.length, 1);
  await restarted.recovered();
  assert.deepEqual(withdrawn, posted);
  await restarted.expired();
  assert.equal(posted.length, 2);
  assert.notEqual(posted[0], posted[1]);
});

void test("a failed ask is logged and retry after restart reuses its ID", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "yo-login-alert-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const messages: string[] = [];
  const attempts: string[] = [];
  const options = {
    check: () => Promise.resolve("absent" as const),
    statePath: join(directory, "alert.json"),
    post: (id: string) => {
      attempts.push(id);
      return attempts.length === 1 ? Promise.reject(new Error("simulated failure")) : Promise.resolve();
    },
    withdraw: () => Promise.resolve(),
    log: (message: string) => { messages.push(message); },
  };
  const first = createLoginAlert(options);
  await first.expired();
  assert.deepEqual(messages, ["review-adapter: yo-login-ask-post-failed (post-failed)"]);
  await createLoginAlert(options).expired();
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
});

void test("a failed ask is posted again at a later expiry under the same ID, once", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "yo-login-alert-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const attempts: string[] = [];
  const alert = createLoginAlert({
    check: () => Promise.resolve("absent"),
    statePath: join(directory, "alert.json"),
    post: (id) => {
      attempts.push(id);
      return attempts.length === 1 ? Promise.reject(new Error("simulated failure")) : Promise.resolve();
    },
    withdraw: () => Promise.resolve(),
    log: () => undefined,
  });
  await Promise.all([alert.expired(), alert.expired(), alert.expired()]);
  assert.equal(attempts.length, 1);
  await alert.expired();
  await alert.expired();
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
});

void test("an open ask read from the ask command is not posted again", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "yo-login-cli-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const saved = "11111111-2222-4333-8444-555555555555";
  await writeFile(join(directory, "review-adapter-yo-login.json"), JSON.stringify({ id: saved, posted: false }));
  const operations: string[][] = [];
  await serviceLoginAlert({
    cliPath: "/fake/cairn", stateDirectory: directory, log: (message) => assert.fail(message),
    invoke(_path, args) { operations.push(args); return Promise.resolve({ stdout: '{"status":"open"}' }); },
  }).expired();
  assert.deepEqual(operations, [["ask", "get", saved]]);
});


void test("the service uses only the injected CLI path and requires an ask link", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "yo-login-cli-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const paths: string[] = [];
  const operations: string[][] = [];
  const logs: string[] = [];
  let body = "";
  let stdout = "";
  const service = () => serviceLoginAlert({
    cliPath: "/fake/cairn",
    machine: "synthetic-mac",
    stateDirectory: directory,
    async invoke(path, args) {
      paths.push(path);
      if (path !== "/fake/cairn") throw new Error("Unexpected CLI path");
      operations.push(args);
      if (args[1] === "get") throw Object.assign(new Error("failed"), { stderr: "cairn ask: Ask not found\n" });
      if (args[1] === "withdraw") return { stdout: '{"status":"withdrawn"}' };
      body = await readFile(args[args.indexOf("--body-file") + 1]!, "utf8");
      return { stdout };
    },
    log: (message) => { logs.push(message); },
  });
  const first = service();
  await first.expired();
  assert.equal(first.failure(), "post-failed");
  assert.equal(logs.length, 1);
  stdout = "http://127.0.0.1/asks/synthetic";
  const restarted = service();
  await restarted.expired();
  await service().expired();
  assert.equal(restarted.failure(), undefined);
  assert.deepEqual(paths, ["/fake/cairn", "/fake/cairn", "/fake/cairn"]);
  const [post, read, retry] = operations;
  assert.deepEqual(read?.slice(0, 2), ["ask", "get"]);
  assert.ok(post && retry);
  const id = post[post.indexOf("--id") + 1];
  assert.equal(retry[retry.indexOf("--id") + 1], id);
  assert.deepEqual(post.slice(0, 6), ["ask", "post", "--crew", "cairn", "--id", id]);
  assert.ok(!post.includes("--pane"));
  assert.match(body, /synthetic-mac.*Cloudflare WARP.*then run:/u);
  assert.ok(body.includes("\n```\nyo llm login\n```\n"));
  await restarted.recovered();
  assert.deepEqual(operations.at(-1), ["ask", "withdraw", id]);
});

for (const [held, reposts] of [["open", 0], ["closed", 1]] as const) {
  void test(`a saved unconfirmed ask the host holds ${held} is not posted again under its ID`, async (context) => {
    const directory = await mkdtemp(join(tmpdir(), "yo-login-alert-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const statePath = join(directory, "alert.json");
    const saved = "11111111-2222-4333-8444-555555555555";
    await writeFile(statePath, JSON.stringify({ id: saved, posted: false }));
    const posted: string[] = [];
    await createLoginAlert({
      statePath, check: () => Promise.resolve(held), post: (id) => { posted.push(id); return Promise.resolve(); }, withdraw: () => Promise.resolve(),
      log: (message) => assert.fail(message),
    }).expired();
    assert.equal(posted.length, reposts);
    assert.equal(posted.includes(saved), false);
  });
}

void test("the ask command gets longer than its own deadline", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "yo-login-cli-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const timeouts: number[] = [];
  await serviceLoginAlert({
    cliPath: "/fake/cairn", stateDirectory: directory, log: (message) => assert.fail(message),
    invoke(_path, _args, timeout) { timeouts.push(timeout); return Promise.resolve({ stdout: "http://127.0.0.1/asks/synthetic" }); },
  }).expired();
  assert.deepEqual(timeouts, [ASK_CHILD_MILLISECONDS]);
  assert.ok(ASK_CHILD_MILLISECONDS > ASK_COMMAND_DEADLINE_MILLISECONDS);
});
