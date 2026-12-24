import {
  chmodSync, closeSync, constants, ftruncateSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { loadConfig } from "@cairn/contract/config";
import { isJudgeCredentialReference } from "@cairn/contract/review-history-tools";
import { judgeCredentialRoot } from "./judge-credential.ts";
import { windowsCredentialFile, windowsCredentialRoot } from "./credential-windows.ts";
import {
  credentialEndpoint, credentialTempLocation, currentCredentialBoot, directoryStamp, fileStamp, HEADER_NAME, JUDGE_HANDOFF_LIFETIME_MS, MAX_TOKEN_BYTES, PANEL_HANDOFF_LIFETIME_MS,
  privateCredentialDirectory, privateCredentialFile, readCredentialReceipt, RECEIPT_NAME, type CredentialKind,
  type CredentialReceipt, verifyPrivateAccess,
} from "./seat-credential.ts";

export type OwnerRoute = { endpoint: URL; baseUrl: string };

/** Parses the owner's route options; a judge handoff also needs exactly one route that passed its pin, and the connector's state folder. */
export async function ownerRoutes(arguments_: string[], environment: NodeJS.ProcessEnv, fleet: boolean, judgeHandoff: boolean) {
  const routes = new Map<CredentialKind, OwnerRoute | null>();
  const addRoute = (kind: CredentialKind, baseUrl: string) => {
    try { routes.set(kind, { endpoint: credentialEndpoint(kind, baseUrl), baseUrl }); }
    catch { routes.set(kind, null); }
  };
  for (let index = 0; index < arguments_.length; index += 1) {
    const option = arguments_[index];
    const value = arguments_[index + 1];
    const hasValue = value && !value.startsWith("--");
    if (option === "--fleet-gateway" && !routes.has("gateway") && hasValue) {
      const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/v1$/u.exec(value)?.[1];
      if (!port || Number(port) === 80 || Number(port) > 65535) throw new Error("Invalid fleet gateway URL");
      routes.set("gateway", { endpoint: credentialEndpoint("gateway", value), baseUrl: value });
      index += 1;
    } else if (option === "--gateway" && !fleet && !routes.has("gateway")) {
      const origin = environment.YO_PROXY_URL ?? "http://127.0.0.1:4141";
      addRoute("gateway", origin.replace(/\/$/u, "") + "/v1");
    } else if (option === "--google" && !routes.has("direct") && hasValue) {
      addRoute("direct", value);
      index += 1;
    } else if (option === "--openrouter" && !routes.has("openrouter") && hasValue) {
      addRoute("openrouter", value);
      index += 1;
    } else {
      throw new Error("Invalid credential owner arguments");
    }
  }
  if (!judgeHandoff) return { routes, stateRoot: undefined };
  const [route] = routes.values();
  if (routes.size !== 1 || !route) throw new Error("Judge handoff requires one paid route");
  const stateRoot = (await loadConfig({ environment })).connector?.paths.stateRoot;
  if (stateRoot === undefined) throw new Error("Judge connector is not configured");
  return { routes, stateRoot };
}

export function credentialToken(value: string | undefined): string | undefined {
  return value && value.length <= MAX_TOKEN_BYTES && /^[A-Za-z0-9._~+/-]+=*$/u.test(value) ? value : undefined;
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return "a value that is not an error";
  const code = "code" in error ? " " + String(error.code) : "";
  return error.name + code + ": " + error.message.split(/\r?\n/u)[0]!;
}

/** One stderr line naming the step and the error with its causes, every credential value replaced. */
export function ownerFailure(step: string, error: unknown, tokens: readonly string[]): string {
  const chain: string[] = [];
  for (let link: unknown = error; chain.length < 4; link = link instanceof Error ? link.cause : undefined) {
    chain.push(describeError(link));
    if (!(link instanceof Error) || link.cause === undefined) break;
  }
  // Replace before capping, or a credential cut by the cap prints its prefix; longest first, or a token inside a longer one leaves its tail.
  const line = `Review credential owner failed at ${step}: ${chain.join(" <- ")}`;
  const longestFirst = [...new Set(tokens)].toSorted((left, right) => right.length - left.length);
  return longestFirst.reduce((text, token) => text.replaceAll(token, "[credential]"), line).slice(0, 400);
}

export function prepareOwnerCredential(
  directory: string, kind: CredentialKind, endpoint: URL, value: string, issuedAt = Date.now(),
  verifyReceipt: (receipt: string) => void = () => {},
  directoryId = directoryStamp(privateCredentialDirectory(directory)),
  reference?: string,
) {
  const token = credentialToken(value);
  if (!token) throw new Error("Seat credential has invalid syntax");
  const boot = currentCredentialBoot();
  const path = join(directory, HEADER_NAME);
  const receipt: CredentialReceipt = {
    version: 1, kind, endpoint: endpoint.href, boot, issuedAt, expiresAt: issuedAt + (reference === undefined ? PANEL_HANDOFF_LIFETIME_MS : JUDGE_HANDOFF_LIFETIME_MS),
    header: "", directory: directoryId,
    ...(reference === undefined ? {} : { reference }),
  };
  verifyReceipt(JSON.stringify(receipt));
  return (recheck = () => {}) => {
    const verifyDirectory = () => {
      recheck();
      const info = privateCredentialDirectory(directory);
      if (directoryStamp(info) !== directoryId) {
        throw new Error("Seat credential directory changed");
      }
      return info.dev;
    };
    const held: { descriptor: number; written: boolean }[] = [];
    const stageFile = (file: string, content: string) => {
      verifyDirectory();
      const descriptor = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      const entry = { descriptor, written: false };
      held.push(entry);
      const verifyFile = (allowEmpty: boolean) => {
        const device = verifyDirectory();
        const info = process.platform === "win32" ? windowsCredentialFile(file, descriptor, 2048, allowEmpty)
          : privateCredentialFile(descriptor, 2048, allowEmpty);
        verifyPrivateAccess(file);
        if (info.dev !== device || fileStamp(info) !== fileStamp(lstatSync(file, { bigint: true }))) {
          throw new Error("Seat credential file changed");
        }
        verifyDirectory();
        return fileStamp(info);
      };
      verifyFile(true);
      entry.written = true;
      writeFileSync(descriptor, content);
      const stamp = verifyFile(false);
      return { stamp, recheck: () => {
        if (verifyFile(false) !== stamp) throw new Error("Seat credential file changed");
      } };
    };
    let published = false;
    let publicationError: unknown;
    try {
      const header = stageFile(path, "Authorization: Bearer " + token + "\n");
      receipt.header = header.stamp;
      const serialized = JSON.stringify(receipt);
      verifyReceipt(serialized);
      header.recheck();
      const metadata = stageFile(join(directory, RECEIPT_NAME), serialized);
      header.recheck();
      metadata.recheck();
      published = true;
    } catch (error) { publicationError = error; }
    let cleanupFailed = false;
    for (const { descriptor, written } of held.reverse()) {
      try { if (!published && written) ftruncateSync(descriptor, 0); }
      catch { cleanupFailed = true; }
      try { closeSync(descriptor); }
      catch { cleanupFailed = true; }
    }
    if (cleanupFailed) throw new Error("Seat credential file cleanup failed");
    if (!published) throw publicationError;
    return path;
  };
}

export function writeOwnerCredential(
  directory: string, kind: CredentialKind, endpoint: URL, value: string, issuedAt = Date.now(),
  reference?: string,
): string {
  return prepareOwnerCredential(directory, kind, endpoint, value, issuedAt, undefined, undefined, reference)();
}

export function credentialOwnerRoot(verifyPath: (path: string) => void = () => {}, stateRoot?: string): string {
  if (process.platform === "win32") return windowsCredentialRoot(true, verifyPath);
  const parent = stateRoot ?? credentialTempLocation();
  verifyPath(parent);
  const root = stateRoot === undefined ? join(parent, "cairn-review-credentials-" + process.geteuid?.()) : judgeCredentialRoot(stateRoot);
  verifyPath(root);
  try { mkdirSync(root, { mode: 0o700 }); }
  catch (error: unknown) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (privateCredentialDirectory(root).dev !== lstatSync(parent, { bigint: true }).dev) {
    throw new Error("Seat credential filesystem differs from its verified parent");
  }
  return root;
}

export function createCredentialDirectory(root: string, verifyPath: (path: string) => void = () => {}): string {
  if (process.platform === "win32") privateCredentialDirectory(root);
  const directory = mkdtempSync(join(root, "seat-"));
  const stamp = directoryStamp(lstatSync(directory, { bigint: true }));
  try {
    verifyPath(join(directory, HEADER_NAME));
    if (process.platform !== "win32") chmodSync(directory, 0o700);
    if (privateCredentialDirectory(directory).dev !== lstatSync(root, { bigint: true }).dev) {
      throw new Error("Seat credential filesystem differs from its owner directory");
    }
    return directory;
  } catch (error: unknown) {
    const current = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (current?.isDirectory() && directoryStamp(current) === stamp) rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

export function sweepOwnerCredentials(root: string): void {
  const boot = currentCredentialBoot();
  const now = Date.now();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isJudgeCredentialReference(entry.name)) continue;
    const directory = join(root, entry.name);
    try {
      const info = privateCredentialDirectory(directory);
      const age = now - Number(info.birthtimeMs > 0n ? info.birthtimeMs : info.ctimeMs);
      // With no receipt the publication was interrupted, which no run depends on.
      let expired = age >= JUDGE_HANDOFF_LIFETIME_MS;
      try {
        const receipt = readCredentialReceipt(directory);
        if (receipt.directory === directoryStamp(info)) expired = receipt.boot !== boot || now >= receipt.expiresAt;
      } catch {
        // An interrupted publication may have written a header before it wrote the receipt.
      }
      if (expired && (process.platform !== "win32" || directoryStamp(privateCredentialDirectory(directory)) === directoryStamp(info))) {
        rmSync(directory, { recursive: true, force: true });
      }
    } catch {
      continue;
    }
  }
}
