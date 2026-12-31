import "../../../test-support/isolated-home.mts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SOURCE_REVISION_FILE_NAME } from "@cairn/contract/config-values";
import { probeRehearsal, rehearseRelease } from "../../../scripts/host-deploy-runner.mts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";

void test("built rehearsal migrates online copies with live home and host services isolated", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const root = mkdtempSync(join(tmpdir(), "sidecar-rehearsal-"));
  const liveHome = join(root, "live"), owned = join(root, "private"), release = join(root, "release");
  const web = join(release, "apps", "web", "dist"), sidecar = join(release, "packages", "sidecar", "dist");
  const writers: DatabaseSync[] = [];
  context.after(() => { for (const writer of writers) writer.close(); rmSync(root, { recursive: true, force: true }); });
  for (const folder of [liveHome, owned, web, sidecar]) mkdirSync(folder, { recursive: true });
  const sentinel = join(liveHome, "keys.env");
  writeFileSync(sentinel, "untouched");
  const sha = "a".repeat(40);
  writeFileSync(join(web, SOURCE_REVISION_FILE_NAME), sha + "\n");
  writeFileSync(join(web, "index.html"), "<title>Candidate</title>");
  writeFileSync(join(sidecar, "bin.js"), `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import net from "node:net";
    import sqlite from "node:sqlite";
    import { registerHooks, syncBuiltinESMExports } from "node:module";
    const inherited = Object.keys(process.env).filter(name => name !== "__CF_USER_TEXT_ENCODING").sort();
    assert.deepEqual(inherited, ["CAIRN_REHEARSAL_ROOT", "HOME", "PATH", "USERPROFILE"]);
    const deny = () => { throw Error("Unexpected host or outbound access"); };
    net.Socket.prototype.connect = deny;
    registerHooks({ resolve(specifier, context, next) {
      if (/\\/(host-start|compose|credential-vault|registry-reload-trigger)\\.js$/u.test(specifier)) deny();
      return next(specifier, context);
    } });
    const live = ${JSON.stringify(liveHome)};
    for (const method of ["openSync", "readFileSync", "writeFileSync", "existsSync", "lstatSync", "readdirSync"]) {
      const original = fs[method];
      fs[method] = (path, ...args) => {
        if (String(path).startsWith(live) || String(path).endsWith("keys.env")) deny();
        return original(path, ...args);
      };
    }
    sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
      constructor(path, options) {
        if (!String(path).startsWith(process.env.CAIRN_REHEARSAL_ROOT)) deny();
        super(path, options);
      }
    };
    syncBuiltinESMExports();
    await import(${JSON.stringify(new URL("../dist/bin.js", import.meta.url).href)});
  `);
  const stores = ["tracked-work", "operator-asks"].map(name => ({ entry: { name }, live: join(liveHome, name), saved: name }));
  for (const { live } of stores) {
    const writer = new DatabaseSync(live);
    writers.push(writer);
    writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE fixture (name TEXT); INSERT INTO fixture VALUES ('wal row')");
  }
  const original = process.env.CAIRN_CONFIG;
  process.env.CAIRN_CONFIG = sentinel;
  context.after(() => { if (original === undefined) delete process.env.CAIRN_CONFIG; else process.env.CAIRN_CONFIG = original; });
  const before = stores.map(({ live }) => readFileSync(live));
  await rehearseRelease({ go: { target: { sha } }, paths: { owned }, left: () => TEST_HANG_CEILING_MILLISECONDS }, { configPath: sentinel }, release, {
    stores: () => Promise.resolve(stores), freeBytes: () => Number.MAX_SAFE_INTEGER,
    probe: async (_release, scratch, expected, milliseconds) => {
      await probeRehearsal(release, scratch, expected, milliseconds);
      const tracked = new DatabaseSync(join(scratch, "stores", "tracked-work"), { readOnly: true });
      const asks = new DatabaseSync(join(scratch, "stores", "operator-asks"), { readOnly: true });
      try {
        assert.ok(Number(tracked.prepare("PRAGMA user_version").get()?.user_version) > 0);
        assert.equal(tracked.prepare("SELECT name FROM fixture").get()?.name, "wal row");
        assert.deepEqual(asks.prepare("SELECT id FROM asks").all(), []);
      } finally { tracked.close(); asks.close(); }
    },
  });
  assert.deepEqual(readdirSync(owned), []);
  assert.deepEqual(stores.map(({ live }) => readFileSync(live)), before);
  assert.equal(readFileSync(sentinel, "utf8"), "untouched");
});
