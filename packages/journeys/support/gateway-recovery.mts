import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { digest, loadRecord, readJson, readOptional } from "../../../test-support/gateway-install-fields.mts";
import { memberConnector, requireNoGatewayReset, restoreOrReset, type Baseline } from "./gateway-files.mts";
import { replaceInstalled } from "./gateway-services.mts";
import { taskPath, type gatewaySupervisor, type SupervisorState } from "./gateway-supervisor.mts";

type BaselineFiles = Pick<Baseline, "snapshots" | "platform">;
/** Live text per changed snapshot path; undefined means the install deleted the file. */
export type Writes = ReadonlyMap<string, string | undefined>;

export async function restoreSnapshots(directory: string, before: BaselineFiles, writes: Writes, signal: AbortSignal): Promise<void> {
  const saved = await readJson<BaselineFiles["snapshots"]>(join(directory, "backup.json"));
  assert.ok(Array.isArray(saved) && saved.length === before.snapshots.length, "Invalid gateway recovery backup");
  const files = new Map(saved.map((copy) => [copy.path, copy]));
  for (const expected of before.snapshots) {
    const copy = files.get(expected.path);
    assert.ok(copy !== undefined && copy.sha256 === expected.sha256 &&
      (copy.text === undefined ? copy.sha256 === undefined : digest(copy.text) === copy.sha256), "Invalid gateway recovery backup");
  }
  for (const [path, proposed] of writes) {
    const live = await readOptional(path);
    assert.ok(files.has(path) && (live === files.get(path)!.text || live === proposed), `Gateway rollback found unrelated changes in ${path}`);
  }
  for (const [path, proposed] of [...writes].reverse()) {
    signal.throwIfAborted();
    const text = files.get(path)!.text, live = await readOptional(path);
    assert.ok(live === text || live === proposed, `Gateway rollback found unrelated changes in ${path}`);
    if (live === text) continue;
    if (text === undefined) await rm(path);
    else await replaceInstalled(path, text, before.platform, signal, live === undefined);
  }
}

export type Captured = { writes: Writes; unread?: unknown };
/** Never throws, so a failed read cannot replace the install error; recovery refuses on `unread`. */
export async function captureWrites(snapshots: Baseline["snapshots"]): Promise<Captured> {
  const writes = new Map<string, string | undefined>();
  try {
    for (const { path, text } of snapshots) {
      const live = await readOptional(path);
      if (live !== text) writes.set(path, live);
    }
    return { writes };
  } catch (unread) { return { writes, unread }; }
}

/** Recovers when the host never flips back, then still fails with the wait error. */
export async function afterHostFlip(wait: () => Promise<unknown>, flipped: () => Promise<void>, recover: () => Promise<void>): Promise<void> {
  try { await wait(); }
  catch (cause) {
    try { await recover(); }
    catch (error) { throw new AggregateError([cause, error], "Host never restored own-logins and member recovery failed"); }
    throw new Error("Host never restored own-logins; member recovered", { cause });
  }
  await flipped();
}

type MemberRecovery = Captured & { backup: string; before: Baseline;
  supervisor: ReturnType<typeof gatewaySupervisor>; connector: SupervisorState; finish: (signal: AbortSignal) => Promise<void> };

/** Restores a member whose host never flipped back; any failure leaves the backup and the reset marker and stops. */
export async function recoverMember({ backup, before, writes, unread, supervisor, connector, finish }: MemberRecovery, signal: AbortSignal): Promise<void> {
  await requireNoGatewayReset(before.resetMarker);
  await restoreOrReset(before.resetMarker, backup, async () => {
    if (unread !== undefined) throw new Error("Member install changes could not be read", { cause: unread });
    assert.ok(connector.definition !== undefined, "Member connector snapshot has no definition");
    const name = memberConnector, path = supervisor.definitionPath(name);
    const snapshot = { pending: null, recorded: [{ path, text: connector.definition },
      ...connector.task === undefined ? [] : [{ path: taskPath(name), text: connector.task }]] };
    const live = (await loadRecord(before.recordPath)).services[name];
    assert.ok(supervisor.owns(name, await supervisor.inspect(name, signal), live), `${name} service ownership changed`);
    await supervisor.stop(name, signal, live);
    await restoreSnapshots(backup, before, writes, signal);
    for (const { path: file, text } of before.snapshots) assert.ok(await readOptional(file) === text, `Member file differs from baseline: ${file}`);
    await finish(signal);
    if ((await supervisor.inspect(name, signal)).definition !== connector.definition)
      await replaceInstalled(path, (connector.task === undefined ? "" : "\uFEFF") + connector.definition, before.platform, signal);
    assert.ok(supervisor.owns(name, await supervisor.inspect(name, signal), snapshot), "Member connector differs from its snapshot");
    await supervisor.start(name, signal);
    const after = await supervisor.inspect(name, signal);
    assert.ok(after.loaded && after.active === (connector.task !== undefined) && supervisor.owns(name, after, snapshot) &&
      supervisor.owns(name, after, before.record.services[name]), "Member connector differs from its snapshot");
  });
}
