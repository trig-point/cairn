import { createHmac, randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import type { ProviderAccountsResult, ProviderAccountsSignIn, ProviderAccountsUnavailable, ProviderAccountsWrite } from "@cairn/contract";
import { transportDebugEnabled } from "@cairn/host-service";
import { fileIdentity, readPrivateClientKey } from "../model-gateway/client-key.ts";
import { createCodexLbSignIn } from "./codex-lb-sign-in.ts";
import {
  CODEX_LB_ROUTES, codexLbAccountRow, createCodexLbInventoryReader, parseLoginFile, type CodexLbInventory, type CodexLbLogin,
} from "./codex-lb-usage.ts";
import { sortByDisplayLabel, usageDisplayLabel } from "./usage-source.ts";

export type ProviderAccountsPort = Readonly<{
  list(signal: AbortSignal): Promise<ProviderAccountsResult>;
  write(change: ProviderAccountsWrite, signal: AbortSignal): Promise<ProviderAccountsResult>;
  signIn(request: ProviderAccountsSignIn, signal: AbortSignal): Promise<ProviderAccountsResult>;
}>;

const unavailable = (reason: ProviderAccountsUnavailable): ProviderAccountsResult => ({ status: "unavailable", reason });

function adminLogin(text: string): CodexLbLogin | undefined {
  const file = parseLoginFile(text, ["username", "password"]);
  return file && { path: CODEX_LB_ROUTES.passwordLogin,
    body: JSON.stringify({ username: file.username, password: file.password }),
    secrets: [file.password], names: [file.username], confirmServer: true, accepts: (role) => role !== "guest" };
}

function currentIdentity(path: string): string | undefined {
  const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return stats === undefined ? undefined : fileIdentity(stats);
}

/** The private-file check starts PowerShell on Windows, so it runs again only when the file has changed. */
function checkedOnChange(read: typeof readPrivateClientKey): typeof readPrivateClientKey {
  let last: Readonly<{ path: string; result: Awaited<ReturnType<typeof readPrivateClientKey>> }> | undefined;
  return async (path, signal) => {
    if (!signal.aborted && last?.path === path && last.result.kind === "read" && last.result.identity === currentIdentity(path)) return last.result;
    const result = await read(path, signal);
    last = { path, result };
    return result;
  };
}

/**
 * The accounts of the codex-lb this machine's gateway installed, read and changed as the admin in the private login
 * file. A handle is an HMAC under a key that lives as long as this process, because codex-lb's account id embeds the
 * upstream one. A removal retires the handle: the same account added again gets another.
 */
export function createCodexLbAccounts({ installedPort, usagePort, adminLoginPath, onDiagnostic, readKey = readPrivateClientKey, ...dependencies }: Readonly<{
  installedPort: number; usagePort: number | undefined; adminLoginPath: string | undefined;
  onDiagnostic: (message: string) => void;
}> & NonNullable<Parameters<typeof createCodexLbInventoryReader>[1]>): ProviderAccountsPort {
  const open = createCodexLbInventoryReader(adminLogin, { ...dependencies, readKey: checkedOnChange(readKey) });
  const handleKey = randomBytes(32);
  const removals = new Map<string, number>();
  const handle = (accountId: string) =>
    createHmac("sha256", handleKey).update(`${removals.get(accountId) ?? 0}\0${accountId}`).digest("base64url");
  let writing = false;

  async function inventoryNow(signal: AbortSignal) {
    if (usagePort !== undefined && usagePort !== installedPort) return unavailable("port-mismatch");
    if (adminLoginPath === undefined) return unavailable("not-configured");
    if (transportDebugEnabled()) return unavailable("read-failed");
    const witness = await open(installedPort, adminLoginPath, signal);
    if (witness === undefined) return unavailable(signal.aborted ? "read-failed" : "login-file-unusable");
    const inventory = await witness.read(signal);
    // A login file replaced during the read must not publish what the old one saw.
    if (!await witness.isCurrent(signal)) return unavailable("read-failed");
    return "status" in inventory ? unavailable(inventory.reason) : { witness, inventory };
  }

  async function read(signal: AbortSignal): Promise<ProviderAccountsResult> {
    const now = await inventoryNow(signal);
    if (!("inventory" in now)) return now;
    const { inventory } = now;
    const rows = inventory.accounts.map((account) => {
      const { accountState, displayLabel, fiveHour, weekly } =
        codexLbAccountRow(account, inventory.observedAt, inventory.secrets, inventory.names);
      return { handle: handle(account.accountId as string), accountState, displayLabel, fiveHour, weekly };
    });
    sortByDisplayLabel(rows);
    return { status: "available", observedAt: inventory.observedAt, accounts: rows };
  }

  const find = (inventory: CodexLbInventory, accountId: unknown) =>
    inventory.accounts.find((account) => account.accountId === accountId);

  /** Judged by a complete read after it, whatever the reply to the change said, or whether one came. */
  async function change(request: ProviderAccountsWrite, signal: AbortSignal): Promise<ProviderAccountsResult> {
    const before = await inventoryNow(signal);
    if (!("inventory" in before)) return before;
    const target = before.inventory.accounts.find((account) => handle(account.accountId as string) === request.handle);
    if (target === undefined) return unavailable("unknown-account");
    const accountId = target.accountId as string;
    const path = `${CODEX_LB_ROUTES.accounts}/${encodeURIComponent(accountId)}`;
    const { secrets, names } = before.inventory;
    if (request.op === "rename" && usageDisplayLabel(request.label, [accountId, target.email, ...names], secrets) === null) {
      return unavailable("name-hidden");
    }
    if (request.op === "remove") removals.set(accountId, (removals.get(accountId) ?? 0) + 1);
    const sent = await before.witness.send(request.op === "remove" ? { method: "DELETE", path }
      : { method: "PUT", path: `${path}/alias`, body: JSON.stringify({ alias: request.label }) }, signal);
    if (sent === undefined) return unavailable("read-failed");
    const after = await inventoryNow(signal);
    if (!("inventory" in after)) return { status: "unconfirmed" };
    const row = find(after.inventory, accountId);
    if (request.op === "remove" ? row === undefined : row?.alias === request.label) return { status: "done" };
    if (sent.refusal === undefined) return { status: "unconfirmed" };
    return unavailable(sent.refusal === "account_not_found" ? "unknown-account" : "write-refused");
  }

  async function logged(label: string, work: () => Promise<ProviderAccountsResult>): Promise<ProviderAccountsResult> {
    onDiagnostic(`provider accounts: codex ${label} started`);
    let outcome = "failed";
    try {
      const result = await work();
      outcome = result.status === "available" ? "ok" : result.status === "unavailable" ? result.reason : result.status;
      return result;
    } finally {
      onDiagnostic(`provider accounts: codex ${label} ended: ${outcome}`);
    }
  }

  /** One change or start at a time, so a second click sends nothing. */
  async function alone(work: () => Promise<ProviderAccountsResult>): Promise<ProviderAccountsResult> {
    if (writing) return unavailable("busy");
    writing = true;
    try {
      return await work();
    } finally {
      writing = false;
    }
  }

  const signIns = createCodexLbSignIn({
    read: inventoryNow, handle, now: dependencies.now ?? (() => performance.now()),
    needsSignIn: (account) => codexLbAccountRow(account, "", [], []).accountState === "sign-in-required",
  });

  return {
    list: (signal) => logged("list", () => read(signal)),
    write: (request, signal) => logged(`${request.op} ${request.handle}`, () => alone(() => change(request, signal))),
    // A poll logs nothing: its sign-in's start is logged, and the end once below.
    signIn: (request, signal) => request.op === "sign-in-status" ? signIns.status(request.attemptId, signal)
      : logged(request.op === "add" ? "add" : `sign-in ${request.handle}`, () => alone(() => signIns.start(request, signal))),
  };
}
