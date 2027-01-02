#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { appendFile, lstat, mkdir, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { writeConfigFileAtomically, nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { SETUP_CLOUDFLARE_API, SETUP_CLOUDFLARE_TUNNEL_SUFFIX } from "@cairn/contract/config";
import { PRODUCT_NAMES } from "@cairn/contract/config-values";
import { CHECK_AGENT_MODELS } from "@cairn/contract";
import type { Browser, BrowserContext, Page } from "playwright";
import { helperFailureLine, isSafeAccessCode, safeDiagnosticLine, redactKnownText, tokenShapedText } from "./install-helper-diagnostic.mts";
import { captureTargets, saveCapture, startReadinessCapture } from "./install-failure-evidence.mts";
import { browserAgents, HERDR_CAPTURE_CEILING_MS, installedHerdr, paneName, panePath, type BrowserAgent } from "../../../ci/install-screens.mts";
import { redactCredentials } from "./client.mts";
import { captured as captureHerdrCommand } from "./install-run-files.mts";
import { inspectJourneyOutput } from "./journey-sign-in-evidence.mts";
import { HANG_CEILING_MS } from "./processes.mts";

export { SETUP_CLOUDFLARE_API, SETUP_CLOUDFLARE_TUNNEL_SUFFIX };

type Replica = "macos" | "windows";
type Json = Record<string, unknown>;
type Credentials = { replica: Replica; accountId: string; tokenId: string; clientId: string; clientSecret: string };
export type AccessRecord = { run: string; replica: Replica; accountId: string; tokenId: string; clientId: string; origin: string; hosts: string[];
  credentialIdentity: string; policyName: string; app?: Json; otp?: Json; policyId?: string; teamDomain?: string };
const object = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
function fail(code: string): never { throw new AccessFailure(code); }
export class AccessFailure extends Error {
  readonly code: string;
  readonly detail: string | undefined;
  constructor(code: string, attempts?: number, detail?: string) { super(attempts === undefined ? code : `${code} (${attempts} attempts)`); this.code = code; this.detail = detail; }
}
export function safeAccessError(error: unknown): string {
  return error instanceof AccessFailure && isSafeAccessCode(error.code) ? error.code : "ACCESS_FAILED";
}

// The browser's message names the target URL, which can carry a query string; only the error name, its code and the host are kept.
function navigationFailureDetail(error: unknown, host: string, secrets: readonly string[]): string {
  const name = error instanceof Error && /^[A-Za-z]+$/u.test(error.name) ? error.name : "Error";
  const message = (error instanceof Error ? error.message : String(error)).split(/\r?\n/u, 1)[0]!
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/giu, address => { try { return new URL(address).host; } catch { return "[URL removed]"; } });
  const reason = /\b(?:net::ERR|NS_ERROR|SSL_ERROR)_[A-Z0-9_]+\b/u.exec(message)?.[0] ?? safeDiagnosticLine(message, secrets)?.slice(0, 200) ?? "[message withheld]";
  return `${name} ${reason} host=${host}`;
}

export function accessBrowserFailureLine(error: unknown): string {
  const code = error instanceof AccessFailure ? safeAccessError(error) : "ACCESS_BROWSER_FAILED";
  return `Access browser failed: ${code}${error instanceof AccessFailure && error.detail ? ` (${error.detail})` : ""}`;
}

const windowsPrivateFile = String.raw`
$ErrorActionPreference='Stop'; $inputDocument=[Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Security.AccessControl; using System.Security.Principal; using Microsoft.Win32.SafeHandles;
public static class ReplicaPrivateFile {
  [StructLayout(LayoutKind.Sequential,Pack=4)] public struct Info { public uint Attributes; public long Created; public long Accessed; public long Written; public uint Volume; public uint HighSize; public uint LowSize; public uint Links; public uint HighId; public uint LowId; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint mode, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);
  [DllImport("advapi32.dll", SetLastError=true)] static extern uint GetSecurityInfo(SafeFileHandle handle, int kind, uint flags, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
  [DllImport("advapi32.dll")] static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
  static SecurityIdentifier User = WindowsIdentity.GetCurrent().User;
  public static SafeFileHandle Inspect(string path, bool directory) {
    SafeFileHandle handle=CreateFile(path, 0x80020000u, 1u, IntPtr.Zero, 3u, 0x00200000u | (directory ? 0x02000000u : 0u), IntPtr.Zero);
    if(handle.IsInvalid) throw new System.IO.IOException("PRIVATE_OPEN");
    try {
      Info info; if(!GetFileInformationByHandle(handle, out info) || (info.Attributes & 0x400u)!=0u || ((info.Attributes & 0x10u)!=0u)!=directory || (!directory && (info.Links!=1u || info.HighSize!=0u || info.LowSize>65536u))) throw new System.IO.IOException("PRIVATE_SHAPE");
      IntPtr owner,group,dacl,sacl,descriptor; if(GetSecurityInfo(handle,1,5u,out owner,out group,out dacl,out sacl,out descriptor)!=0u) throw new System.IO.IOException("PRIVATE_ACL");
      try {
        byte[] bytes=new byte[GetSecurityDescriptorLength(descriptor)]; Marshal.Copy(descriptor,bytes,0,bytes.Length); var security=new RawSecurityDescriptor(bytes,0);
        if(!User.Equals(security.Owner) || (security.ControlFlags & ControlFlags.DiscretionaryAclProtected)==0 || security.DiscretionaryAcl==null || security.DiscretionaryAcl.Count==0) throw new System.IO.IOException("PRIVATE_OWNER");
        foreach(GenericAce generic in security.DiscretionaryAcl) { var ace=generic as CommonAce; if(ace==null || ace.AceQualifier!=AceQualifier.AccessAllowed || !User.Equals(ace.SecurityIdentifier) || (ace.AceFlags & (AceFlags.Inherited | AceFlags.InheritOnly))!=0) throw new System.IO.IOException("PRIVATE_ACL"); }
      } finally { LocalFree(descriptor); }
      return handle;
    } catch { handle.Dispose(); throw; }
  }
  public static string Identity(SafeFileHandle handle) { Info info; if(!GetFileInformationByHandle(handle,out info)) throw new System.IO.IOException("PRIVATE_ID"); return info.Volume+":"+info.HighId+":"+info.LowId+":"+info.LowSize+":"+info.Written; }
}
'@
$path=[IO.Path]::GetFullPath([string]$inputDocument.path); $parent=[IO.Path]::GetDirectoryName($path)
for($ancestor=$parent; $ancestor; $ancestor=[IO.Path]::GetDirectoryName($ancestor)) { if([IO.Directory]::Exists($ancestor) -and (([IO.File]::GetAttributes($ancestor) -band 0x400) -ne 0)) { throw 'PRIVATE_REPARSE' } }
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
if($inputDocument.operation -eq 'directory') {
  if(-not [IO.Directory]::Exists($path)) { $security=[Security.AccessControl.DirectorySecurity]::new(); $security.SetOwner($sid); $security.SetAccessRuleProtection($true,$false); $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')); [IO.Directory]::CreateDirectory($path,$security) | Out-Null }
  $handle=[ReplicaPrivateFile]::Inspect($path,$true); $handle.Dispose(); exit
}
$parentHandle=if($inputDocument.ownedParent -eq $false) { $null } else { [ReplicaPrivateFile]::Inspect($parent,$true) }
try {
  if($inputDocument.operation -eq 'write') {
    $security=[Security.AccessControl.FileSecurity]::new(); $security.SetOwner($sid); $security.SetAccessRuleProtection($true,$false); $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow'))
    $stream=[IO.FileStream]::new($path,[IO.FileMode]::CreateNew,[Security.AccessControl.FileSystemRights]::FullControl,[IO.FileShare]::None,4096,[IO.FileOptions]::WriteThrough,$security)
    try { $bytes=[Convert]::FromBase64String($inputDocument.bytes); $stream.Write($bytes,0,$bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
  } else {
    $handle=[ReplicaPrivateFile]::Inspect($path,$false); $before=[ReplicaPrivateFile]::Identity($handle)
    $stream=[IO.FileStream]::new($handle,[IO.FileAccess]::Read)
    try { $bytes=New-Object byte[] 65537; $length=0; do { $count=$stream.Read($bytes,$length,$bytes.Length-$length); $length+=$count } while($count -gt 0 -and $length -lt $bytes.Length); if($length -gt 65536 -or $before -ne [ReplicaPrivateFile]::Identity($handle)) { throw 'PRIVATE_CHANGED' }; @{ bytes=[Convert]::ToBase64String($bytes,0,$length); identity=$before } | ConvertTo-Json -Compress } finally { $stream.Dispose() }
  }
} finally { if($parentHandle) { $parentHandle.Dispose() } }
`;

