import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { geminiPresenceFolder } from "../src/gemini-lock.ts";
import { geminiIsBack, type GeminiBackOptions } from "../src/gemini-restart.ts";

const FIRST = "02c4728f-ed12-48d3-a594-12a7e4beaf48";
const SECOND = "7d3f1a20-0c9e-4b7a-9d51-3f2a8c6e1b04";

void test("a Gemini is back when its agy holds the lock, and on a gateway route is also the marked launch", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "gemini-back-"));
  try {
    await mkdir(join(root, "7", "fd"), { recursive: true });
    await symlink(join(geminiPresenceFolder(root), `${FIRST}.lock`), join(root, "7", "fd", "3"));
    const argv = ["/opt/cairn/agy"];
    const info = { shell_pid: 1, foreground_process_group_id: 7, foreground_processes: [{ pid: 7, name: "agy", argv }] };
    const marker = { link: argv[0]!, argvDigest: createHash("sha256").update(JSON.stringify(argv)).digest("hex") };
    const back = (route: "gateway" | "own-login" | "unrecorded", link: string, conversation = FIRST) => geminiIsBack({
      attempts: { geminiConversationRoute: () => route, geminiTerminalLane: () => ({ id: "lane", marker: { ...marker, link } }) } as unknown as
        NonNullable<GeminiBackOptions["attempts"]>,
      daemonIdentity: () => "daemon", lock: { platform: "linux", procRoot: root, geminiHome: root },
    }, { paneId: "w1:p1", terminalId: "term-1" }, info, conversation);
    assert.equal(await back("own-login", "/other"), true);
    assert.equal(await back("gateway", argv[0]!), true);
    assert.equal(await back("gateway", "/other"), false);
    assert.equal(await back("unrecorded", "/other"), false);
    assert.equal(await back("own-login", "/other", SECOND), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
