import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createLoginAlert, serviceLoginAlert } from "../src/yo-adapter/login-alert.ts";

test("concurrent expiry and restart share one ask until success withdraws it", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "yo-login-alert-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const posted: string[] = [];
  const withdrawn: string[] = [];
  const start = () => createLoginAlert({
    statePath: join(directory, "alert.json"),
    post: async (id) => { posted.push(id); },
    withdraw: async (id) => { withdrawn.push(id); },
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

test("a failed ask is logged and retry after restart reuses its ID", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "yo-login-alert-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const messages: string[] = [];
  const attempts: string[] = [];
  const options = {
    statePath: join(directory, "alert.json"),
    post: async (id: string) => {
      attempts.push(id);
      if (attempts.length === 1) throw new Error("simulated failure");
    },
    withdraw: async () => {},
    log: (message: string) => { messages.push(message); },
  };
  const first = createLoginAlert(options);
  await first.expired();
  await first.expired();
  assert.deepEqual(messages, ["review-adapter: yo-login-ask-post-failed (post-failed)"]);
  assert.equal(attempts.length, 1);
  await createLoginAlert(options).expired();
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
});


test("the service uses only the injected CLI path and requires an ask link", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "yo-login-cli-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const paths: string[] = [];
  const operations: string[][] = [];
  const logs: string[] = [];
  let body = "";
  let stdout = "";
  const service = () => serviceLoginAlert({
    cliPath: "/fake/cairn",
    stateDirectory: directory,
    async invoke(path, args) {
      paths.push(path);
      if (path !== "/fake/cairn") throw new Error("Unexpected CLI path");
      operations.push(args);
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
  stdout = "https://cairn.example/asks/synthetic";
  const restarted = service();
  await restarted.expired();
  await service().expired();
  assert.equal(restarted.failure(), undefined);
  assert.deepEqual(paths, ["/fake/cairn", "/fake/cairn"]);
  const [post, retry] = operations;
  assert.ok(post && retry);
  const id = post[post.indexOf("--id") + 1];
  assert.equal(retry[retry.indexOf("--id") + 1], id);
  assert.deepEqual(post.slice(0, 6), ["ask", "post", "--crew", "cairn", "--id", id]);
  assert.ok(!post.includes("--pane"));
  assert.match(body, /this-Mac.*Cloudflare WARP.*then run:/u);
  assert.ok(body.includes("\n```\nyo llm login\n```\n"));
  await restarted.recovered();
  assert.deepEqual(operations.at(-1), ["ask", "withdraw", id]);
});
