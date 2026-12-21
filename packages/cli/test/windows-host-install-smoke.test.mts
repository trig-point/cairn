import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { heldOpenControl, postMoveReadbackControl, type HeldOpenHolder } from "../src/windows-host-install-smoke.mts";
import { WindowsPrivatePublicationError } from "../src/windows-private-publication.ts";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { withEmptyPath } from "../../../test-support/empty-path.mts";

/** A holder that signals readiness and then exits with `code` while the first file operation is still pending. */
async function runWithHolderExiting(code: number, closeStdin: boolean): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cairn-held-open-"));
  const published = join(root, "published.json");
  const temporary = join(root, "temporary.json");
  await writeFile(published, "original\n");
  const stdin = new Writable({ write: (_chunk, _encoding, callback) => callback() });
  const stdout = new PassThrough();
  const holder = Object.assign(new EventEmitter(), { stdout, stdin }) as unknown as HeldOpenHolder & EventEmitter;
  const operation = {
    writeNewFile: async (path: string, text: string) => {
      if (closeStdin) stdin.destroy();
      holder.emit("exit", code);
      holder.emit("close", code);
      await writeFile(path, text);
    },
    commitReplacing: () => Promise.reject(new WindowsPrivatePublicationError("move: Win32 error 32, holder unknown")),
    removeFile: (path: string) => rm(path),
  };
  try {
    const running = heldOpenControl(operation, published, temporary, () => holder);
    stdout.write("held\n");
    await running;
  } finally { await rm(root, { recursive: true, force: true }); }
}

void test("a holder that exits 0 and closes stdin before its release fails the control and settles", async () => {
  await assert.rejects(runWithHolderExiting(0, true), /held-open control did not read its release: the child's stdin was already closed/u);
});

void test("a holder that exits non-zero before its release fails the control with no unhandled rejection", async () => {
  await assert.rejects(runWithHolderExiting(1, false), /held-open control exited 1/u);
});

void test("the Windows smoke leaves staged bytes and identity after real move and readback failure", { skip: process.platform !== "win32" }, async context => {
  const root = await privateTempDirectory(join(tmpdir(), "cairn-smoke-readback-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await assert.doesNotReject(postMoveReadbackControl(root));
});

void test("the held-open holder and the readback control start the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async context => {
  const root = await privateTempDirectory(join(tmpdir(), "cairn-smoke-empty-path-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const published = join(root, "published.json");
  await writeFile(published, "original\n");
  const operation = {
    writeNewFile: (path: string, text: string) => writeFile(path, text),
    commitReplacing: () => Promise.reject(new WindowsPrivatePublicationError("move: Win32 error 32, holder unknown")),
    removeFile: (path: string) => rm(path),
  };
  await withEmptyPath(context);
  await assert.doesNotReject(heldOpenControl(operation, published, join(root, "temporary.json")));
  await assert.doesNotReject(postMoveReadbackControl(root));
});
