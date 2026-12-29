/*
 * CAI-2142: key descriptors captured on the Windows host from the elevated ssh shell (High integrity,
 * SeBackupPrivilege enabled), each read back through readWindowsFileDescriptor and judged by the same gate
 * init runs. The ssh-keygen outcome is replayed from the capture. Expected refusals are written by
 * hand from the ACL each case built; the ones after a repair are the capture's rereads. The
 * capture's scratch folder under the user's profile is rewritten to C:\scratch\acl-capture
 * wherever it appears, because the repository refuses home paths; nothing else is changed.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { readWindowsFileDescriptor } from "@cairn/host-service";
import { judgeWindowsKey, type KeyLoad } from "../src/backup/key-acl.ts";

const FIXTURES = join(import.meta.dirname, "fixtures", "windows-key-acl");
const ACCEPTED = "accepted";
const ownerOnlyRepair = /; repair: icacls "[^"]+" \/inheritance:r \/grant:r "\*S-1-5-21-[0-9-]+:F"$/u;
const resetRepair = /; repair: icacls "[^"]+" \/reset, then icacls "[^"]+" \/inheritance:r \/grant:r "\*S-1-5-21-[0-9-]+:F"$/u;
const unproven = (position: number, named: string, repair: RegExp): RegExp =>
  new RegExp(`^ssh-key-acl-unproven entry ${String(position)} on "[^"]+" \\(${named}\\) is not a plain allow that applies to the key, so the key is not proven readable for the job's task${repair.source}`, "u");

const expected: Readonly<Record<string, typeof ACCEPTED | RegExp>> = {
  "owner-only": ACCEPTED,
  "administrators-only": new RegExp(`^ssh-key-acl-no-user-read no entry lets this user read "[^"]+"${ownerOnlyRepair.source}`, "u"),
  "administrators-only-repaired-1": ACCEPTED,
  "read-data-only": /^ssh-key-unusable "[^"]+" grants this user only part of what a read open asks for \(0x1 of 0x120089\), and the job's task cannot take the rest from Administrators; repair: icacls "[^"]+" \/grant:r "\*S-1-5-21-[0-9-]+:R", then run init again$/u,
  "read-data-only-repaired-1": ACCEPTED,
  "users-explicit": /^ssh-key-acl-grant S-1-5-32-545 has an allow entry on "[^"]+"; repair: icacls "[^"]+" \/remove:g "\*S-1-5-32-545"$/u,
  "users-inherited": new RegExp(`^ssh-key-acl-grant S-1-5-32-545 has an allow entry on "[^"]+" by inheritance${ownerOnlyRepair.source}`, "u"),
  "deny-user": unproven(1, "ACE type 0x1, flags 0x0, S-1-5-21-[0-9-]+", resetRepair),
  "deny-group": unproven(1, "ACE type 0x1, flags 0x0, S-1-5-11", resetRepair),
  "deny-everyone": unproven(1, "ACE type 0x1, flags 0x0, S-1-1-0", resetRepair),
  "inherited-deny-ordered": unproven(2, "ACE type 0x1, flags 0x10, S-1-5-21-[0-9-]+", ownerOnlyRepair),
  "inherited-deny-ordered-repaired-1": ACCEPTED,
  "high-label": /^ssh-key-acl-unproven mandatory label on "[^"]+" \(ACE type 0x11, flags 0x0, S-1-16-12288, policy 0x2\) is not one label at or below medium integrity, so the key is not proven readable for the job's task; repair: in an elevated shell, icacls "[^"]+" \/setintegritylevel M$/u,
  "high-label-repaired-1": ACCEPTED,
  "conditional-allow": unproven(2, "ACE type 0x9, flags 0x0, S-1-5-21-[0-9-]+", resetRepair),
  "conditional-allow-repaired-1": ACCEPTED,
  "inherit-only": unproven(2, "ACE type 0x0, flags 0x9, S-1-1-0", resetRepair),
  "object-allow": unproven(2, "ACE type 0x5, flags 0x0, S-1-1-0", resetRepair),
  "empty-dacl": new RegExp(`^ssh-key-acl-no-user-read no entry lets this user read "[^"]+"${ownerOnlyRepair.source}`, "u"),
  "null-dacl": new RegExp(`^ssh-key-acl-null "[^"]+" has a null access control list, which grants everyone access${resetRepair.source}`, "u"),
  passphrase: /^ssh-key-unusable "[^"]+" does not load with an empty passphrase \(Load key .*incorrect passphrase supplied to decrypt private key\); the key needs a passphrase and the job has no agent; /u,
  "file-symlink": /^ssh-key-not-regular "[^"]+" is a reparse point; /u,
  directory: /^ssh-key-not-regular "[^"]+" is a directory; /u,
};

type Recording = Readonly<{ keyPath: string; refusal: string | null; load: KeyLoad | null; exitCode: number; stdout: string; stderr: string }>;
const recorded = (name: string): Recording => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as Recording;

void test("every recorded key descriptor has a hand-written expectation, and nothing else is recorded", () => {
  const names = readdirSync(FIXTURES).map((file) => file.replace(/\.json$/u, "")).sort();
  assert.deepEqual(names, Object.keys(expected).sort());
});

for (const [name, expectation] of Object.entries(expected)) {
  void test(`the recorded ${name} descriptor is ${expectation === ACCEPTED ? "accepted" : "refused with its repair"}`, async () => {
    const { keyPath, refusal: capturedRefusal, load, exitCode, stdout, stderr } = recorded(name);
    const reading = await readWindowsFileDescriptor(keyPath, () => Promise.resolve({ exitCode, stdout, stderr }));
    const refusal = await judgeWindowsKey(keyPath, reading, () => (load === null ? assert.fail("the capture never loaded this key") : Promise.resolve(load)));
    if (expectation === ACCEPTED) assert.equal(refusal, undefined);
    else assert.match(refusal ?? "(accepted)", expectation);
    assert.equal(refusal ?? null, capturedRefusal, "the replay judges the descriptor as the live capture did");
  });
}
