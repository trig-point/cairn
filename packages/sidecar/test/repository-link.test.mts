import assert from "node:assert/strict";
import { test } from "node:test";
import { changeRepositoryLink, repositoryLinkDisposition, type RepositoryLinkOptions } from "../src/repository-link.ts";

type Send = NonNullable<RepositoryLinkOptions["github"]>["sendCall"];
type Reply = Awaited<ReturnType<Send>>;
const named = (databaseId: number, nameWithOwner: string) => ({ databaseId, nameWithOwner });
const answered = (was: unknown, now: unknown): Reply => ({ data: { was, now }, errors: [], readAt: new Date(0) });
const renamed = answered(named(7, "owner/new"), named(7, "owner/new"));

function host(reply: Reply, options: { access?: boolean | "unchecked"; stored?: unknown; storeError?: boolean } = {}) {
  const writes: unknown[] = [];
  const asked: string[] = [];
  let changes = 0;
  const answer = async (request: Readonly<{ from: string; to: string }>) => changeRepositoryLink({
    github: {
      keyFor: (owner) => Promise.resolve(options.access === "unchecked" ? { kind: "deferred", reason: "access-unchecked" } as never : options.access === false ? { kind: "refused", reason: "no-access" } as never
        : { kind: "ready", token: owner, generation: "1" } as never),
      sendCall: (owner) => { asked.push(owner); return Promise.resolve(reply); },
    },
    reviews: (operation) => {
      writes.push(operation.arguments);
      return Promise.resolve({ outcome: "tool-result", result: { isError: options.storeError === true, content: [{ type: "text",
        text: JSON.stringify(options.stored ?? { ok: true, status: "recorded", names: [request.from, request.to] }) }] } });
    },
    stopping: new AbortController().signal,
    changed: () => { changes += 1; },
    onError: assert.fail,
  }, { action: "renamed", ...request });
  return { writes, asked, answer, changes: () => changes };
}

void test("the host records a rename when both names give one number and the new name", async () => {
  const { answer, writes, asked } = host(renamed);
  assert.deepEqual(await answer({ from: "other/old", to: "Owner/New" }),
    { outcome: "done", reason: "Recorded. One review history: other/old, Owner/New" });
  assert.deepEqual(writes, [{ action: "link", githubId: 7, from: "other/old", to: "owner/new" }]);
  assert.deepEqual(asked, ["Owner"]);
});

for (const [title, reply, access, reason] of [
  ["two different numbers", answered(named(8, "owner/new"), named(7, "owner/new")), true, /different repositories/u],
  ["GitHub not reachable", { failure: "request-failed", record: true } as Reply, true, /could not be read/u],
  ["no access to the owner", renamed, false, /no GitHub access/u],
  ["access not checked yet", renamed, "unchecked", /could not check its GitHub access for owner yet; run it again/u],
  ["a name the key cannot see", answered(null, named(7, "owner/new")), true, /cannot see owner\/old/u],
  ["an old name that is not this repository's", answered(named(7, "owner/other"), named(7, "owner/new")), true, /present name/u],
] as const) {
  void test(`a rename is refused with nothing written: ${title}`, async () => {
    const { answer, writes } = host(reply, { access });
    const got = await answer({ from: "owner/old", to: "owner/new" });
    assert.equal(got.outcome, "refused");
    assert.match(got.reason, reason);
    assert.deepEqual(writes, []);
  });
}

void test("the review store's refusal reaches the caller", async () => {
  const { answer } = host(renamed, { storeError: true, stored: { code: "NAME_TAKEN", message: "owner/new belongs elsewhere" } });
  assert.deepEqual(await answer({ from: "owner/old", to: "owner/new" }), { outcome: "refused", reason: "owner/new belongs elsewhere" });
});

void test("the host reads the links again after a rename is done, and not after a refused one", async () => {
  const run = async (name: string) => {
    let changes = 0;
    const sent = Promise.withResolvers<unknown>();
    const disposition = repositoryLinkDisposition({ github: undefined, stopping: new AbortController().signal, onError: assert.fail, changed: () => { changes += 1; },
      reviews: () => Promise.resolve({ outcome: "tool-result", result: { content: [{ type: "text", text: JSON.stringify({ ok: true, status: "forgotten", names: [] }) }] } }) });
    assert.ok(disposition.kind === "handler");
    void disposition.handle({ type: "repository.rename.request", requestId: "one", operation: { action: "forget", name } }, { send: sent.resolve } as never);
    await sent.promise;
    return changes;
  };
  assert.deepEqual([await run("owner/old"), await run("not a name")], [1, 0]);
});
