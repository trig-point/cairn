import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { forwardFiltered } from "../src/github-lane-output.ts";

void test("GitHub lane output filters a token split at every byte boundary", async () => {
  const token = "fixture-token-for-filtering";
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  const binary = Buffer.from([0x89, 0xff, 0x80]);
  const message = Buffer.concat([binary, Buffer.from(`GitHub replied: 🔒 ${token}\nAuthorization: Basic ${basic}\nOK\n`)]);
  const expected = Buffer.concat([binary, Buffer.from("GitHub replied: 🔒 [redacted]\nAuthorization: Basic [redacted]\nOK\n")]);
  for (let offset = 0; offset <= message.length; offset++) {
    const source = new PassThrough();
    const target = new PassThrough();
    const output: Buffer[] = [];
    target.on("data", (chunk: Buffer) => { output.push(chunk); });
    forwardFiltered(source, target, [token, basic, basic.replace(/=+$/u, "")]);
    const end = once(source, "end");
    source.write(message.subarray(0, offset));
    source.end(message.subarray(offset));
    await end;
    assert.ok(Buffer.concat(output).equals(expected), `Changed output at byte ${offset}`);
  }
});