function accessFileClass(path: string, ownedParent: boolean): string {
  if (path === process.env.CAIRN_REPLICA_ACCESS_FILE) return "credentials";
  if (!ownedParent) return "api-file";
  const name = basename(path);
  if (name === "operation.lock") return "lock";
  if (name === "intent.json") return "record";
  if (name === "answers.json") return "answers";
  if (name === "access" || name.startsWith("cli-output-") || name.startsWith("browser-output-")) return "output-directory";
  return "private-file";
}

async function windowsFile(path: string, operation: string, bytes?: string, ownedParent = true, logicalPath = path): Promise<string> {
  return new Promise((resolveResult, reject) => {
    const began = performance.now(), signal = AbortSignal.timeout(HANG_CEILING_MS);
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsPrivateFile],
      { stdio: ["pipe", "pipe", "pipe"], signal, windowsHide: true });
    const chunks: Buffer[] = []; let size = 0, stderr = "", reported = false;
    child.stdout.on("data", (chunk: Buffer) => { size += chunk.length; if (size <= 131_072) chunks.push(chunk); else child.kill(); });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk.slice(0, Math.max(0, 8192 - stderr.length)); });
    const failed = (code: number | string | null | undefined, exitSignal: string | null) => {
      if (!reported) console.error(helperFailureLine({ operation, fileClass: accessFileClass(logicalPath, ownedParent), code, signal: exitSignal,
        ceilingHit: signal.aborted, elapsedMs: performance.now() - began, stderr, paths: [path, dirname(path), logicalPath], secrets: bytes ? [bytes] : [] }));
      reported = true;
      reject(new AccessFailure("ACCESS_PRIVATE_FILE"));
    };
    child.once("error", (error: NodeJS.ErrnoException) => failed(error.code, null));
    child.once("close", (code, exitSignal) => code === 0 && size <= 131_072 ? resolveResult(Buffer.concat(chunks).toString("utf8")) : failed(code, exitSignal));
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify({ path, operation, bytes, ownedParent }));
  });
}

// The operator's setup token lives in a folder the harness does not own; like the product's reader, check only the file.
export async function privateAccessFile(path: string, ownedParent = true): Promise<{ bytes: Buffer; identity: string }> {
  try {
    if (!isAbsolute(path)) fail("ACCESS_PRIVATE_FILE");
    if (process.platform === "win32") {
      const result = JSON.parse(await windowsFile(path, "read", undefined, ownedParent)) as { bytes: string; identity: string };
      if (typeof result.bytes !== "string" || typeof result.identity !== "string") fail("ACCESS_PRIVATE_FILE");
      return { bytes: Buffer.from(result.bytes, "base64"), identity: result.identity };
    }
    const parent = await lstat(dirname(path)), before = await lstat(path);
    if (await realpath(path) !== path || (ownedParent && (!parent.isDirectory() || parent.uid !== userInfo().uid || (parent.mode & 0o777) !== 0o700))
      || !before.isFile() || before.nlink !== 1 || before.uid !== userInfo().uid || (ownedParent ? (before.mode & 0o777) !== 0o600 : (before.mode & 0o077) !== 0) || before.size > 65_536) fail("ACCESS_PRIVATE_FILE");
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      const unchanged = (left: typeof opened, right: typeof opened) => ["dev", "ino", "uid", "mode", "nlink", "size", "mtimeMs", "ctimeMs"]
        .every(key => left[key as keyof typeof opened] === right[key as keyof typeof opened]);
      if (!unchanged(opened, before)) fail("ACCESS_PRIVATE_FILE");
      const bytes = Buffer.alloc(65_537);
      let length = 0, count = 0;
      do { count = (await handle.read(bytes, length, bytes.length - length, null)).bytesRead; length += count; } while (count > 0 && length < bytes.length);
      const after = await handle.stat(), current = await lstat(path);
      if (length !== before.size || !unchanged(opened, after) || !unchanged(opened, current)) fail("ACCESS_PRIVATE_FILE");
      return { bytes: bytes.subarray(0, length), identity: `${opened.dev}:${opened.ino}:${opened.uid}:${opened.mode}:${opened.size}:${opened.mtimeMs}:${opened.ctimeMs}` };
    } finally { await handle.close(); }
  } catch { return fail("ACCESS_PRIVATE_FILE"); }
}

