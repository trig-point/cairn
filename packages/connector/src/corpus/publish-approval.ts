import { createHash } from "node:crypto";
import { linkSync, lstatSync, rmSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  parseCorpusApprovalResult, type CorpusApprovalReadPayload, type CorpusApprovalResult, type CorpusApprovalSavePayload,
} from "@cairn/contract/fleet";
import {
  bindPublishPolicy, publishFileIdentity, PUBLISH_FILE_BYTE_LIMIT, PUBLISH_POLICY_FILENAME, readBoundPublishPolicy, readPrivatePublishFile,
  type PublishPolicyBinding, type PublishPrivacy, type StoredPublishPolicy,
} from "@cairn/corpus-core";
import { corpusConfigPath } from "@cairn/corpus-core/corpus-write-guard";
import { shownReason, SHOWN_REASON_LIMIT } from "@cairn/corpus-core/errors";
import { ConfigPublicationError, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { createWindowsConfigWriteOperations, type WindowsPrivateWriteOperations } from "@cairn/host-service";
import { SYSTEM_DURABLE_WRITE_OPERATIONS, writeFileDurably, type writeFileDurablyExclusive } from "../durable-write.ts";

export interface CorpusApprovalPort {
  read(payload: CorpusApprovalReadPayload, check: () => void): Promise<CorpusApprovalResult>;
  save(payload: CorpusApprovalSavePayload, check: () => void, onAccepted: () => void): Promise<CorpusApprovalResult>;
}

type ReadyPolicy = Extract<StoredPublishPolicy, { approvalRequired: boolean }>;
type ApprovalBinding = PublishPolicyBinding & Readonly<{ configs: ReadonlyMap<string, string> }>;
/** A policy file that is there but cannot be trusted; only turning approval on may replace it. */
type BrokenPolicy = Readonly<{ kind: "broken"; identity: string }>;
type Replaceable = ReadyPolicy | BrokenPolicy;
type CurrentPolicy = StoredPublishPolicy | BrokenPolicy;
type AuditIntent = Readonly<{
  saveId: string;
  accessIdentity: string;
  root: string;
  rootId: string;
  old: boolean | null;
  requested: boolean;
  time: string;
}>;

function sameRequest(intent: AuditIntent, request: CorpusApprovalSavePayload, root: string): boolean {
  return intent.saveId === request.saveId && intent.accessIdentity === request.accessIdentity
    && intent.root === root && intent.rootId === request.rootId && intent.requested === request.approvalRequired;
}

export function rootIdentity(binding: Pick<PublishPolicyBinding, "root" | "identity">): string {
  return createHash("sha256").update(JSON.stringify([binding.root, String(binding.identity.dev), String(binding.identity.ino)])).digest("hex");
}

function refusal(logPrefix: string, error: unknown, step = "binding"): CorpusApprovalResult {
  console.error(`${logPrefix} corpus approval ${step} failed:`, error);
  return { outcome: "refused", reason: shownReason(error instanceof Error ? error.message : String(error)) };
}

function state(binding: PublishPolicyBinding, approvalRequired: boolean): CorpusApprovalResult {
  return { outcome: "state", rootId: rootIdentity(binding), approvalRequired };
}

function unchanged(before: Replaceable, after: CurrentPolicy): boolean {
  if (before.kind === "missing") return after.kind === "missing";
  if (before.kind === "broken") return after.kind === "broken" && before.identity === after.identity;
  return after.kind === "valid" && before.identity === after.identity && before.approvalRequired === after.approvalRequired;
}

/** "Approval required" is the safe answer, so storing it asks nothing about who can change the file. */
async function currentPolicy(binding: PublishPolicyBinding, requested: boolean): Promise<CurrentPolicy> {
  if (!requested) return readBoundPublishPolicy(binding);
  const policy = await readBoundPublishPolicy({ ...binding, privacy: { ...binding.privacy, assertApprovalOff: () => Promise.resolve() } });
  if (policy.kind === "missing" || policy.kind === "valid") return policy;
  const file = lstatSync(join(binding.directory, PUBLISH_POLICY_FILENAME), { bigint: true, throwIfNoEntry: false });
  return file?.isFile() ? { kind: "broken", identity: publishFileIdentity(file) } : policy;
}

function assertBindingCurrent(binding: ApprovalBinding): void {
  const directory = lstatSync(binding.directory, { bigint: true });
  const root = lstatSync(binding.root, { bigint: true });
  if (directory.dev !== binding.directoryIdentity.dev || directory.ino !== binding.directoryIdentity.ino
    || root.dev !== binding.identity.dev || root.ino !== binding.identity.ino) throw new Error("Corpus policy binding changed");
  for (const [path, identity] of binding.configs) {
    if (publishFileIdentity(statSync(path, { bigint: true })) !== identity) throw new Error("Corpus authorization changed");
  }
}

function assertPolicyTarget(binding: ApprovalBinding, before: Replaceable, destination: string): void {
  assertBindingCurrent(binding);
  const target = lstatSync(destination, { bigint: true, throwIfNoEntry: false });
  if (before.kind === "missing" ? target !== undefined : target === undefined || publishFileIdentity(target) !== before.identity) {
    throw new Error("Corpus policy changed");
  }
}

function writeAudit(binding: ApprovalBinding, path: string, contents: string, installed: () => void,
  syncDirectory = SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory) {
  return writeFileDurably(path, contents, 0o600, {
    ...SYSTEM_DURABLE_WRITE_OPERATIONS,
    mkdir: () => undefined,
    syncDirectory,
    rename(from, to) {
      assertBindingCurrent(binding);
      linkSync(from, to);
      installed();
      unlinkSync(from);
    },
  });
}

type ApprovalWrite = Readonly<{ written: true }> | Readonly<{ written: false; installed: boolean }>;

async function writeWindowsAudit(binding: ApprovalBinding, path: string, contents: string,
  operations: WindowsPrivateWriteOperations, check: () => void, logPrefix: string): Promise<ApprovalWrite> {
  try {
    await writeConfigFileAtomically(path, contents, { replaceExisting: false }, {
      ...operations,
      commitWithoutReplacing(temporary, target, baseline) {
        assertBindingCurrent(binding);
        check();
        return operations.commitWithoutReplacing(temporary, target, baseline);
      },
    });
    return { written: true };
  } catch (error) {
    console.error(`${logPrefix} corpus approval audit write failed:`, error);
    return { written: false, installed: error instanceof ConfigPublicationError && error.outcome === "unconfirmed" };
  }
}

type ApprovalWrites = Pick<typeof SYSTEM_DURABLE_WRITE_OPERATIONS, "rename" | "syncDirectory">;
type ApprovalOptions = Readonly<{
  root: () => Promise<string>;
  environment: NodeJS.ProcessEnv;
  managedConfigPath?: string;
  logPrefix?: string;
  audit?: typeof writeFileDurablyExclusive;
  writes?: ApprovalWrites;
  /** Required on Windows, where the POSIX owner and mode checks do not apply. */
  privacy?: PublishPrivacy;
  windowsWrites?: WindowsPrivateWriteOperations;
}>;

export class CanonicalCorpusApproval implements CorpusApprovalPort {
  #tail = Promise.resolve();
  readonly #options: ApprovalOptions;
  readonly #logPrefix: string;

  constructor(options: ApprovalOptions) {
    this.#options = options;
    this.#logPrefix = options.logPrefix ?? "[cairn-connector]";
  }

  #unsupported(): boolean {
    return process.platform === "win32" && this.#options.privacy === undefined;
  }

  #windowsWrites(): WindowsPrivateWriteOperations | undefined {
    return process.platform === "win32" ? this.#options.windowsWrites ?? createWindowsConfigWriteOperations() : undefined;
  }

  #queue<Result>(turn: () => Promise<Result>): Promise<Result> {
    const result = this.#tail.then(turn);
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }

  async #bind(): Promise<ApprovalBinding> {
    const { environment, managedConfigPath, privacy, root } = this.#options;
    const configs = new Map([corpusConfigPath(environment), ...(managedConfigPath === undefined ? [] : [managedConfigPath])]
      .map((path) => [path, publishFileIdentity(statSync(path, { bigint: true }))]));
    const binding = { ...await bindPublishPolicy(await root(), environment, privacy), configs };
    assertBindingCurrent(binding);
    return binding;
  }

  read(payload: CorpusApprovalReadPayload, check: () => void): Promise<CorpusApprovalResult> {
    return this.#queue(async () => {
      check();
      if (!payload.accessIdentity.trim()) return { outcome: "refused" };
      if (this.#unsupported()) return { outcome: "unsupported" };
      const binding = await this.#bind().catch((error: unknown) => refusal(this.#logPrefix, error));
      if ("outcome" in binding) return binding;
      const policy = await readBoundPublishPolicy(binding);
      check();
      assertBindingCurrent(binding);
      if ("approvalRequired" in policy) return state(binding, policy.approvalRequired);
      console.error(`${this.#logPrefix} corpus approval read failed:`, policy);
      // Documents wait, and the box stays usable so that turning approval on can replace the file.
      return { outcome: "state", rootId: rootIdentity(binding), approvalRequired: false,
        unproved: policy.kind === "wrong-root" ? "The setting belongs to another corpus folder" : shownReason(policy.reason ?? "The setting file is damaged") };
    });
  }

  save(payload: CorpusApprovalSavePayload, check: () => void, onAccepted: () => void): Promise<CorpusApprovalResult> {
    return this.#queue(async () => {
      check();
      if (!payload.accessIdentity.trim() || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(payload.saveId)) {
        return { outcome: "refused" };
      }
      if (this.#unsupported()) return { outcome: "unsupported" };
      const binding = await this.#bind().catch((error: unknown) => refusal(this.#logPrefix, error));
      if ("outcome" in binding) return binding;
      return this.#saveBound(binding, payload, check, onAccepted);
    });
  }

  async #saveBound(binding: ApprovalBinding, payload: CorpusApprovalSavePayload, check: () => void, onAccepted: () => void): Promise<CorpusApprovalResult> {
    const { saveId, rootId, accessIdentity, approvalRequired: requested } = payload;
    const intentPath = join(binding.directory, `approval-${saveId}.intent.json`);
    const outcomePath = join(binding.directory, `approval-${saveId}.outcome.json`);
    const existing = await readPrivatePublishFile(binding, intentPath).catch(() => null);
    if (existing === null) {
      onAccepted();
      return { outcome: "unknown" };
    }
    if (existing !== undefined) {
      try {
        const intent = JSON.parse(existing.text) as AuditIntent;
        if (!sameRequest(intent, payload, binding.root)) return { outcome: "refused" };
        onAccepted();
        const settled = await readPrivatePublishFile(binding, outcomePath);
        if (settled === undefined) return { outcome: "unknown" };
        const recorded = JSON.parse(settled.text) as AuditIntent;
        assertBindingCurrent(binding);
        (this.#options.writes ?? SYSTEM_DURABLE_WRITE_OPERATIONS).syncDirectory(binding.directory);
        return sameRequest(recorded, payload, binding.root) ? parseCorpusApprovalResult(recorded) : { outcome: "unknown" };
      } catch {
        return { outcome: "unknown" };
      }
    }

    // The audit records only a proved old value; turning approval on goes ahead whatever the proof says.
    const proved = await readBoundPublishPolicy(binding);
    const policy = requested ? await currentPolicy(binding, true) : proved;
    const prepared = await this.#prepare(binding, payload, policy).catch((error: unknown) => refusal(this.#logPrefix, error, "check"));
    const intent: AuditIntent = { saveId, time: new Date().toISOString(), accessIdentity, root: binding.root,
      rootId, old: "approvalRequired" in proved ? proved.approvalRequired : null, requested };
    const largestOutcome = JSON.stringify({ outcome: "state", ...intent, approvalRequired: requested, reason: "x".repeat(SHOWN_REASON_LIMIT) });
    if (Buffer.byteLength(largestOutcome) > PUBLISH_FILE_BYTE_LIMIT) return { outcome: "refused" };
    const audit = this.#options.audit;
    const windows = this.#windowsWrites();
    // The outcome is written even for a cancelled save, because the change may already be in place.
    const write = async (path: string, contents: string, current = () => {}): Promise<ApprovalWrite> => {
      if (audit === undefined && windows !== undefined) return writeWindowsAudit(binding, path, contents, windows, current, this.#logPrefix);
      let installed = false;
      const result = audit === undefined
        ? writeAudit(binding, path, contents, () => { installed = true; }, this.#options.writes?.syncDirectory)
        : audit(path, contents, 0o600);
      return result.written ? { written: true } : { written: false, installed };
    };
    check();
    const recorded = await write(intentPath, JSON.stringify(intent), check);
    if (!recorded.written) {
      if (!recorded.installed) return { outcome: "audit-failed" };
      onAccepted();
      return { outcome: "unknown" };
    }
    onAccepted();
    const result = await this.#finish(binding, prepared, requested, check);
    return (await write(outcomePath, JSON.stringify({ ...result, ...intent, time: new Date().toISOString() }))).written
      ? result : { outcome: "unknown" };
  }

  async #prepare(binding: PublishPolicyBinding, payload: CorpusApprovalSavePayload, before: CurrentPolicy): Promise<Replaceable | CorpusApprovalResult> {
    if (payload.rootId !== rootIdentity(binding)) return { outcome: "wrong-root" };
    if (before.kind === "invalid-policy" || before.kind === "wrong-root") return { outcome: before.kind };
    const fresh = await this.#bind();
    if (rootIdentity(fresh) !== payload.rootId || fresh.directory !== binding.directory
      || fresh.directoryIdentity.dev !== binding.directoryIdentity.dev || fresh.directoryIdentity.ino !== binding.directoryIdentity.ino
      || !unchanged(before, await currentPolicy(fresh, payload.approvalRequired))) return { outcome: "refused" };
    // Do not report "approval off" as saved if the next read would reject it.
    // A stored "off" was already proved by the read above.
    if (!payload.approvalRequired && before.kind !== "broken" && before.approvalRequired) await fresh.privacy.assertApprovalOff(fresh.directory);
    return before;
  }

  async #finish(binding: ApprovalBinding, prepared: Replaceable | CorpusApprovalResult, approvalRequired: boolean,
    check: () => void): Promise<CorpusApprovalResult> {
    if ("outcome" in prepared) return prepared;
    const destination = join(binding.directory, PUBLISH_POLICY_FILENAME);
    if (prepared.kind === "broken" || prepared.approvalRequired !== approvalRequired) return this.#commit(binding, destination, prepared, approvalRequired, check);
    try {
      assertPolicyTarget(binding, prepared, destination);
      return state(binding, approvalRequired);
    } catch {
      return { outcome: "refused" };
    }
  }

  async #commit(binding: ApprovalBinding, destination: string, before: Replaceable, approvalRequired: boolean,
    check: () => void): Promise<CorpusApprovalResult> {
    const windows = this.#windowsWrites();
    if (windows !== undefined) return this.#commitWindows(binding, destination, before, approvalRequired, check, windows);
    const writes = this.#options.writes ?? SYSTEM_DURABLE_WRITE_OPERATIONS;
    let issued = false;
    const result = writeFileDurably(destination,
      JSON.stringify({ version: 1, authoringRoot: binding.root, approvalRequired }), 0o600, {
        ...SYSTEM_DURABLE_WRITE_OPERATIONS,
        mkdir: () => undefined,
        syncDirectory: writes.syncDirectory,
        rename(temporary, destination) {
          assertPolicyTarget(binding, before, destination);
          check();
          if (before.kind === "missing") linkSync(temporary, destination);
          else writes.rename(temporary, destination);
          issued = true;
          if (before.kind === "missing") unlinkSync(temporary);
        },
      });
    return result.written ? state(binding, approvalRequired) : { outcome: issued ? "unknown" : "refused" };
  }

  async #commitWindows(binding: ApprovalBinding, destination: string, before: Replaceable, approvalRequired: boolean,
    check: () => void, operations: WindowsPrivateWriteOperations): Promise<CorpusApprovalResult> {
    const contents = JSON.stringify({ version: 1, authoringRoot: binding.root, approvalRequired });
    let current = before;
    let removed = false;
    const assertCurrent = () => {
      assertPolicyTarget(binding, current, destination);
      check();
    };
    try {
      // Read before comparing the target, so a later change to the file fails the writer's baseline.
      const snapshot = before.kind === "missing" ? undefined
        : await operations.readSnapshot?.(destination, (bytes) => bytes.toString("utf8")).catch((error: unknown) => {
          if (!approvalRequired) throw error;
          // The writer will not touch a file others can change. Removing it is safe: no policy means "approval required".
          assertCurrent();
          rmSync(destination);
          removed = true;
          current = { kind: "missing", approvalRequired: true };
          return undefined;
        });
      assertCurrent();
      await writeConfigFileAtomically(destination, contents,
        { replaceExisting: current.kind !== "missing", baseline: snapshot?.baseline ?? null }, {
          ...operations,
          commitWithoutReplacing(temporary, target, baseline) {
            assertCurrent();
            return operations.commitWithoutReplacing(temporary, target, baseline);
          },
          commitReplacing(temporary, target, baseline) {
            assertCurrent();
            return operations.commitReplacing(temporary, target, baseline);
          },
        });
      return state(binding, approvalRequired);
    } catch (error) {
      console.error(`${this.#logPrefix} corpus approval save failed${removed ? " after the old policy file was removed" : ""}:`, error);
      // With the old file gone, "refused" would claim nothing changed.
      if (removed) return { outcome: "unknown" };
      return { outcome: error instanceof ConfigPublicationError && error.outcome === "unconfirmed" ? "unknown" : "refused" };
    }
  }
}
