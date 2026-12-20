import { createHash } from "node:crypto";
import { linkSync, lstatSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  parseCorpusApprovalResult, type CorpusApprovalReadPayload, type CorpusApprovalResult, type CorpusApprovalSavePayload,
} from "@cairn/contract/fleet";
import {
  bindPublishPolicy, publishFileIdentity, PUBLISH_FILE_BYTE_LIMIT, PUBLISH_POLICY_FILENAME, readBoundPublishPolicy, readPrivatePublishFile,
  type PublishPolicyBinding, type StoredPublishPolicy,
} from "@cairn/corpus-core";
import { corpusConfigPath } from "@cairn/corpus-core/corpus-write-guard";
import { SYSTEM_DURABLE_WRITE_OPERATIONS, writeFileDurably, type writeFileDurablyExclusive } from "../durable-write.ts";

export interface CorpusApprovalPort {
  read(payload: CorpusApprovalReadPayload, check: () => void): Promise<CorpusApprovalResult>;
  save(payload: CorpusApprovalSavePayload, check: () => void, onAccepted: () => void): Promise<CorpusApprovalResult>;
}

type ReadyPolicy = Extract<StoredPublishPolicy, { approvalRequired: boolean }>;
type ApprovalBinding = PublishPolicyBinding & Readonly<{ configs: ReadonlyMap<string, string> }>;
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

function rootIdentity(binding: PublishPolicyBinding): string {
  return createHash("sha256").update(JSON.stringify([binding.root, binding.identity.dev, binding.identity.ino])).digest("hex");
}

function state(binding: PublishPolicyBinding, approvalRequired: boolean): CorpusApprovalResult {
  return { outcome: "state", rootId: rootIdentity(binding), approvalRequired };
}

function unchanged(before: ReadyPolicy, after: StoredPublishPolicy): boolean {
  if (before.kind === "missing") return after.kind === "missing";
  return after.kind === "valid" && before.identity === after.identity && before.approvalRequired === after.approvalRequired;
}

function assertBindingCurrent(binding: ApprovalBinding): void {
  const directory = lstatSync(binding.directory);
  const root = lstatSync(binding.root);
  if (directory.dev !== binding.directoryIdentity.dev || directory.ino !== binding.directoryIdentity.ino
    || root.dev !== binding.identity.dev || root.ino !== binding.identity.ino) throw new Error("Corpus policy binding changed");
  for (const [path, identity] of binding.configs) {
    if (publishFileIdentity(statSync(path, { bigint: true })) !== identity) throw new Error("Corpus authorization changed");
  }
}

