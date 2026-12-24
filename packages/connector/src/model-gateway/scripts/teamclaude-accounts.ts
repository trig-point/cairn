/**
 * Runs inside the TeamClaude container as `node --input-type=module -`, after a header line
 * defining INPUT. It reads the config by import for each account's stored id and identities, and
 * TeamClaude's status from container loopback. With `proxy.trustLoopback` off the status read
 * presents the shared `proxy.apiKey`, which never leaves the container. No key or token is
 * printed; the names and identities go only to the connector's private pipe, which shows a name
 * only after its label rule.
 */
export const TEAMCLAUDE_ACCOUNTS_SCRIPT = String.raw`
import { readFileSync } from "node:fs";

async function run() {
  let config, loaded;
  try {
    config = await import(INPUT.configModule);
    if (config.getConfigPath() !== INPUT.configPath) return { refused: "not-teamclaude" };
    loaded = await config.loadConfig();
  } catch {
    return { refused: "read-failed" };
  }
  const read = (key) => fetch(INPUT.statusUrl, { headers: key ? { "x-api-key": key } : {} });
  let status;
  try {
    let reply = await read();
    if (reply.status === 401 && loaded.proxy?.apiKey) reply = await read(loaded.proxy.apiKey);
    if (reply.status === 401 || reply.status === 403) return { refused: "authentication-failed" };
    if (!reply.ok) return { refused: "read-failed" };
    status = await reply.json();
  } catch {
    return { refused: "read-failed" };
  }
  // loadConfig mints an id for a row without one, so the stored ids are read from the file itself.
  const stored = JSON.parse(readFileSync(INPUT.configPath, "utf8")).accounts ?? [];
  const secrets = [loaded.proxy?.apiKey, ...(loaded.proxy?.clientKeys ?? []).map((entry) => entry?.key),
    ...(loaded.accounts ?? []).flatMap((account) => [account.accessToken, account.refreshToken, account.apiKey])]
    .filter((secret) => typeof secret === "string" && secret !== "");
  const safe = (name) => typeof name === "string" && !secrets.some((secret) => name.includes(secret)) ? name : "";
  const anthropic = (account) => !account.provider || account.provider === "anthropic";
  return {
    accounts: stored.filter(anthropic).map((account) => ({
      id: account.id, name: safe(account.name), identities: [account.id, account.accountUuid, account.orgUuid, account.email],
    })),
    // Only what teamClaudeAccountRow reads: a balancer's own error text never leaves.
    rows: (status.accounts ?? []).filter(anthropic).map((row) => ({
      name: safe(row.name), status: row.status, disabled: row.disabled, cordoned: row.cordoned,
      errorReason: row.errorReason ? { code: row.errorReason.code } : null,
      credentialRejectedUntil: row.credentialRejectedUntil, entitlementDeniedUntil: row.entitlementDeniedUntil,
      billingRejectedUntil: row.billingRejectedUntil,
      quota: Object.fromEntries(["unified5h", "unified5hReset", "unified5hSeenAt", "unified7d", "unified7dReset", "unified7dSeenAt"]
        .map((field) => [field, row.quota?.[field]])),
    })),
  };
}

process.stdout.write(JSON.stringify(await run()));
`;
