import assert from "node:assert/strict";
import test from "node:test";
import { isolatedGitEnvironment, sshCommandFor } from "../src/backup/git.ts";

void test("Windows backup Git environment keeps the native OpenSSH requirements", () => {
  const windowsHome = ["C:", "\\Users\\Backup User"].join("");
  const environment = {
    path: "ignored lowercase alias",
    PATH: "C:\\Windows\\System32",
    HOME: windowsHome,
    SYSTEMROOT: "C:\\Windows",
    programdata: "C:\\ProgramData",
    TEMP: `${windowsHome}\\Temp`,
  };
  const actual = isolatedGitEnvironment(environment, undefined, "win32");
  assert.equal(actual.SystemRoot, "C:\\Windows");
  assert.equal(actual.ProgramData, "C:\\ProgramData");
  assert.equal(actual.GIT_CONFIG_GLOBAL, "NUL");
  assert.deepEqual(Object.keys(actual).filter((name) => name.toLowerCase() === "systemroot"), ["SystemRoot"]);
  assert.deepEqual(Object.keys(actual).filter((name) => name.toLowerCase() === "programdata"), ["ProgramData"]);
  assert.equal(Object.hasOwn(actual, "path"), false);
});

void test("Windows backup SSH uses the corpus OpenSSH pin and parser-safe host paths", () => {
  const windowsHome = ["C:", "\\Users\\Backup User"].join("");
  const environment = { systemroot: "C:\\Windows" };
  const knownHosts = `${windowsHome}\\café\\known hosts`;
  const command = sshCommandFor(`${windowsHome}\\key`, knownHosts, "win32", environment);
  assert.match(command, /^'C:\/Windows\/System32\/OpenSSH\/ssh\.exe' -F none /u);
  assert.match(command, /-o 'UserKnownHostsFile="C:\/Users\/Backup User\/café\/known hosts"'/u);
  assert.equal(command.includes("GlobalKnownHostsFile=none"), true);
  assert.throws(() => sshCommandFor("C:\\key", 'C:\\known"hosts', "win32", environment), /CORPUS_KNOWN_HOSTS_UNSAFE: double quote in path/u);
});