function assertPolicyTarget(binding: ApprovalBinding, before: ReadyPolicy, destination: string): void {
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

type ApprovalWrites = Pick<typeof SYSTEM_DURABLE_WRITE_OPERATIONS, "rename" | "syncDirectory">;
type ApprovalOptions = Readonly<{
  root: () => Promise<string>;
  environment: NodeJS.ProcessEnv;
  managedConfigPath?: string;
  audit?: typeof writeFileDurablyExclusive;
  writes?: ApprovalWrites;
}>;

export class CanonicalCorpusApproval implements CorpusApprovalPort {
  #tail = Promise.resolve();
  readonly #options: ApprovalOptions;

  constructor(options: ApprovalOptions) {
    this.#options = options;
  }

  #queue<Result>(turn: () => Promise<Result>): Promise<Result> {
    const result = this.#tail.then(turn);
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }

  async #bind(): Promise<ApprovalBinding> {
    const { environment, managedConfigPath, root } = this.#options;
    const configs = new Map([corpusConfigPath(environment), ...(managedConfigPath === undefined ? [] : [managedConfigPath])]
      .map((path) => [path, publishFileIdentity(statSync(path, { bigint: true }))]));
    const binding = { ...await bindPublishPolicy(await root(), environment), configs };
    assertBindingCurrent(binding);
    return binding;
  }

  read(payload: CorpusApprovalReadPayload, check: () => void): Promise<CorpusApprovalResult> {
    return this.#queue(async () => {
      check();
      if (!payload.accessIdentity.trim()) return { outcome: "refused" };
      if (process.platform === "win32") return { outcome: "unsupported" };
      const binding = await this.#bind().catch(() => undefined);
      if (binding === undefined) return { outcome: "refused" };
      const policy = await readBoundPublishPolicy(binding);
      check();
      assertBindingCurrent(binding);
      return "approvalRequired" in policy ? state(binding, policy.approvalRequired) : { outcome: policy.kind };
    });
  }

  save(payload: CorpusApprovalSavePayload, check: () => void, onAccepted: () => void): Promise<CorpusApprovalResult> {
    return this.#queue(async () => {
      check();
      if (!payload.accessIdentity.trim() || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(payload.saveId)) {
        return { outcome: "refused" };
      }
      if (process.platform === "win32") return { outcome: "unsupported" };
      const binding = await this.#bind().catch(() => undefined);
      if (binding === undefined) return { outcome: "refused" };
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

    const policy = await readBoundPublishPolicy(binding);
    const prepared = await this.#prepare(binding, payload, policy).catch((): CorpusApprovalResult => ({ outcome: "refused" }));
    const intent: AuditIntent = { saveId, time: new Date().toISOString(), accessIdentity, root: binding.root,
      rootId, old: "approvalRequired" in policy ? policy.approvalRequired : null, requested };
    const largestOutcome = JSON.stringify({ outcome: "state", ...intent, approvalRequired: requested });
    if (Buffer.byteLength(largestOutcome) > PUBLISH_FILE_BYTE_LIMIT) return { outcome: "refused" };
    let installed = false;
    const audit = this.#options.audit;
    const write = (path: string, contents: string) => audit === undefined
      ? writeAudit(binding, path, contents, () => { installed = true; }, this.#options.writes?.syncDirectory)
      : audit(path, contents, 0o600);
    check();
    if (!write(intentPath, JSON.stringify(intent)).written) {
      if (!installed) return { outcome: "audit-failed" };
      onAccepted();
      return { outcome: "unknown" };
    }
    onAccepted();
    const result = this.#finish(binding, prepared, requested, check);
    return write(outcomePath, JSON.stringify({ ...result, ...intent, time: new Date().toISOString() })).written
      ? result : { outcome: "unknown" };
  }

  async #prepare(binding: PublishPolicyBinding, payload: CorpusApprovalSavePayload, before: StoredPublishPolicy): Promise<ReadyPolicy | CorpusApprovalResult> {
    if (payload.rootId !== rootIdentity(binding)) return { outcome: "wrong-root" };
    if (!("approvalRequired" in before)) return { outcome: before.kind };
    const fresh = await this.#bind();
    if (rootIdentity(fresh) !== payload.rootId || fresh.directory !== binding.directory
      || fresh.directoryIdentity.dev !== binding.directoryIdentity.dev || fresh.directoryIdentity.ino !== binding.directoryIdentity.ino
      || !unchanged(before, await readBoundPublishPolicy(fresh))) return { outcome: "refused" };
    return before;
  }

  #finish(binding: ApprovalBinding, prepared: ReadyPolicy | CorpusApprovalResult, approvalRequired: boolean, check: () => void): CorpusApprovalResult {
    if ("outcome" in prepared) return prepared;
    const destination = join(binding.directory, PUBLISH_POLICY_FILENAME);
    if (prepared.approvalRequired !== approvalRequired) return this.#commit(binding, destination, prepared, approvalRequired, check);
    try {
      assertPolicyTarget(binding, prepared, destination);
      return state(binding, approvalRequired);
    } catch {
      return { outcome: "refused" };
    }
  }

  #commit(binding: ApprovalBinding, destination: string, before: ReadyPolicy, approvalRequired: boolean, check: () => void): CorpusApprovalResult {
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
}
