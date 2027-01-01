import { constants, createCipheriv, createDecipheriv, privateDecrypt, publicEncrypt, randomBytes, type KeyObject } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { bundled, harnessRoot } from "../packages/journeys/support/driver-entry.mts";

// V1: CAIRNS01, 384-byte RSA-OAEP-SHA256 wrapped key, 12-byte nonce, 16-byte GCM tag, then ciphertext.
const marker = Buffer.from("CAIRNS01");
const nonceAt = marker.length + 384, tagAt = nonceAt + 12, ciphertextAt = tagAt + 16;
const oaep = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" };

const hasInstallScreenHeader = (bytes: Buffer): boolean => bytes.length > ciphertextAt && bytes.subarray(0, marker.length).equals(marker);

export function encryptInstallScreen(screen: Buffer, publicKey: Buffer | KeyObject): Buffer {
  if (screen.length === 0) throw new Error("Empty install screen");
  const key = randomBytes(32), nonce = randomBytes(12);
  const wrapped = publicEncrypt({ key: publicKey, ...oaep }, key);
  if (wrapped.length !== nonceAt - marker.length) throw new Error("Unexpected install screen key size");
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(screen), cipher.final()]);
  return Buffer.concat([marker, wrapped, nonce, cipher.getAuthTag(), ciphertext]);
}

export function decryptInstallScreen(bytes: Buffer, privateKey: Buffer | KeyObject): Buffer {
  if (!hasInstallScreenHeader(bytes)) throw new Error("Invalid install screen header");
  const key = privateDecrypt({ key: privateKey, ...oaep }, bytes.subarray(marker.length, nonceAt));
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(nonceAt, tagAt), { authTagLength: 16 });
  decipher.setAuthTag(bytes.subarray(tagAt, ciphertextAt));
  return Buffer.concat([decipher.update(bytes.subarray(ciphertextAt)), decipher.final()]);
}

export const HERDR_CAPTURE_CEILING_MS = 4_500;
export async function installedHerdr(tools: string): Promise<string> {
  const folder = (await readdir(tools)).find(name => name.startsWith("herdr-"));
  if (!folder) throw new Error("Installed Herdr missing");
  return join(tools, folder, process.platform === "win32" ? "herdr.exe" : "herdr");
}

export const browserAgents = ["claude", "codex"] as const;
export type BrowserAgent = typeof browserAgents[number];
export const paneName = (kind: BrowserAgent) => `panes-browser-${kind}.log`;
export const panePath = (base: string, kind: BrowserAgent) => base.replace(/\.log$/u, `-${kind}.log`);
export const isStagedPane = (name: string) => /^panes-browser(?:[.-]|$)|\.enc$/iu.test(name);
export const bundleStatus = (problems: readonly string[]) => problems.length ? `Incomplete bundle:\n${problems.join("\n")}\n` : "Complete bundle\n";
export const readInstallScreenKey = () => readFile(join(harnessRoot, bundled ? "install-screens-public.pem" : "ci/install-screens-public.pem"));

export async function publishBrowserScreens(upload: string, base: string | undefined, agents: readonly BrowserAgent[], read: (path: string) => Promise<Buffer | undefined> = readFile, remove: (path: string) => Promise<unknown> = rm, reportName: (path: string, kind: BrowserAgent) => string = (_path, kind) => paneName(kind)): Promise<string[]> {
  const problems: string[] = [];
  for (const kind of browserAgents) await rm(join(upload, paneName(kind).replace(/\.log$/u, ".enc")), { force: true });
  await rm(join(upload, "bundle-status.txt"), { force: true });
  if (base === undefined) return problems;
  for (const kind of agents) {
    const name = paneName(kind), source = panePath(base, kind);
    const filename = name.replace(/\.log$/u, ".enc"), destination = join(upload, filename);
    const bytes = await read(source).catch(() => undefined);
    if (!bytes?.length) {
      problems.push(`BROWSER_PANE_READ_FAILED ${reportName(source, kind)}`);
      continue;
    }
    try {
      const key = await readInstallScreenKey();
      await mkdir(upload, { recursive: true, mode: 0o700 });
      await writeFile(destination, encryptInstallScreen(bytes, key), { flag: "wx", mode: 0o600 });
      await remove(source);
      console.log(`BROWSER_PANE_PUBLICATION ${filename} encrypted`);
    } catch {
      await rm(destination, { force: true });
      problems.push(`BROWSER_SCREEN_ENCRYPT_FAILED ${reportName(source, kind).replace(/\.log$/u, ".enc")}`);
    }
  }
  for (const problem of problems) console.log(`::warning::${problem}`);
  return problems;
}

export async function publishMacScreens(upload: string, browserBase: string | undefined, dayBase: string | undefined, agents: readonly BrowserAgent[],
  read: (path: string) => Promise<Buffer | undefined>, remove: (path: string) => Promise<unknown>): Promise<string[]> {
  const problems = await publishBrowserScreens(upload, browserBase, agents, read, remove);
  if (dayBase !== undefined) problems.push(...await publishBrowserScreens(join(upload, "one-computer"), dayBase, ["claude"], read, remove, source => basename(source)));
  return problems;
}
