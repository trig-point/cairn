import "../../../test-support/isolated-home.mts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { HOST_STATE } from "@cairn/contract/host-state-list";
import { SOURCE_REVISION_FILE_NAME } from "@cairn/contract/config-values";
import { RUN_DEADLINE_MS, probeRehearsal, rehearseRelease } from "../../../scripts/host-deploy-runner.mts";
import { TurnCheckpointStore } from "../src/feed/turn-checkpoint.ts";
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
    const scratch = process.env.CAIRN_REHEARSAL_ROOT;
    for (const name of ["HOME", "USERPROFILE", "TEMP", "TMP"]) assert.equal(process.env[name], scratch);
    assert.deepEqual(Object.keys(process.env).filter(name => name.startsWith("CAIRN_")), ["CAIRN_REHEARSAL_ROOT"]);
    for (const name of ["GH_TOKEN", "CAIRN_CONFIG", "CAIRN_REHEARSAL_SENTINEL"]) assert.equal(process.env[name], undefined);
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
  const proofStore = HOST_STATE.find(({ name }) => name === "design-decision-proofs");
  assert.equal(proofStore?.after, "kept");
  const stores = ["tracked-work", "operator-asks", proofStore.name].map(name => ({ entry: { name }, live: join(liveHome, name), saved: name }));
  for (const { live } of stores) {
    const writer = new DatabaseSync(live);
    writers.push(writer);
    writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE fixture (name TEXT); INSERT INTO fixture VALUES ('wal row')");
  }
  for (const name of ["CAIRN_CONFIG", "CAIRN_REHEARSAL_SENTINEL", "GH_TOKEN"]) {
    const original = process.env[name];
    process.env[name] = sentinel;
    context.after(() => { if (original === undefined) delete process.env[name]; else process.env[name] = original; });
  }
  const checkpoint = join(liveHome, "turn-completions"), turns = new TurnCheckpointStore({ path: checkpoint });
  turns.load();
  turns.close();
  const invalid = new DatabaseSync(checkpoint);
  invalid.exec("INSERT INTO machine (node_id, mode, last_seen_ms, generation) VALUES ('fixture', 'invalid', 0, 0)");
  invalid.close();
  stores.push({ entry: { name: "turn-completions" }, live: checkpoint, saved: "turn-completions" });
  const lanes = join(liveHome, "lane-attempts"), oldLanes = new DatabaseSync(lanes);
  oldLanes.exec("CREATE TABLE lane_attempts (request_id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT");
  oldLanes.close();
  stores.push({ entry: { name: "lane-attempts" }, live: lanes, saved: "lane-attempts" });
  const before = stores.map(({ live }) => readFileSync(live));
  await rehearseRelease({ go: { target: { sha } }, paths: { owned, profile: liveHome }, left: () => RUN_DEADLINE_MS }, { configPath: sentinel }, release, {
    stores: () => Promise.resolve(stores), freeBytes: () => Number.MAX_SAFE_INTEGER,
    probe: async (_release, scratch, expected, milliseconds) => {
      const unknown = join(scratch, "stores", "unknown");
      new DatabaseSync(unknown).close();
      await assert.rejects(probeRehearsal(release, scratch, expected, milliseconds), /Unknown rehearsal store/u);
      rmSync(unknown);
      await probeRehearsal(release, scratch, expected, milliseconds);
      const tracked = new DatabaseSync(join(scratch, "stores", "tracked-work"), { readOnly: true });
      const asks = new DatabaseSync(join(scratch, "stores", "operator-asks"), { readOnly: true });
      const rehearsedLanes = new DatabaseSync(join(scratch, "stores", "lane-attempts"), { readOnly: true });
      const proofs = new DatabaseSync(join(scratch, "stores", proofStore.name), { readOnly: true });
      try {
        assert.equal(proofs.prepare("SELECT name FROM fixture").get()?.name, "wal row");
        assert.deepEqual(proofs.prepare("SELECT record FROM follows_readings").all(), []);
        assert.ok(proofs.prepare("SELECT strict FROM pragma_table_list WHERE name = 'follows_readings'").get()?.strict);
        assert.ok(Number(tracked.prepare("PRAGMA user_version").get()?.user_version) > 0);
        assert.equal(tracked.prepare("SELECT name FROM fixture").get()?.name, "wal row");
        assert.deepEqual(asks.prepare("SELECT id FROM asks").all(), []);
        assert.deepEqual(rehearsedLanes.prepare("SELECT id FROM seen_agents").all(), []);
      } finally { tracked.close(); asks.close(); rehearsedLanes.close(); proofs.close(); }
    },
  });
  assert.deepEqual(readdirSync(owned), []);
  assert.deepEqual(stores.map(({ live }) => readFileSync(live)), before);
  assert.equal(readFileSync(sentinel, "utf8"), "untouched");
});
