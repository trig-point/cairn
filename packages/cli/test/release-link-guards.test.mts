import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import test from "node:test";
import { liveSidecarRelease, qualifyAdmissionRelease } from "../src/admission-application.ts";
import type { OwnedSidecar } from "../src/admission-service.ts";
import { readInstallRecord } from "../src/host-install-record.ts";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { canonicalStartedRelease, launchedRelease, restoredRelease } from "../src/release-paths.ts";

const SHA = "1642a099d9e88e71de51f4706b321219d13b27b2";
const RELEASES = "C:\\Profiles\\Ada\\AppData\\Local\\Cairn\\tools\\releases";
const STARTED = `${RELEASES}\\cairn-${SHA}`;
const LINK = `${RELEASES}\\current`;
const SIDECAR = ["packages", "sidecar", "dist", "bin.js"];
const NODE = "C:\\Program Files\\nodejs\\node.exe";

function record(startedRelease?: string): InstallRecord {
  return {
    version: 1, pendingRestarts: [], tunnelDigest: null,
    services: { "cairn.sidecar": { target: { kind: "windows-task", taskName: "cairn.sidecar" }, recorded: null, pending: null, adopted: false, appliedDigest: null,
      ...(startedRelease === undefined ? {} : { startedRelease }) } },
  };
}

void test("a started release is an absolute path to a canonical release folder", () => {
  for (const valid of [STARTED, `/srv/releases/cairn-${SHA}`]) assert.equal(canonicalStartedRelease(valid), true, valid);
  for (const invalid of [LINK, `${RELEASES}\\cairn-${SHA.toUpperCase()}`, `${RELEASES}\\cairn-${SHA.slice(1)}`, `releases\\cairn-${SHA}`, `cairn-${SHA}`, 7, undefined]) {
    assert.equal(canonicalStartedRelease(invalid), false, String(invalid));
  }
});

void test("a definition through the release link launches the recorded started release, never the link", () => {
  assert.equal(launchedRelease(STARTED, undefined, win32), STARTED);
  assert.equal(launchedRelease(LINK, STARTED, win32), STARTED);
  assert.equal(launchedRelease(LINK.toUpperCase(), STARTED, win32), STARTED);
  assert.equal(launchedRelease(LINK, undefined, win32), undefined);
  assert.equal(launchedRelease(LINK, `${RELEASES}\\current`, win32), undefined);
  assert.equal(launchedRelease("/srv/releases/current", `/srv/releases/cairn-${SHA}`, posix), `/srv/releases/cairn-${SHA}`);
  assert.equal(launchedRelease("C:\\elsewhere\\current", undefined, win32), "C:\\elsewhere\\current", "only a releases folder's current is the link");
});

void test("a restored definition's release is unknown through the link without a record, and absent when ambiguous", () => {
  const entry = (root: string) => win32.join(root, ...SIDECAR);
  assert.equal(restoredRelease([entry(STARTED)], SIDECAR, undefined, win32), STARTED);
  assert.equal(restoredRelease([entry(LINK)], SIDECAR, STARTED, win32), STARTED);
  assert.equal(restoredRelease([entry(LINK)], SIDECAR, undefined, win32), undefined);
  assert.equal(restoredRelease([entry(STARTED), entry(LINK)], SIDECAR, STARTED, win32), null);
  assert.equal(restoredRelease(undefined, SIDECAR, STARTED, win32), null);
});

const owned = (programArguments: readonly string[], running?: readonly string[]): OwnedSidecar => ({
  target: { kind: "windows-task", taskName: "cairn.sidecar" }, definitions: [], environment: {}, programArguments, loaded: true, running: true, processFree: false,
  ...(running === undefined ? {} : { runningProgramArguments: running }),
});
void test("admission and revoke read the release the live sidecar runs, then the recorded one, and never resolve the link", () => {
  const linkEntry = win32.join(LINK, ...SIDECAR), realEntry = win32.join(STARTED, ...SIDECAR);
  // The pid is matched on exact argv, so a live sidecar's argv is the definition's: through the link, the record decides.
  assert.equal(liveSidecarRelease(owned([NODE, linkEntry], [NODE, linkEntry]), record(STARTED)), STARTED, "a live argv through the link is not trusted");
  assert.equal(liveSidecarRelease(owned([NODE, linkEntry], [NODE, linkEntry]), record()), undefined);
  assert.equal(liveSidecarRelease(owned([NODE, realEntry], [NODE, realEntry]), record()), STARTED);
  assert.equal(liveSidecarRelease(owned([NODE, linkEntry]), record(STARTED)), STARTED);
  // Reachable once CAI-5915's match lands: it owns a process running a canonical release in place of the link.
  assert.equal(liveSidecarRelease(owned([NODE, linkEntry], [NODE, realEntry]), record()), STARTED, "the real release the process runs comes first");
  assert.equal(liveSidecarRelease(owned([NODE, linkEntry]), record()), undefined);
  assert.equal(liveSidecarRelease(owned([NODE, realEntry]), record()), STARTED);
  assert.equal(qualifyAdmissionRelease(owned([NODE, linkEntry]), "{}", record()), undefined);
});

void test("an install record whose started release is not canonical is refused", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-started-release-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "install-record.json");
  for (const [startedRelease, problems] of [[STARTED, 0], [LINK, 1], [`cairn-${SHA}`, 1]] as const) {
    await writeFile(path, JSON.stringify(record(startedRelease)));
    const found: string[] = [];
    await readInstallRecord(path, found);
    assert.equal(found.length, problems, `${startedRelease}: ${found.join("; ")}`);
  }
});