export async function privateDirectory(path: string, logicalPath = path): Promise<void> {
  if (process.platform === "win32") { await windowsFile(path, "directory", undefined, true, logicalPath); return; }
  try { await mkdir(path, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== userInfo().uid || (info.mode & 0o777) !== 0o700 || await realpath(path) !== path) fail("ACCESS_PRIVATE_FILE");
}

export async function writeAccessFile(path: string, value: unknown, replaceExisting: boolean): Promise<void> {
  await privateDirectory(dirname(path), path);
  if (replaceExisting) await privateAccessFile(path);
  await writeConfigFileAtomically(path, JSON.stringify(value), { replaceExisting }, process.platform === "win32"
    ? { ...nodeConfigWriteOperations, writeNewFile: async (target, text) => { await windowsFile(target, "write", Buffer.from(text).toString("base64"), true, path); } }
    : nodeConfigWriteOperations);
  await privateAccessFile(path);
}

export async function writePrivateNewFile(path: string, bytes: Buffer): Promise<void> {
  if (process.platform === "win32") await windowsFile(path, "write", bytes.toString("base64"), false);
  else await writeFile(path, bytes, { flag: "wx", mode: 0o600, flush: true });
}

async function credentials(replica: Replica, file: string): Promise<{ value: Credentials; identity: string }> {
  const expectedDirectory = join(homedir(), ".config", "cairn-replica-access");
  if (dirname(file) !== expectedDirectory) fail("ACCESS_CREDENTIAL_LOCATION");
  const { bytes, identity } = await privateAccessFile(file);
  let value: Credentials;
  try { value = JSON.parse(bytes.toString("utf8")) as Credentials; } catch { return fail("ACCESS_CREDENTIAL_BINDING"); }
  const tokenId = process.env.CAIRN_REPLICA_ACCESS_TOKEN_ID;
  if (!tokenId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(tokenId) || !object(value) || value.replica !== replica || value.tokenId !== tokenId || typeof value.accountId !== "string" || !/^[a-f0-9]{32}$/u.test(value.accountId)
    || typeof value.clientId !== "string" || !value.clientId.endsWith(".access") || typeof value.clientSecret !== "string" || value.clientSecret.length === 0) fail("ACCESS_CREDENTIAL_BINDING");
  return { value, identity };
}

export class AccessApi {
  private readonly token: string;
  private readonly fetcher: typeof fetch;
  private readonly pause: (milliseconds: number) => Promise<void>;
  constructor(token: string, fetcher: typeof fetch = fetch, pause = (milliseconds: number) => new Promise<void>(resolveResult => { setTimeout(resolveResult, milliseconds); })) {
    if (!token.trim()) fail("ACCESS_CREDENTIAL_BINDING"); this.token = token; this.fetcher = fetcher; this.pause = pause;
  }
  async request(path: string, method = "GET", body?: Json): Promise<Json> {
    if (!/^\/accounts(?:\/[a-f0-9]{32}(?:\/access\/(?:apps|service_tokens)(?:\/[a-f0-9-]+(?:\/policies(?:\/[a-f0-9-]+)?)?)?)?)?(?:\?per_page=100&page=[1-9][0-9]*)?$/u.test(path)
      || !["GET", "POST", "DELETE"].includes(method)) fail("ACCESS_API_RESPONSE");
    const scope = path.includes("/policies") ? "POLICIES" : path.includes("/service_tokens") ? "TOKENS" : path.includes("/apps") ? "APPS" : "ACCOUNTS";
    const response = await this.requestResponse(path, method, body, scope);
    let result: unknown;
    try { result = await response.json(); } catch { return fail("ACCESS_API_RESPONSE"); }
    if (!object(result) || result.success !== true || !("result" in result)) fail("ACCESS_API_RESPONSE");
    return result;
  }
  private async requestResponse(path: string, method: string, body: Json | undefined, scope: string): Promise<Response> {
    let response: Response;
    for (let attempt = 1; ; attempt++) {
      try { response = await this.fetchResponse(path, method, body); }
      catch {
        if (method !== "GET" || attempt === 4) throw new AccessFailure("ACCESS_API_UNAVAILABLE", method === "GET" ? attempt : undefined);
        await this.pause(1_000 * 2 ** (attempt - 1)); continue;
      }
      if (response.ok) return response;
      if (method !== "GET" || response.status < 500 || response.status > 599) return fail(`ACCESS_SCOPE_${scope}_${method}_${response.status}`);
      await response.body?.cancel().catch(() => undefined);
      if (attempt === 4) throw new AccessFailure(`ACCESS_SCOPE_${scope}_${method}_${response.status}`, attempt);
      await this.pause(1_000 * 2 ** (attempt - 1));
    }
  }
  private fetchResponse(path: string, method: string, body?: Json): Promise<Response> {
    return this.fetcher(`${SETUP_CLOUDFLARE_API}${path}`, { method, redirect: "error", signal: AbortSignal.timeout(HANG_CEILING_MS),
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async list(path: string): Promise<Json[]> {
    const values: Json[] = [], identifiers = new Set<string>();
    let pages: number | undefined, total: number | undefined;
    for (let page = 1; ; page++) {
      const response = await this.request(`${path}?per_page=100&page=${page}`), info = response.result_info;
      if (!Array.isArray(response.result) || !object(info) || info.page !== page || !Number.isSafeInteger(info.total_pages) || Number(info.total_pages) < 0
        || !Number.isSafeInteger(info.total_count) || Number(info.total_count) < 0 || pages !== undefined && pages !== info.total_pages || total !== undefined && total !== info.total_count) fail("ACCESS_CENSUS_UNREADABLE");
      pages = Number(info.total_pages); total = Number(info.total_count);
      for (const value of response.result) {
        if (!object(value) || typeof value.id !== "string" || identifiers.has(value.id)) fail("ACCESS_CENSUS_AMBIGUOUS");
        identifiers.add(value.id); values.push(value);
      }
      if (Number(info.total_pages) > 10_000 || response.result.length === 0 && page < Number(info.total_pages)) fail("ACCESS_CENSUS_UNREADABLE");
      if (page >= pages) { if (values.length !== total) fail("ACCESS_CENSUS_UNREADABLE"); return values; }
    }
  }
}

function overlaps(domain: unknown, host: string): boolean {
  if (typeof domain !== "string" || !domain) return fail("ACCESS_CENSUS_UNREADABLE");
  let name: string;
  try { name = new URL(domain.includes("://") ? domain : `https://${domain}`).hostname.toLowerCase(); } catch { return fail("ACCESS_CENSUS_UNREADABLE"); }
  return name === host || name === "*" || name.startsWith("*.") && host.endsWith(name.slice(1));
}
type AccessTarget = Pick<AccessRecord, "accountId" | "hosts" | "replica">;

export async function accessCensus(api: AccessApi, record: AccessTarget): Promise<Json[]> {
  return (await api.list(`/accounts/${record.accountId}/access/apps`)).filter(app => {
    // An app with no public hostname (a private-network or SaaS app) cannot serve the run's hosts.
    const domains: unknown[] = app.domain === undefined ? [] : [app.domain];
    if (app.self_hosted_domains !== undefined) { if (!Array.isArray(app.self_hosted_domains)) fail("ACCESS_CENSUS_UNREADABLE"); domains.push(...app.self_hosted_domains as unknown[]); }
    if (app.destinations !== undefined) {
      if (!Array.isArray(app.destinations)) fail("ACCESS_CENSUS_UNREADABLE");
      for (const destination of app.destinations) { if (!object(destination)) fail("ACCESS_CENSUS_UNREADABLE"); if (destination.type === "public") domains.push(destination.uri); }
    }
    return domains.some(domain => record.hosts.some(host => overlaps(domain, host)));
  });
}
async function replicaApp(api: AccessApi, target: AccessTarget): Promise<Json> {
  const matches = await accessCensus(api, target);
  const appId = matches[0]?.id;
  if (matches.length !== 1 || typeof appId !== "string" || !/^[a-f0-9-]+$/u.test(appId)) fail("ACCESS_APP_OWNERSHIP");
  const app = (await api.request(`/accounts/${target.accountId}/access/apps/${appId}`)).result;
  if (!object(app) || app.id !== appId || app.name !== `Cairn (${target.hosts[0]})` || app.type !== "self_hosted" || app.domain !== target.hosts[0]
    || app.self_hosted_domains !== undefined && !isDeepStrictEqual(app.self_hosted_domains, [app.domain])
    || app.destinations !== undefined && !isDeepStrictEqual(app.destinations, [{ type: "public", uri: app.domain }])) fail("ACCESS_APP_OWNERSHIP");
  return app;
}

export async function removeStaleAccessPolicies(api: AccessApi, target: AccessTarget): Promise<void> {
  const app = await replicaApp(api, target);
  const path = `/accounts/${target.accountId}/access/apps/${String(app.id)}/policies`;
  const stale = (await api.list(path)).filter(policy => {
    if (typeof policy.name !== "string" || typeof policy.decision !== "string") fail("ACCESS_POLICY_UNREADABLE");
    return policy.decision === "non_identity" && policy.name.startsWith(`cairn-nightly-${target.replica}-`);
  });
  for (const policy of stale) {
    if (typeof policy.id !== "string" || !/^[a-f0-9-]+$/u.test(policy.id)) fail("ACCESS_POLICY_UNREADABLE");
    const resource = `${path}/${policy.id}`;
    const current = (await api.request(resource)).result;
    if (!object(current) || current.id !== policy.id || current.name !== policy.name || current.decision !== "non_identity") fail("ACCESS_POLICY_OWNERSHIP");
    await api.request(resource, "DELETE");
    if ((await api.list(path)).some(row => row.id === policy.id)) fail("ACCESS_POLICY_REMAINS");
    console.log(`Removed Access policy ${JSON.stringify(policy.name)}`);
  }
}

function appIdentity(app: Json): Json {
  return Object.fromEntries(["id", "name", "type", "domain", "aud", "created_at", "allowed_idps", "self_hosted_domains", "destinations"].map(key => [key, app[key] === undefined ? null : app[key]]));
}
function policyIdentity(policy: Json): Json {
  if (typeof policy.id !== "string" || typeof policy.decision !== "string" || !Array.isArray(policy.include) || !Array.isArray(policy.exclude)
    || !Array.isArray(policy.require) || !Number.isSafeInteger(policy.precedence)) fail("ACCESS_POLICY_UNREADABLE");
  return { id: policy.id, decision: policy.decision, include: policy.include, exclude: policy.exclude, require: policy.require, precedence: policy.precedence };
}

export class AccessRun {
  readonly record: AccessRecord;
  readonly api: AccessApi;
  private readonly save: (record: AccessRecord) => Promise<void>;
  private readonly stage: AccessStageReport;
  constructor(record: AccessRecord, api: AccessApi, save: (record: AccessRecord) => Promise<void>, stage: AccessStageReport = () => undefined) { this.record = record; this.api = api; this.save = save; this.stage = stage; }
  private get apps(): string { return `/accounts/${this.record.accountId}/access/apps`; }
  private get policies(): string { if (!this.record.app) fail("ACCESS_APP_UNBOUND"); return `${this.apps}/${String(this.record.app.id)}/policies`; }
  async bind(config: { sidecar?: { allowedOrigins?: string[]; access?: { audienceTag?: string; teamDomain?: string } }; tunnel?: { browserHostname?: string } }): Promise<void> {
    const allowed = config.sidecar?.allowedOrigins;
    if (!Array.isArray(allowed) || !allowed.every(origin => typeof origin === "string")) fail("ACCESS_RECORD");
    exactAccessOrigin(this.record.origin, allowed, this.record.hosts[0]!);
    const app = await replicaApp(this.api, this.record);
    if (app.aud !== config.sidecar?.access?.audienceTag || config.tunnel?.browserHostname !== app.domain
      || typeof config.sidecar?.access?.teamDomain !== "string" || !/^[a-z0-9-]+\.cloudflareaccess\.com$/u.test(config.sidecar.access.teamDomain)
      || !Array.isArray(app.allowed_idps) || app.allowed_idps.length !== 1 || typeof app.allowed_idps[0] !== "string") fail("ACCESS_APP_OWNERSHIP");
    if (this.record.app && !isDeepStrictEqual(this.record.app, appIdentity(app))) fail("ACCESS_APP_OWNERSHIP");
    if (this.record.teamDomain !== undefined && this.record.teamDomain !== config.sidecar.access.teamDomain) fail("ACCESS_APP_OWNERSHIP");
    this.record.teamDomain = config.sidecar.access.teamDomain;
    this.record.app = appIdentity(app);
    const policies = await this.api.list(this.policies);
    if (!this.record.otp) {
      if (policies.length !== 1 || policies[0]!.decision !== "allow" || !Array.isArray(policies[0]!.include) || policies[0]!.include.length === 0
        || !policies[0]!.include.every(rule => object(rule) && Object.keys(rule).length === 1 && object(rule.email) && typeof rule.email.email === "string")
        || !isDeepStrictEqual(policies[0]!.exclude, []) || !isDeepStrictEqual(policies[0]!.require, [])) fail("ACCESS_OTP_CHANGED");
      this.record.otp = policyIdentity(policies[0]!);
    }
    await this.save(this.record);
    await this.verify();
  }
  private async verify(): Promise<Json[]> {
    const token = (await this.api.request(`/accounts/${this.record.accountId}/access/service_tokens/${this.record.tokenId}`)).result;
    if (!object(token) || token.id !== this.record.tokenId || token.client_id !== this.record.clientId) fail("ACCESS_CREDENTIAL_BINDING");
    const matches = await accessCensus(this.api, this.record);
    const app = (await this.api.request(`${this.apps}/${String(this.record.app?.id)}`)).result;
    if (matches.length !== 1 || matches[0]!.id !== this.record.app?.id || !object(app) || !isDeepStrictEqual(appIdentity(app), this.record.app)) fail("ACCESS_APP_OWNERSHIP");
    const otp = (await this.api.request(`${this.policies}/${String(this.record.otp?.id)}`)).result;
    if (!object(otp) || !isDeepStrictEqual(policyIdentity(otp), this.record.otp)) fail("ACCESS_OTP_CHANGED");
    const policies = await this.api.list(this.policies);
    if (!policies.some(policy => isDeepStrictEqual(policyIdentity(policy), this.record.otp))) fail("ACCESS_OTP_CHANGED");
    return policies;
  }
  private intent(): Json { return { name: this.record.policyName, decision: "non_identity", include: [{ service_token: { token_id: this.record.tokenId } }],
    exclude: [], require: [], precedence: Number(this.record.otp?.precedence) + 1 }; }
  private owned(policies: Json[]): Json | undefined {
    const intended = this.intent(), owned = policies.filter(policy => policy.name === this.record.policyName);
    if (owned.length > 1 || policies.length !== 1 + owned.length) fail("ACCESS_POLICY_OWNERSHIP");
    const policy = owned[0];
    if (policy && (Object.entries(intended).some(([key, value]) => !isDeepStrictEqual(policy[key], value))
      || this.record.policyId !== undefined && this.record.policyId !== policy.id)) fail("ACCESS_POLICY_OWNERSHIP");
    return policy;
  }
  async attach(): Promise<void> {
    if (this.record.policyId !== undefined) fail("ACCESS_POLICY_PREEXISTS");
    if (this.owned(await this.verify())) fail("ACCESS_POLICY_PREEXISTS");
    await this.save(this.record);
    await this.api.request(this.policies, "POST", this.intent());
    const policy = this.owned(await this.verify());
    if (!policy) fail("ACCESS_POLICY_MISSING");
    this.record.policyId = String(policy.id); await this.save(this.record);
  }
  async recover(): Promise<void> {
    this.stage("recover started");
    const policy = this.owned(await this.verify());
    if (policy) {
      this.record.policyId = String(policy.id); await this.save(this.record);
      const current = (await this.api.request(`${this.policies}/${String(policy.id)}`)).result;
      if (!object(current) || current.name !== policy.name || !isDeepStrictEqual(policyIdentity(current), policyIdentity(policy))) fail("ACCESS_POLICY_OWNERSHIP");
      await this.verify();
      await this.api.request(`${this.policies}/${String(policy.id)}`, "DELETE");
      this.stage("policy deleted");
    }
    if (this.owned(await this.verify())) fail("ACCESS_POLICY_REMAINS");
    delete this.record.policyId; await this.save(this.record);
  }
}

const accessDirectory = (directory: string) => join(directory, "access");
const accessRecordPath = (directory: string) => join(accessDirectory(directory), "intent.json");
export function hasInstalledAccess(directory: string): boolean { return existsSync(accessRecordPath(directory)); }
export async function installedOutputDirectory(directory: string, name: "cli-output" | "browser-output"): Promise<string> {
  // Playwright recreates output folders with its own permissions, so each invocation needs a fresh private folder.
  const path = join(accessDirectory(directory), `${name}-${randomUUID()}`); await privateDirectory(path); return path;
}
function credentialPath(): string {
  const path = process.env.CAIRN_REPLICA_ACCESS_FILE;
  return path && isAbsolute(path) ? path : fail("ACCESS_CREDENTIAL_LOCATION");
}
// The answers input and the product config are not the harness's files to guard; Windows leaves both with inherited ACLs.
async function inputJson(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return fail("ACCESS_RECORD"); }
}
async function privateJson(path: string): Promise<unknown> {
  try { return JSON.parse((await privateAccessFile(path)).bytes.toString("utf8")); } catch (error) { return fail(error instanceof AccessFailure ? safeAccessError(error) : "ACCESS_RECORD"); }
}
function checkedRecord(value: unknown, replica: Replica, run: string, secret: Credentials, identity: string): AccessRecord {
  if (!object(value) || value.run !== run || value.replica !== replica || value.accountId !== secret.accountId || value.tokenId !== secret.tokenId
    || value.clientId !== secret.clientId || value.credentialIdentity !== identity || !Array.isArray(value.hosts) || value.hosts.length < 2
    || !value.hosts.every(host => typeof host === "string" && /^[a-z0-9.-]+$/u.test(host)) || typeof value.origin !== "string"
    || value.origin !== `https://${String(value.hosts[0])}`
    || value.policyName !== `cairn-nightly-${replica}-${run}`) fail("ACCESS_RECORD");
  return value as AccessRecord;
}

export async function checkInstalledAccessCredentials(replica: Replica, apiFile: string) {
  const { value: secret } = await credentials(replica, credentialPath());
  const api = new AccessApi((await privateAccessFile(apiFile, false)).bytes.toString("utf8").trim());
  if (!(await api.list("/accounts")).some(account => account.id === secret.accountId)) fail("ACCESS_CREDENTIAL_BINDING");
  const token = (await api.request(`/accounts/${secret.accountId}/access/service_tokens/${secret.tokenId}`)).result;
  if (!object(token) || token.id !== secret.tokenId || token.client_id !== secret.clientId) fail("ACCESS_CREDENTIAL_BINDING");
  return { api, accountId: secret.accountId };
}

export const MAC_CAPTURE_DNS_PREFIX = "nightly-macos-capture";

export async function readInstalledAccessAnswers(answersFile: string, replica: Replica, capture = false) {
  const document = await inputJson(answersFile);
  if (!object(document) || !object(document.answers) || document.answers.role !== "host" || !object(document.answers.cloudflare)
    || !object(document.answers.destination) || typeof document.answers.cloudflare.domain !== "string") fail("ACCESS_RECORD");
  const cloud = document.answers.cloudflare, zone = cloud.domain;
  if (typeof zone !== "string" || !/^[a-z0-9.-]+$/u.test(zone)) fail("ACCESS_RECORD");
  // Normal Install can leave DNS pointing to an idle tunnel, so capture uses its own hostnames.
  const prefix = capture ? MAC_CAPTURE_DNS_PREFIX : `nightly-${replica}`;
  const hosts = [`b-${prefix}.${zone}`, `u-${prefix}.${zone}`, ...(cloud.relayHostname === undefined ? [] : [`r-${prefix}.${zone}`])];
  if (hosts.some(host => host.length > 253 || host.split(".").some(label => label.length === 0 || label.length > 63))) fail("ACCESS_RECORD");
  return { document, cloud, zone, hosts, destination: document.answers.destination };
}

export async function clearReplicaAccessPolicies(replica: Replica, answersFile: string, apiFile: string): Promise<void> {
  const { hosts } = await readInstalledAccessAnswers(answersFile, replica);
  const { api, accountId } = await checkInstalledAccessCredentials(replica, apiFile);
  await removeStaleAccessPolicies(api, { accountId, hosts, replica });
}

export async function prepareInstalledAccess(directory: string, replica: Replica, run: string, answersFile: string, apiFile: string,
  recoverCapture?: (zone: string, hosts: readonly string[], account: string, tokenFile: string) => Promise<void>,
): Promise<string> {
  if (!/^[1-9][0-9]*-[1-9][0-9]*$/u.test(run) || existsSync(accessRecordPath(directory))) fail("ACCESS_RECORD");
  await privateDirectory(accessDirectory(directory));
  const { value: secret, identity } = await credentials(replica, credentialPath());
  const { document, cloud, zone, hosts, destination } = await readInstalledAccessAnswers(answersFile, replica, recoverCapture !== undefined);
  const record: AccessRecord = { run, replica, accountId: secret.accountId, tokenId: secret.tokenId, clientId: secret.clientId,
    origin: `https://${hosts[0]}`, hosts, credentialIdentity: identity, policyName: `cairn-nightly-${replica}-${run}` };
  await writeAccessFile(accessRecordPath(directory), record, false);
  await checkInstalledAccessCredentials(replica, apiFile);
  await recoverCapture?.(zone, hosts.slice(0, 2), secret.accountId, apiFile);
  cloud.browserHostname = hosts[0]; cloud.uplinkHostname = hosts[1];
  if (hosts[2]) cloud.relayHostname = hosts[2];
  destination.browserOrigin = record.origin;
  destination.uplinkUrl = `wss://${hosts[1]}/connector`;
  const target = join(accessDirectory(directory), "answers.json");
  await writeAccessFile(target, document, false);
  return target;
}

async function openInstalledAccess(directory: string, replica: Replica, run: string, apiFile: string, stage: AccessStageReport) {
  const { value: secret, identity } = await credentials(replica, credentialPath());
  const record = checkedRecord(await privateJson(accessRecordPath(directory)), replica, run, secret, identity);
  stage("record opened");
  const access = new AccessRun(record, new AccessApi((await privateAccessFile(apiFile, false)).bytes.toString("utf8").trim()), async value => {
    await writeAccessFile(accessRecordPath(directory), value, true);
    stage("record saved");
  }, stage);
  return { access, secret };
}

type AccessStage = "lock taken" | "record opened" | "bound" | "recovered" | "attached" | "browser launched" | "page loaded" | "passphrase submitted"
  | "hello.ack received" | "recover started" | "record saved" | "policy deleted";
type AccessStageReport = (stage: AccessStage) => void;

// The line holds a timestamp, a fixed stage name and an elapsed count, so it cannot reach a secret.
function accessStages(): AccessStageReport {
  const began = performance.now();
  return stage => {
    process.stdout.write(`${new Date().toISOString()} ACCESS stage=${stage} elapsedMs=${Math.round(performance.now() - began)}\n`);
  };
}

async function accessLock<Value>(directory: string, stage: AccessStageReport, work: () => Promise<Value>): Promise<Value> {
  const path = join(accessDirectory(directory), "operation.lock");
  if (existsSync(path)) {
    const owner = await privateJson(path);
    if (!object(owner) || !Number.isSafeInteger(owner.pid) || Number(owner.pid) <= 0) fail("ACCESS_BUSY");
    try { process.kill(Number(owner.pid), 0); fail("ACCESS_BUSY"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    await rm(path);
  }
  await writeAccessFile(path, { pid: process.pid }, false);
  try { stage("lock taken"); return await work(); } finally { await rm(path); }
}

async function withInstalledAccess(directory: string, replica: Replica, run: string, apiFile: string, configFile: string, work: (record: AccessRecord, secret: Credentials, passphrase: string, stage: AccessStageReport) => Promise<void>): Promise<void> {
  const stage = accessStages();
  await accessLock(directory, stage, async () => {
    const { access, secret } = await openInstalledAccess(directory, replica, run, apiFile, stage), config = await inputJson(configFile);
    if (!object(config) || !object(config.sidecar) || typeof config.sidecar.authToken !== "string") fail("ACCESS_RECORD");
    await access.bind(config); stage("bound");
    await access.recover(); stage("recovered");
    try {
      await access.attach(); stage("attached");
      await work(access.record, secret, config.sidecar.authToken, stage);
    } finally { await access.recover(); }
  });
}

export async function recoverInstalledAccess(directory: string, replica: Replica, run: string, apiFile: string): Promise<void> {
  const stage = accessStages();
  await accessLock(directory, stage, async () => {
    const { access } = await openInstalledAccess(directory, replica, run, apiFile, stage);
    if (!access.record.app) return;
    await access.recover();
  });
}

export async function probeInstalledAccess(directory: string, replica: Replica, run: string, apiFile: string, configFile: string, workspace: string, summary: string,
  captureDirectory = process.env.CAIRN_FAILURE_CAPTURE_DIRECTORY): Promise<void> {
  const publish = async (bytes: string) => { process.stdout.write(bytes); await appendFile(summary, bytes); };
  let browserCode: string | undefined;
  try {
    await withInstalledAccess(directory, replica, run, apiFile, configFile, async (record, secret, passphrase, stage) => {
      let browser: Browser | undefined, page: Page | undefined;
      try {
        // Playwright reads debug settings in the driver process and can log request headers.
        if (process.env.DEBUG || process.env.PWDEBUG || process.env.PWDEBUGIMPL || process.env.NODE_DEBUG) fail("ACCESS_OUTPUT_REFUSED");
        const { chromium } = createRequire(join(workspace, "packages", "journeys", "package.json"))("playwright") as typeof import("playwright");
        browser = await chromium.launch(); stage("browser launched");
        const context = await browser.newContext();
        page = await context.newPage();
        await bootstrapInstalledAccess(context, page, record, secret, passphrase, retryPause, stage);
      } catch (error) {
        browserCode = error instanceof AccessFailure ? safeAccessError(error) : "ACCESS_BROWSER_FAILED";
        // Printed before cleanup runs, so a cleanup that also fails or hangs cannot hide it.
        try {
          const line = inspectInstalledOutput([Buffer.from(`${accessBrowserFailureLine(error)}\n`)], [secret.clientId, secret.clientSecret, passphrase]);
          console.error(line.trimEnd());
          await appendFile(summary, line);
        } catch { console.error("Access browser failure line withheld"); }
        const failedPage = page;
        if (failedPage && captureDirectory) await saveCapture(captureDirectory, "access-browser", { "page.png": async file => { await failedPage.screenshot({ path: file }); } });
        throw new AccessFailure(browserCode);
      } finally { await browser?.close(); }
    });
    await publishAccessResult({ stage: "browser", status: "success" }, [], publish);
  } catch (error) {
    if (!browserCode) console.error(`Access failed before the browser started: ${safeAccessError(error)}`);
    else if (browserCode !== safeAccessError(error)) console.error(`Access cleanup failed: ${safeAccessError(error)}`);
    await publishAccessResult({ stage: "browser", status: "failure" }, [], publish);
    throw new AccessFailure(browserCode ?? safeAccessError(error));
  }
}

export function exactAccessOrigin(origin: string, allowed: string[], host: string): string {
  let parsed: URL;
  try { parsed = new URL(origin); } catch { return fail("ACCESS_ORIGIN"); }
  if (parsed.protocol !== "https:" || parsed.origin !== origin || parsed.username || parsed.password || parsed.port
    || parsed.hostname !== host || !allowed.includes(origin)) fail("ACCESS_ORIGIN");
  return origin;
}

// A just-created service-auth policy reaches the edge after a delay; until then Access answers the service headers with its login redirect.
type ServiceCredentials = Pick<Credentials, "clientId" | "clientSecret">;
const serviceHeaders = (secret: ServiceCredentials) => ({ "CF-Access-Client-Id": secret.clientId, "CF-Access-Client-Secret": secret.clientSecret });
const retryPause = () => new Promise<void>(resolveResult => { setTimeout(resolveResult, 1_000); });

async function serviceAccessResponse<Result>(request: (timeout: number) => Promise<Result>, status: (response: Result) => number, deadline: number, pause: () => Promise<void>, now = Date.now) {
  for (;;) {
    const response = await request(Math.max(1, deadline - now()));
    if (![302, 303, 401, 403, 503].includes(status(response)) || now() >= deadline) return response;
    await pause();
  }
}

export async function requireAuthenticatedHealth(origin: string, secret: ServiceCredentials, request = fetch, now = Date.now): Promise<void> {
  const response = await serviceAccessResponse(async timeout => {
    const reply = await request(new URL("/healthz", origin), { redirect: "manual", headers: serviceHeaders(secret), signal: AbortSignal.timeout(timeout) })
      .catch(() => fail("ACCESS_HEALTH_UNAVAILABLE"));
    if (reply.status !== 200) await reply.body?.cancel();
    return reply;
  }, reply => reply.status, now() + HANG_CEILING_MS, retryPause, now);
  if (response.status !== 200) fail(`ACCESS_HEALTH_STATUS_${response.status}`);
  const health: unknown = await response.json().catch(() => undefined);
  if (!object(health) || health.status !== "ok" || health.accessVerification !== "on") fail("ACCESS_HEALTH_RESPONSE");

  const app = await request(new URL("/", origin), {
    redirect: "manual", headers: serviceHeaders(secret), signal: AbortSignal.timeout(HANG_CEILING_MS),
  }).catch(() => fail("ACCESS_APP_UNAVAILABLE"));
  if (app.status !== 200) {
    await app.body?.cancel();
    fail(`ACCESS_APP_STATUS_${app.status}`);
  }
  const contentType = app.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "text/html") {
    await app.body?.cancel();
    fail("ACCESS_APP_RESPONSE");
  }
  const html = await app.text().catch(() => fail("ACCESS_APP_RESPONSE"));
  // A run can test a build from before the rename, so the old title is accepted too.
  if (!PRODUCT_NAMES.some((name) => html.includes(`<title>${name}</title>`)) || !html.includes('<div id="root">')) fail("ACCESS_APP_RESPONSE");
}

export async function probeInstalledAccessHealth(directory: string, replica: Replica, run: string, apiFile: string, configFile: string, confirmed: () => Promise<void>): Promise<void> {
  let failure: { cause: unknown } | undefined;
  await withInstalledAccess(directory, replica, run, apiFile, configFile, async (record, secret) => {
    try {
      await requireAuthenticatedHealth(exactAccessOrigin(record.origin, [record.origin], record.hosts[0]!), secret);
      await confirmed();
    } catch (cause) { failure = { cause }; throw cause; }
  }).catch((error: unknown) => {
    if (failure) throw failure.cause;
    throw error;
  });
}

export async function bootstrapInstalledAccess(context: BrowserContext, page: Page, record: AccessRecord, secret: Credentials, passphrase: string, pause = retryPause, stage: AccessStageReport = () => undefined): Promise<void> {
  try {
    const origin = exactAccessOrigin(record.origin, [record.origin], record.hosts[0]!);
    if ((await context.cookies(origin)).some(cookie => cookie.name === "CF_Authorization")) fail("ACCESS_CONTEXT_NOT_FRESH");
    const denial = await context.request.get(origin, { maxRedirects: 0 });
    if (![302, 303, 401, 403].includes(denial.status()) || (await context.cookies(origin)).some(cookie => cookie.name === "CF_Authorization")) fail("ACCESS_DENIAL_UNPROVEN");
    if ([302, 303].includes(denial.status())) {
      const location = denial.headers().location;
      if (!location || new URL(location, origin).hostname !== record.teamDomain) fail("ACCESS_DENIAL_UNPROVEN");
    }
    const deadline = Date.now() + HANG_CEILING_MS;
    const response = await serviceAccessResponse(timeout =>
      context.request.get(origin, { maxRedirects: 0, timeout, headers: serviceHeaders(secret) }),
    reply => reply.status(), deadline, pause);
    if (response.status() !== 200) fail(`ACCESS_COOKIE_STATUS_${response.status()}`);
    if (response.url() !== origin && response.url() !== `${origin}/`) fail("ACCESS_COOKIE_UNSUPPORTED");
    if (!response.headersArray().some(header => header.name.toLowerCase() === "set-cookie" && header.value.startsWith("CF_Authorization="))) fail("ACCESS_COOKIE_UNSUPPORTED");
    const cookies = (await context.cookies(origin)).filter(cookie => cookie.name === "CF_Authorization");
    if (cookies.length !== 1 || !cookies[0]!.value || !cookies[0]!.secure || !cookies[0]!.httpOnly || cookies[0]!.domain.replace(/^\./u, "") !== record.hosts[0] || cookies[0]!.path !== "/") fail("ACCESS_COOKIE_SCOPE");
    const remaining = () => Math.max(1, deadline - Date.now());
    // Header-free navigation must carry the issued cookie to the run's origin, not back to the Access login.
    const navigation = await page.goto(origin, { timeout: remaining() })
      .then(response => response ? undefined : `no response host=${record.hosts[0]}`, (error: unknown) => navigationFailureDetail(error, record.hosts[0]!, [secret.clientId, secret.clientSecret, passphrase]));
    if (navigation === undefined && new URL(page.url()).origin !== origin) throw new AccessFailure("ACCESS_NAVIGATION_FAILED", undefined, `landed host=${new URL(page.url()).host}`);
    if (navigation !== undefined) throw new AccessFailure("ACCESS_NAVIGATION_FAILED", undefined, navigation);
    stage("page loaded");
    const disclosure = page.locator('[data-walk="login-passphrase-disclosure"]');
    const field = page.locator('[data-walk="login-passphrase"]');
    // A service assertion is anonymous to Cairn: the app's own hello is refused and it offers the existing sign-in-again route to the passphrase form.
    const signInAgain = page.getByRole("button", { name: "Sign in again" });
    await signInAgain.or(disclosure).or(field).first().waitFor({ state: "visible", timeout: remaining() });
    if (await signInAgain.isVisible()) await signInAgain.click({ timeout: remaining() });
    await disclosure.or(field).first().waitFor({ state: "visible", timeout: remaining() });
    if (await disclosure.isVisible()) await disclosure.click({ timeout: remaining() });
    await field.waitFor({ state: "visible", timeout: remaining() });
    await field.fill(passphrase, { timeout: remaining() });
    const hello = page.waitForEvent("websocket", { timeout: remaining(), predicate: socket => new URL(socket.url()).origin === origin.replace("https:", "wss:") }).then(socket => new Promise<void>((resolveResult, reject) => {
      let requestId: string | undefined;
      socket.on("framesent", frame => {
        try { const message: unknown = JSON.parse(String(frame.payload)); if (object(message) && message.type === "hello" && typeof message.requestId === "string") requestId = message.requestId; }
        catch { reject(new AccessFailure("ACCESS_HELLO_REJECTED")); }
      });
      void socket.waitForEvent("framereceived", { timeout: remaining(), predicate: frame => {
        const message: unknown = JSON.parse(String(frame.payload));
        return object(message) && message.type === "hello.ack" && requestId !== undefined
          && message.requestId === requestId && typeof message.ownerId === "string" && message.ownerId.length > 0;
      } }).then(() => resolveResult(), reject);
    })).then(() => true, () => false);
    await page.locator('[data-walk="login-submit"]').click({ timeout: remaining() });
    stage("passphrase submitted");
    if (!await hello) fail("ACCESS_HELLO_REJECTED");
    stage("hello.ack received");
  } catch (error) { throw error instanceof AccessFailure ? new AccessFailure(safeAccessError(error), undefined, error.detail) : new AccessFailure("ACCESS_PUBLIC_FORM_UNSUPPORTED"); }
}

export function inspectInstalledOutput(chunks: readonly Uint8Array[], secrets: readonly string[]): string {
  try { return inspectJourneyOutput(chunks, secrets); } catch { return fail("ACCESS_OUTPUT_REFUSED"); }
}

// The browser test prints only codes from the closed safe set, so the first one it printed names the check that failed.
export function browserFailure(output: string): string {
  return (output.match(/\bACCESS_[A-Z0-9_]+\b/gu) ?? []).find(code => safeAccessError(new AccessFailure(code)) === code) ?? "ACCESS_BROWSER_FAILED";
}



const BROWSER_PANE_READ_FAILED = "BROWSER_PANE_READ_FAILED";
export const browserPaneReadFailure = (kind: BrowserAgent): string => `${BROWSER_PANE_READ_FAILED} ${paneName(kind)}`;

export function installedAgentStartArgs(name: string, nodeId: string, kind: BrowserAgent, directory: string, brief: string): string[] {
  const { model, effort } = CHECK_AGENT_MODELS[kind];
  return ["lane", "start", name, "--machine", nodeId, "--kind", kind, "--cwd", directory, "--model", model, "--effort", effort, "--brief", brief];
}

export function installedReadinessEvidence(directory: string, kind: BrowserAgent, browser: boolean) {
  const evidence = process.env.CAIRN_FAILURE_CAPTURE_DIRECTORY;
  const captures = captureTargets([directory], process.env.CAIRN_INSTALLED_HERDR_CONFIG_HOME ?? process.env.XDG_CONFIG_HOME,
    process.env.CAIRN_INSTALLED_HERDR_TOOLS ?? join(homedir(), ".local/share/cairn/tools"));
  let stopReadiness: (() => Promise<void>) | undefined;
  return {
    start() {
      if (evidence && !stopReadiness) stopReadiness = startReadinessCapture(evidence, captures.readiness);
    },
    stop: () => stopReadiness?.() ?? Promise.resolve(),
    async finish(failed: boolean, browserPaneExpected: boolean) {
      await stopReadiness?.();
      if (!evidence) return;
      const label = browser ? `browser-${kind}-spawn` : "cli-spawn";
      if (failed) await saveCapture(evidence, label, captures.failure);
      else if (process.platform === "win32" && browserPaneExpected) {
        await saveCapture(evidence, label, { "desktop.png": captures.readiness["desktop.png"]! });
      }
    },
  };
}

export async function captureBrowserPane(environment: NodeJS.ProcessEnv, agent: { name: string; kind: BrowserAgent; paneId?: string | undefined }, run = captureHerdrCommand, secrets: readonly string[] = []): Promise<void> {
  try {
    const { CAIRN_INSTALLED_HERDR_TOOLS: tools, CAIRN_INSTALLED_HERDR_CONFIG_HOME: configHome, CAIRN_INSTALLED_PANES_LOG: base } = environment;
    if (!tools || !configHome || !base?.endsWith(".log")) throw new Error("Capture paths missing");
    const env: NodeJS.ProcessEnv = { ...environment, XDG_CONFIG_HOME: configHome };
    for (const key of ["HERDR_SESSION", "HERDR_SOCKET_PATH", "HERDR_CLIENT_SOCKET_PATH", "HERDR_PANE_ID"]) delete env[key];
    const herdr = await installedHerdr(tools);
    const read = async (args: string[]) => {
      const signal = AbortSignal.timeout(HERDR_CAPTURE_CEILING_MS);
      const result = await run(herdr, args, env, signal, false);
      if (signal.aborted || result?.code !== 0) throw new Error("Herdr command failed");
      return result.output;
    };
    let paneId = agent.paneId;
    if (!paneId) {
      const list = JSON.parse(await read(["agent", "list"])) as { result?: { agents?: { name?: string; pane_id?: string }[] } };
      const matches = list.result?.agents?.filter(row => row.name === agent.name);
      if (matches?.length === 1) paneId = matches[0]?.pane_id;
    }
    if (typeof paneId !== "string" || !/^w[\dA-Za-z]+:p[\dA-Za-z]+$/u.test(paneId)) throw new Error("Agent pane missing");
    const [screen, processInfo] = await Promise.all([
      read(["pane", "read", paneId, "--source", "visible", "--format", "ansi", "--raw"]),
      read(["pane", "process-info", "--pane", paneId]).catch(() => "Herdr process-info unavailable"),
    ]);
    if (!stripVTControlCharacters(screen).trim()) throw new Error("Agent pane empty");
    let output = `${secrets.length > 0 ? stripVTControlCharacters(screen) : screen}\n\nHerdr process-info:\n${processInfo.trimEnd()}\n`;
    for (const secret of secrets.filter(Boolean)) {
      for (const value of [secret, Buffer.from(secret).toString("base64url")]) {
        const pattern = Array.from(value, character => character.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("(?:\\r?\\n[ \\t]*)?");
        output = output.replace(new RegExp(pattern, "gu"), "[REDACTED]");
      }
      output = redactCredentials(output, secret);
    }
    await writeConfigFileAtomically(panePath(base, agent.kind), output, { replaceExisting: false });
  } catch {
    throw new Error(BROWSER_PANE_READ_FAILED);
  }
}

const BROWSER_FAILURE = "INSTALLED_BROWSER_FAILURE ";
const forcedBrowserFailure = "forced browser control";
const unavailable = "Installed browser: error cannot be reported safely";

function browserFailureValue(record: string): { kind: string; stage: string; error: string } | undefined {
  try {
    const value: unknown = JSON.parse(record.slice(record.indexOf(BROWSER_FAILURE) + BROWSER_FAILURE.length));
    if (!object(value) || !["claude", "codex"].includes(String(value.kind)) || !["spawn form", "lane running", "reply streamed", "test"].includes(String(value.stage)) || typeof value.error !== "string") return undefined;
    return { kind: String(value.kind), stage: String(value.stage), error: value.error };
  } catch { return undefined; }
}

/** The case's own title names its agent, so a failure before the case body is never charged to the case before it. */
export function browserFailureLine(title: string, stage: string, error: unknown, snapshot?: string): string {
  const kind = /\b(claude|codex)\b/u.exec(title)?.[1] ?? "";
  const line = error instanceof Error ? error.message.split(/\r?\n/u).find(row => row.trim()) ?? "" : "Error cannot be reported safely";
  return `${BROWSER_FAILURE}${JSON.stringify({ kind, stage, error: snapshot === undefined ? line : `${line}; ${snapshot}` })}`;
}

export function forcedBrowserFailureLine(title: string): string {
  return browserFailureLine(title, "lane running", new Error(forcedBrowserFailure));
}

/** Each agent's browser case result: its own pass line, its own failure record, or no result when it printed neither. */
export function browserCaseResults(output: string, kinds: readonly string[]): Map<string, string> {
  const lines = stripVTControlCharacters(output).split(/\r?\n/u);
  const failures = lines.filter(line => line.includes(BROWSER_FAILURE)).map(browserFailureValue);
  return new Map(kinds.map(kind => {
    const failure = failures.find(value => value?.kind === kind);
    if (failure !== undefined) {
      const forced = kind === "claude" && failure.stage === "lane running" && failure.error === forcedBrowserFailure;
      return [kind, `failed at ${failure.stage}${forced ? " (forced)" : ""}`];
    }
    return [kind, lines.includes(`INSTALLED browser=${kind} running=observed reply=observed stopped=confirmed`) ? "passed" : "no result"];
  }));
}

function installedBrowserDiagnostic(output: string, secrets: readonly string[]): string {
  const records = stripVTControlCharacters(output).split(/\r?\n/u).filter(line => line.includes(BROWSER_FAILURE));
  return records.map(record => {
    const value = browserFailureValue(record);
    if (value === undefined) return unavailable;
    const line = safeDiagnosticLine(value.error.split(/\r?\n/u)[0] ?? "", secrets);
    return line === undefined ? `${unavailable} (${value.kind}, stage: ${value.stage})` : `Installed browser ${value.kind} failed at ${value.stage}: ${line.slice(0, 500)}`;
  }).join("\n") || unavailable;
}

/** The browser lane's feed rows the journey printed, each through the same safety checks as the failure line. */
export function laneRowLines(output: string, secrets: readonly string[]): string[] {
  return stripVTControlCharacters(output).split(/\r?\n/u).filter(line => line.startsWith("INSTALLED_LANE_ROWS "))
    .map(line => safeDiagnosticLine(line, secrets)?.slice(0, 8000) ?? "INSTALLED_LANE_ROWS [withheld]");
}

const JOURNEY_WORDS_LIMIT = 1_500;
/**
 * What a failed command-line journey said, safe for the run's evidence: its last step, then each error's own lines, or the
 * last lines when it printed no error. safeDiagnosticLine would cut "unauthorized", so a line with a credential word is blanked instead.
 */
export function journeyWords(output: string, secrets: readonly string[]): string {
  const lines = stripVTControlCharacters(output).split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const errors: string[] = [];
  let open = false;
  for (const line of lines) {
    if (/^(?:\w*Error: |Test timeout of )/u.test(line)) open = true;
    else if (/^(?:at |>? ?\d+ \||\d+\) )/u.test(line)) open = false;
    if (open) errors.push(line);
  }
  const step = lines.findLast(line => line.startsWith("INSTALLED step="));
  const chosen = errors.length > 0 ? [...(step === undefined ? [] : [step]), ...errors] : lines.slice(-10);
  return [...new Set(chosen)].map(line => {
    const known = redactKnownText(line, secrets);
    return tokenShapedText.test(known) ? "[line withheld]" : secrets.reduce(redactCredentials, known);
  }).join("\n").slice(0, JOURNEY_WORDS_LIMIT);
}

export function browserEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => !/DEBUG|TRACE|RECORD|GITHUB_STEP_SUMMARY|GITHUB_OUTPUT|NODE_OPTIONS/u.test(key)));
}

export async function waitForInstalledModelRequest(lane: string, endpoint: string, baseline: number,
  read: () => Promise<Readonly<Record<string, number>> | undefined>): Promise<void> {
  const { expect } = await import("@playwright/test");
  await expect.poll(async () => {
    const counts = await read().catch(() => undefined);
    return (counts?.[endpoint] ?? 0) > baseline;
  }, { message: `Lane ${lane} made no new stand-in request on ${endpoint}`, timeout: HANG_CEILING_MS }).toBe(true);
}

export async function installedBrowserCommand(program: string, args: string[], cwd: string, secrets: string[], environment: NodeJS.ProcessEnv = process.env, onBrowserRoot?: (pid: number) => void, timeoutMs = 3_600_000): Promise<string> {
  const env = browserEnvironment(environment);
  const browserJourney = environment.CAIRN_INSTALLED_BROWSER === "1";
  const signal = AbortSignal.timeout(timeoutMs);
  return new Promise((resolveResult, reject) => {
    // Playwright handles SIGINT by stopping its workers and browsers before it exits.
    const child = spawn(program, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], signal,
      killSignal: browserJourney && process.platform !== "win32" ? "SIGINT" : "SIGTERM", windowsHide: true });
    let browserRoots = 0;
    if (onBrowserRoot) createInterface({ input: child.stdout }).on("line", line => {
      const match = /^CAIRN_WINDOW_BROWSER_ROOT (\d+)$/u.exec(stripVTControlCharacters(line).trim());
      if (match && Number.isSafeInteger(Number(match[1])) && Number(match[1]) > 0) { browserRoots++; onBrowserRoot(Number(match[1])); }
    });
    const chunks: Buffer[] = []; let size = 0;
    const receive = (chunk: Buffer) => { size += chunk.length; if (size <= 1_048_576) chunks.push(chunk); else child.kill(); };
    child.stdout.on("data", receive); child.stderr.on("data", receive);
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (!browserJourney || error.code !== "ABORT_ERR") reject(new AccessFailure("ACCESS_BROWSER_FAILED"));
    });
    child.once("close", code => {
      let checked: string | undefined;
      try {
        const output = inspectInstalledOutput(chunks, secrets);
        checked = output;
        if ((code !== 0 || signal.aborted) && browserJourney) console.error([installedBrowserDiagnostic(output, secrets), ...laneRowLines(output, secrets)].join("\n"));
        if (browserJourney) {
          const lines = stripVTControlCharacters(output).split(/\r?\n/u).map(line => line.trim());
          for (const kind of browserAgents) {
            const failure = browserPaneReadFailure(kind);
            if (lines.includes(failure)) console.error(failure);
          }
        }
        if (code !== 0 || signal.aborted || size > 1_048_576) fail(browserFailure(output));
        if (onBrowserRoot && browserRoots === 0) fail("ACCESS_BROWSER_FAILED");
        resolveResult(output);
      } catch (error) {
        if (browserJourney && safeAccessError(error) === "ACCESS_OUTPUT_REFUSED") console.error("Installed browser: error cannot be reported safely");
        reject(Object.assign(new AccessFailure(safeAccessError(error)), checked === undefined ? {} : { privateOutput: checked }));
      }
    });
  });
}

export async function publishAccessResult(result: { stage: "browser"; status: "success" | "failure" }, secrets: string[], sink: (bytes: string) => Promise<void>): Promise<void> {
  if (!isDeepStrictEqual(Object.keys(result).sort(), ["stage", "status"]) || result.stage !== "browser" || !["success", "failure"].includes(result.status)) fail("ACCESS_OUTPUT_REFUSED");
  const line = `ACCESS ${result.stage}=${result.status}\n`;
  await sink(secrets.length ? inspectInstalledOutput([Buffer.from(line)], secrets) : line);
}
