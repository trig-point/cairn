import { createHmac, randomBytes } from "node:crypto";
import type { ProviderAccountsResult, ProviderAccountsUnavailable } from "@cairn/contract";
import { transportDebugEnabled } from "@cairn/host-service";
import {
  CODEX_LB_ROUTES, codexLbAccountRow, createCodexLbInventoryReader, parseLoginFile, type CodexLbLogin,
} from "./codex-lb-usage.ts";
import { sortByDisplayLabel } from "./usage-source.ts";

export type ProviderAccountsPort = Readonly<{ list(signal: AbortSignal): Promise<ProviderAccountsResult> }>;

const unavailable = (reason: ProviderAccountsUnavailable): ProviderAccountsResult => ({ status: "unavailable", reason });

function adminLogin(text: string): CodexLbLogin | undefined {
  const file = parseLoginFile(text, ["username", "password"]);
  return file && { path: CODEX_LB_ROUTES.passwordLogin,
    body: JSON.stringify({ username: file.username, password: file.password }),
    secret: file.password, accepts: (role) => role !== "guest" };
}

/**
 * The accounts of the codex-lb this machine's gateway installed, read as the admin in the private login file. A handle
 * is an HMAC under a key that lives as long as this process, because codex-lb's account id embeds the upstream one.
 */
export function createCodexLbAccounts({ installedPort, usagePort, adminLoginPath, onDiagnostic, ...dependencies }: Readonly<{
  installedPort: number; usagePort: number | undefined; adminLoginPath: string | undefined;
  onDiagnostic: (message: string) => void;
}> & NonNullable<Parameters<typeof createCodexLbInventoryReader>[1]>): ProviderAccountsPort {
  const open = createCodexLbInventoryReader(adminLogin, dependencies);
  const handleKey = randomBytes(32);
  const handle = (accountId: string) => createHmac("sha256", handleKey).update(accountId).digest("base64url");

  async function read(signal: AbortSignal): Promise<ProviderAccountsResult> {
    if (usagePort !== undefined && usagePort !== installedPort) return unavailable("port-mismatch");
    if (adminLoginPath === undefined) return unavailable("not-configured");
    if (transportDebugEnabled()) return unavailable("read-failed");
    const witness = await open(installedPort, adminLoginPath, signal);
    if (witness === undefined) return unavailable(signal.aborted ? "read-failed" : "login-file-unusable");
    const inventory = await witness.read(signal);
    // A login file replaced during the read must not publish what the old one saw.
    if (!await witness.isCurrent(signal)) return unavailable("read-failed");
    if ("status" in inventory) return unavailable(inventory.reason);
    const rows = inventory.accounts.map((account) => {
      const { accountState, displayLabel, fiveHour, weekly } = codexLbAccountRow(account, inventory.observedAt, inventory.secrets);
      return { handle: handle(account.accountId as string), accountState, displayLabel, fiveHour, weekly };
    });
    sortByDisplayLabel(rows);
    return { status: "available", observedAt: inventory.observedAt, accounts: rows };
  }

  return {
    async list(signal) {
      onDiagnostic("provider accounts: codex list started");
      let outcome = "failed";
      try {
        const result = await read(signal);
        outcome = result.status === "available" ? "ok" : result.reason;
        return result;
      } finally {
        onDiagnostic(`provider accounts: codex list ended: ${outcome}`);
      }
    },
  };
}
