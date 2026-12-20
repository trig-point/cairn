import { captureLoggedToolProcess } from "./setup-tool-process.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { link, readFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseMachineCredential } from "@cairn/contract/fleet";
import { writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { readOptionalText, type HostPaths } from "./host-install-config.ts";
import { WindowsPrivateFileNotOwnedError, WindowsPrivatePublicationError, type WindowsPrivateWriteOperations } from "./windows-private-publication.ts";

import type { KeyRunner, WindowsKeyCheck } from "./install-shared-types.ts";
export const runKeyTool: KeyRunner = argumentsList => captureLoggedToolProcess({ platform: process.platform, architecture: process.arch,
  environment: process.env, signal: new AbortController().signal }, "ssh-keygen", argumentsList, process.env);

export type MaterialPlan = Readonly<{ credentialText: string | undefined; publicKey: string | undefined; keyAction: "generate" | "recover" | "keep"; random?: () => Uint8Array }>;

export async function inspectHostCredential(paths: Pick<HostPaths, "credentialPath">, nodeId: string, problems: string[]): Promise<string | undefined> {
  const credentialText = await readOptionalText(paths.credentialPath);
  if (credentialText !== undefined) {
    try {
      const credential = parseMachineCredential(JSON.parse(credentialText));
      if (credential.nodeId !== nodeId) problems.push(`invalid credential ${paths.credentialPath}`);
    } catch { problems.push(`invalid credential ${paths.credentialPath}`); }
  }
  return credentialText;
}

export async function inspectHostMaterials(paths: Pick<HostPaths, "credentialPath" | "keyPath">, nodeId: string, runner: KeyRunner, problems: string[]): Promise<MaterialPlan> {
  const credentialText = await inspectHostCredential(paths, nodeId, problems);
  const privateText = await readOptionalText(paths.keyPath);
  const publicText = await readOptionalText(`${paths.keyPath}.pub`);
  if (privateText === undefined) {
    if (publicText !== undefined) problems.push(`stray public key ${paths.keyPath}.pub`);
    return { credentialText, publicKey: undefined, keyAction: "generate" };
  }
  const derived = await runner(["-y", "-P", "", "-f", paths.keyPath]);
  const publicKey = keyParts(derived.stdout);
  if (derived.exitCode !== 0 || publicKey === undefined) problems.push(`unreadable private key ${paths.keyPath}`);
  if (publicText !== undefined && keyParts(publicText) !== publicKey) problems.push(`deploy key halves disagree ${paths.keyPath}`);
  return { credentialText, publicKey, keyAction: publicText === undefined ? "recover" : "keep" };
}

function keyParts(text: string): string | undefined {
  const [kind, data] = text.trim().split(/\s+/u);
  return kind === "ssh-ed25519" && data !== undefined && /^[A-Za-z0-9+/]+={0,2}$/u.test(data) ? `${kind} ${data}` : undefined;
}

export async function publishHostMaterials(paths: Pick<HostPaths, "credentialPath" | "keyPath">, nodeId: string, plan: MaterialPlan, runner: KeyRunner, checkKey?: WindowsKeyCheck, environment: NodeJS.ProcessEnv = {}, operations?: ConfigWriteOperations, platform: NodeJS.Platform = process.platform): Promise<string> {
  await mkdir(dirname(paths.credentialPath), { recursive: true, mode: 0o700 });
  await mkdir(dirname(paths.keyPath), { recursive: true, mode: 0o700 });
  const created: string[] = [];
  const remember = (path: string): Promise<void> => {
    if (platform === "win32") created.push(path);
    return Promise.resolve();
  };
  try {
    if (plan.credentialText === undefined) {
      await remember(paths.credentialPath);
      await publishHostCredential(paths, nodeId, plan.credentialText, operations, plan.random);
    }
    await publishDeployKey(paths.keyPath, nodeId, plan, runner, remember, operations, checkKey, environment);
    const publicText = await readOptionalText(`${paths.keyPath}.pub`);
    if (publicText === undefined || keyParts(publicText) === undefined) throw new Error("deploy public key unavailable");
    if (checkKey !== undefined) {
      const refusal = await checkKey(paths.keyPath, environment);
      if (refusal !== undefined) throw new WindowsPrivatePublicationError(refusal);
    }
    return publicText.trim();
  } catch (error) {
    const cleanupErrors = await cleanupCreatedMaterials(created, operations);
    if (cleanupErrors.length > 0) throw new WindowsPrivatePublicationError(`private publication failed: ${error instanceof Error ? error.message : String(error)}; cleanup failed: ${cleanupErrors.join("; ")}`, { cause: error });
    throw error;
  }
}

export async function publishHostCredential(paths: Pick<HostPaths, "credentialPath">, nodeId: string, credentialText: string | undefined, operations?: ConfigWriteOperations, random: () => Uint8Array = () => randomBytes(32)): Promise<void> {
  if (credentialText !== undefined) return;
  await mkdir(dirname(paths.credentialPath), { recursive: true, mode: 0o700 });
  await writeConfigFileAtomically(paths.credentialPath, `${JSON.stringify({ nodeId, secret: Buffer.from(random()).toString("base64url") })}\n`, { replaceExisting: false }, operations);
}

async function cleanupCreatedMaterials(created: string[], operations?: ConfigWriteOperations): Promise<string[]> {
  const failures: string[] = [];
  for (const path of created.reverse()) {
    try {
      if (operations !== undefined) await operations.removeFile(path);
      else await rm(path);
    } catch (error) { if (!(error instanceof WindowsPrivateFileNotOwnedError) && (error as NodeJS.ErrnoException).code !== "ENOENT") failures.push(`${path}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  return failures;
}

async function publishDeployKey(path: string, nodeId: string, plan: MaterialPlan, runner: KeyRunner, remember: (path: string) => Promise<void>, operations?: ConfigWriteOperations, checkKey?: WindowsKeyCheck, environment: NodeJS.ProcessEnv = {}): Promise<void> {
  const comment = `cairn-${nodeId}-corpus`;
  if (plan.keyAction === "generate") {
    await generateDeployKey(path, comment, runner, remember, operations, checkKey, environment);
  } else if (plan.keyAction === "recover") {
    if (plan.publicKey === undefined) throw new Error("deploy key recovery failed");
    await remember(`${path}.pub`);
    await writeConfigFileAtomically(`${path}.pub`, `${plan.publicKey} ${comment}\n`, { replaceExisting: false }, operations);
  }
}

async function generateDeployKey(path: string, comment: string, runner: KeyRunner, remember: (path: string) => Promise<void>, operations: ConfigWriteOperations | undefined, checkKey: WindowsKeyCheck | undefined, environment: NodeJS.ProcessEnv): Promise<void> {
    const windowsOperations = operations !== undefined && "createPrivateDirectory" in operations ? operations as WindowsPrivateWriteOperations : undefined;
    const temporary = windowsOperations === undefined ? await mkdtemp(join(dirname(path), "key-")) : join(dirname(path), `key-${randomUUID()}`);
    if (windowsOperations !== undefined) await windowsOperations.createPrivateDirectory(temporary);
    try {
      const key = join(temporary, "key");
      const generated = await runner(["-t", "ed25519", "-N", "", "-C", comment, "-q", "-f", key]);
      if (generated.exitCode !== 0) throw new Error("deploy key generation failed");
      if (checkKey !== undefined) {
        const refusal = await checkKey(key, environment);
        if (refusal !== undefined) throw new WindowsPrivatePublicationError(refusal);
      }
      await remember(path);
      if (operations !== undefined && "createPrivateDirectory" in operations) await writeConfigFileAtomically(path, await readFile(key, "utf8"), { replaceExisting: false }, operations);
      else await link(key, path);
      await remember(`${path}.pub`);
      const publicKey = keyParts(await readFile(`${key}.pub`, "utf8"));
      if (publicKey === undefined) throw new Error("deploy public key unavailable");
      await writeConfigFileAtomically(`${path}.pub`, `${publicKey} ${comment}\n`, { replaceExisting: false }, operations);
    } finally { await rm(temporary, { recursive: true, force: true }); }
}
