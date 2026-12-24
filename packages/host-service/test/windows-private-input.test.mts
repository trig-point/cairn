import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import test from "node:test";
import { withSharedPowerShell } from "../src/windows-powershell.ts";
import { createWindowsConfigWriteOperations } from "../src/windows-private-publication.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS as ceiling } from "./support/hang-ceiling.mts";

type Request = Readonly<{ id: number; script: string; privateInput?: string }>;

/** A script host that records each request line and refuses it, so nothing starts and nothing is written. */
function recordingHost() {
  const lines: string[] = [];
  let hostScript = "";
  const startProcess = (_executable: string, argumentList: readonly string[]) => {
    hostScript = readFileSync(argumentList.at(-1)!, "utf8");
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    let exit = (): void => undefined;
    stdin.on("data", (chunk: Buffer) => {
      // One request is outstanding at a time, so lines accumulate until the newline that ends it.
      pending += chunk.toString("utf8");
      if (!pending.endsWith("\n")) return;
      const line = pending.slice(0, -1);
      pending = "";
      lines.push(line);
      stdout.write(`cairn-task-result:${JSON.stringify({ id: (JSON.parse(line) as Request).id, exitCode: 1, stdout: "", stderr: "refused by the test host" })}\n`);
    });
    let pending = "";
    return { stdin, stdout, stderr, kill: () => { queueMicrotask(exit); return true; },
      on: (event: "exit" | "error", listener: () => void) => { if (event === "exit") exit = listener; } };
  };
  return { lines, startProcess, hostScript: () => hostScript };
}

const texts = {
  "empty text": "",
  "quotes": `it's "quoted" \u2018curly\u2019 $(not run) \`tick`,
  "CR LF": "first\r\nsecond\r\n",
  "non-ASCII": "\u00e9 \u4e2d \ud83d\udd11 \u2028",
  "more than 64 KiB": "private-line \u00e9\n".repeat(8_000),
};

for (const [name, text] of Object.entries(texts)) {
  void test(`a shared session receives private ${name} as data, unchanged and outside the script`, { timeout: ceiling }, async () => {
    const host = recordingHost();
    const writer = createWindowsConfigWriteOperations();
    await withSharedPowerShell(async () => {
      await assert.rejects(writer.writeNewFile("C:\\cairn\\private.tmp", text));
    }, { platform: "win32", startProcess: host.startProcess });
    const line = host.lines[0]!;
    const request = JSON.parse(line) as Request;
    assert.equal(request.privateInput, text);
    assert.match(line, /^[\x20-\x7e]*$/u);
    assert.doesNotMatch(request.script, /\$privateInput\s*=|private-line|first\r\nsecond/u);
    assert.ok(text === "" || !request.script.includes(Buffer.from(text, "utf8").toString("base64")));
  });
}

void test("only the request that was given private text carries it, and the host sets it in that request's runspace", { timeout: ceiling }, async () => {
  const host = recordingHost();
  const writer = createWindowsConfigWriteOperations();
  await withSharedPowerShell(async () => {
    await assert.rejects(writer.writeNewFile("C:\\cairn\\private.tmp", "secret-text"));
    await assert.rejects(writer.readSnapshot!("C:\\cairn\\private.json", bytes => bytes.toString()));
  }, { platform: "win32", startProcess: host.startProcess });
  const requests = host.lines.map(line => JSON.parse(line) as Request);
  assert.ok(requests.length >= 2);
  assert.deepEqual(requests.map(request => "privateInput" in request), requests.map((_request, position) => position === 0));
  assert.match(host.hostScript(), /\$shell\.Runspace = \$runspace\r?\n\s*if \(\$null -ne \$request\.privateInput\) \{ \$runspace\.SessionStateProxy\.SetVariable\('privateInput'/u);
});
