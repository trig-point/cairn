import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { createWindowsConfigWriteOperations, withSharedPowerShell } from "@cairn/host-service";
import { assertPrivateFixture } from "../../../test-support/private-directory.mts";
import { clearGatewayMoveState, readGatewayMoveState, resolveGatewayMoveStatePath, saveGatewayMoveState } from "../src/gateway-move-state.ts";

void test("gateway recovery survives retry only for the same move and Docker endpoint", (context) => withSharedPowerShell(async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gateway-move-state-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { XDG_STATE_HOME: root };
  const path = resolveGatewayMoveStatePath(environment);
  assert.equal(path, resolveGatewayMoveStatePath({ ...environment, HOME: root }));
  assert.equal(resolveGatewayMoveStatePath({}), resolveGatewayMoveStatePath({ HOME: homedir() }));
  await mkdir(dirname(path), { mode: 0o700, recursive: true });

  const move = { role: "gateways" as const, number: 3, recordAt: "2026-12-31T10:00:00.000Z", dockerHost: null };
  assert.equal(await readGatewayMoveState({ environment, move }), undefined);
  const sourceId = "a".repeat(64);
  const recovery = {
    held: [{ id: sourceId, name: "codex-lb", restart: "always", volume: "codex-volume", created: true, stopping: move.recordAt }],
    unpacked: { volumes: [{ name: "codex-volume", containerId: sourceId }], files: [{ path: join(root, "keys.json"), sha256: "b".repeat(64) }] },
    containers: [{ name: "codex-lb", sourceId, createdId: "c".repeat(64) }],
  };
  const writes = process.platform === "win32" ? createWindowsConfigWriteOperations() : nodeConfigWriteOperations;
  const operations = { ...writes, flushFolder: () => Promise.reject(new Error("flush failed")) };
  await assert.rejects(saveGatewayMoveState({ environment, move, operations }, recovery), /may not survive/u);
  await assertPrivateFixture(path, "file");
  await assert.rejects(readGatewayMoveState({ environment, move, operations }), /may not survive/u);
  assert.deepEqual(await readGatewayMoveState({ environment, move }), { version: 1, ...move, ...recovery });

  for (const different of [{ number: 4 }, { recordAt: "2026-12-31T10:01:00.000Z" }, { dockerHost: "ssh://runner@another-docker" }]) {
    const wrong = { environment, move: { ...move, ...different } };
    await assert.rejects(readGatewayMoveState(wrong), /different move or Docker endpoint/u);
    await assert.rejects(saveGatewayMoveState({ ...wrong, operations: writes }, {}), /different move or Docker endpoint/u);
  }
  await saveGatewayMoveState({ environment, move, operations: writes }, { held: [], containers: undefined });
  const valid = await readFile(path, "utf8");
  assert.deepEqual(JSON.parse(valid), { version: 1, ...move, held: [] });
  await assert.rejects(clearGatewayMoveState({ environment, move: { ...move, number: 4 } }), /different move/u);
  await assert.rejects(clearGatewayMoveState({ environment, move, operations }), /may not survive/u);
  await assert.rejects(clearGatewayMoveState({ environment, move, operations }), /may not survive/u);
  await clearGatewayMoveState({ environment, move });
  assert.equal(await readGatewayMoveState({ environment, move }), undefined);
  await saveGatewayMoveState({ environment, move, operations: writes }, { held: [] });
  await writeFile(path, JSON.stringify({ ...JSON.parse(valid) as object, held: [null] }));
  await assert.rejects(readGatewayMoveState({ environment, move }), /Can't read/u);
  await assert.rejects(saveGatewayMoveState({ environment, move, operations: writes }, {}), /Can't read/u);
}));
