import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { updateNeedsPassword } from "../src/system-service.ts";

const LABEL = "cairn.connector";
const plist = (program: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>ProgramArguments</key><array><string>${program}</string></array></dict></plist>\n`;

void test("CAI-7312: an update needs the Mac password only for a system service whose file still holds the whole job",
  { skip: process.platform === "win32" }, async (context) => {
    const root = mkdtempSync(join(tmpdir(), "cairn-daemons-"));
    context.after(() => rmSync(root, { recursive: true, force: true }));
    const start = join(root, "services", LABEL);
    const file = join(root, `${LABEL}.plist`);
    const needs = (label: string | undefined = LABEL, platform = "darwin") =>
      updateNeedsPassword(() => undefined, platform, { XPC_SERVICE_NAME: label }, root);
    mkdirSync(join(start, "first"), { recursive: true });
    writeFileSync(join(start, "first", "service.plist"), plist("/usr/local/bin/node"));
    symlinkSync("first", join(start, "current"));
    writeFileSync(file, plist(join(start, "current", "cairn-connector")));
    // Herdr's file is left as it was: an update does not write it.
    writeFileSync(join(root, "cairn.herdr.plist"), plist("/usr/local/bin/herdr"));
    assert.equal(await needs(), false, "a file that names a start program with its folder");
    rmSync(start, { recursive: true });
    assert.equal(await needs(), true, "the folder is gone");
    writeFileSync(file, plist("/usr/local/bin/node"));
    assert.equal(await needs(), true, "the old kind of file");
    assert.equal(await needs("other.agent"), false, "a LaunchAgent");
    assert.equal(await needs(undefined, "win32"), false);
    rmSync(file);
    mkdirSync(file);
    assert.equal(await needs(), true, "a file that cannot be read");
  });
