/**
 * Runs inside the TeamClaude container as `node --input-type=module -`, after a header line
 * defining INPUT. It reads the config by import for each account's stored id and identities, and
 * TeamClaude's status from container loopback. With `proxy.trustLoopback` off the status read
 * presents the shared `proxy.apiKey`, which never leaves the container. No key or token is
 * printed; the names and identities go only to the connector's private pipe, which shows a name
 * only after its label rule.
 *
 * "remove", "rename" and "remove-key" answer nothing about what they did: the connector reads the accounts again.
 * "add-key" answers the new row's id and whether TeamClaude acknowledged the reload, never the key.
 *
 * `INPUT.op` "start" and "finish" drive TeamClaude's own sign-in. Its error texts hold email addresses,
 * so a finish answers with a fixed word, plus the saved account's name for the private pipe or, for another account, the new link.
 */
export const TEAMCLAUDE_ACCOUNTS_SCRIPT = String.raw`
import { randomUUID } from "node:crypto";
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
  const key = loaded.proxy?.trustLoopback === false ? loaded.proxy.apiKey : undefined;
  const headers = key ? { "x-api-key": key } : {};
  const login = async (step, body) => {
    const reply = await fetch(new URL("login/" + step, INPUT.statusUrl), { method: "POST",
      headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(INPUT.timeoutMs) });
    return { ...await reply.json().catch(() => ({})), status: reply.status };
  };
  const { account: target, id: loginId, code: pasted } = INPUT;
  if (INPUT.op === "start") {
    try {
      const { status, id, url } = await login("start", target === undefined ? {} : { account: target });
      return status === 200 ? { id, url } : { refused: "sign-in-failed" };
    } catch {
      return { refused: "sign-in-failed" };
    }
  }
  if (INPUT.op === "finish") {
    try {
      const { status, ok, url, action, account } = await login("finish", { id: loginId, code: pasted });
      if (status === 200 && ok === true) return { finished: "ok", action: ["added", "updated"].find((word) => word === action), name: account };
      if (status === 409 && url) return { finished: "wrong-account", url };
      return { finished: { 400: "paste-refused", 404: "sign-in-expired", 409: "busy", 502: "sign-in-failed" }[status] ?? "unclear" };
    } catch {
      return { finished: "unclear" };
    }
  }
  const secrets = [loaded.proxy?.apiKey, ...(loaded.proxy?.clientKeys ?? []).map((entry) => entry?.key),
    ...(loaded.accounts ?? []).flatMap((account) => [account.accessToken, account.refreshToken, account.apiKey])]
    .filter((secret) => typeof secret === "string" && secret !== "");
  const safe = (name) => typeof name === "string" && !secrets.some((secret) => name.includes(secret)) ? name : "";
  const { account: held, accountId, org, name: renamed } = INPUT;
  const control = (path, body) => fetch(new URL(path, INPUT.statusUrl), { method: "POST",
    headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(INPUT.timeoutMs) });
  // How TeamClaude finds the account a request names: without capitals, by the part before " (", or by an account or organisation id.
  const taken = (rows, wanted, self) => rows.some((row) => row !== self
    && [row.name, String(row.name ?? "").split(" (")[0], row.id, row.accountUuid, row.orgUuid]
      .some((value) => typeof value === "string" && value.trim().toLowerCase() === wanted.toLowerCase()));
  if (INPUT.op === "add-key") {
    const { paidName, paidKey } = INPUT;
    let refused, id;
    try {
      // One write, switched off, so rotation can never pick the row in between.
      await config.atomicConfigUpdate((disk) => {
        if (disk.accounts.some((row) => [row.apiKey, row.accessToken, row.refreshToken].includes(paidKey))) refused = "already-added";
        else if (taken(disk.accounts, paidName)) refused = "name-taken";
        else {
          id = randomUUID();
          disk.accounts.push({ id, name: paidName, type: "apikey", apiKey: paidKey, disabled: true, priority: 100 });
        }
      });
      if (refused) return { refused };
      const reply = await control("reload", {});
      return { id, reloaded: reply.ok && (await reply.json()).ok === true };
    } catch {
      return id ? { id, reloaded: false } : {};
    }
  }
  if (INPUT.op === "remove-key") {
    try {
      // The last row gives way to the placeholder in the same write, so the file is never left without one.
      // A row only the running server still has is dropped by the reload alone.
      if (accountId !== undefined) await config.atomicConfigUpdate((disk) => {
        const at = disk.accounts.findIndex((row) => row.id === accountId && row.name === held && row.type === "apikey");
        if (at < 0) throw new Error("changed");
        disk.accounts.splice(at, 1);
        if (disk.accounts.length === 0) disk.accounts.push(INPUT.placeholder);
      });
      const reply = await control("reload", {});
      return { reloaded: reply.ok && (await reply.json()).ok === true };
    } catch {
      return {};
    }
  }
  if (INPUT.op === "remove") {
    try {
      const reply = await control("account-remove", { account: held, ...(org ? { org } : {}) });
      return reply.status === 403 ? { refused: "write-refused" } : {};
    } catch {
      return {};
    }
  }
  if (INPUT.op === "rename") {
    if (safe(renamed) === "") return { refused: "name-hidden" };
    try {
      // TeamClaude has no rename route, so the file is changed as its command line does it, then reloaded.
      const { renameAccount } = await import(INPUT.configOpsModule);
      let refused = false;
      await config.atomicConfigUpdate((disk) => {
        const self = disk.accounts.find((account) => account.id === accountId && account.name === held);
        if (!self) throw new Error("changed");
        refused = taken(disk.accounts, renamed, self);
        if (!refused) renameAccount(disk, held, renamed);
      });
      if (refused) return { refused: "write-refused" };
      // The file is saved, so whatever the reload answers, the read decides.
      await control("reload", {});
      return {};
    } catch {
      return {};
    }
  }
  let status;
  try {
    const reply = await fetch(INPUT.statusUrl, { headers });
    if (reply.status === 401 || reply.status === 403) return { refused: "authentication-failed" };
    if (!reply.ok) return { refused: "read-failed" };
    status = await reply.json();
  } catch {
    return { refused: "read-failed" };
  }
  // loadConfig mints an id for a row without one, so the stored ids are read from the file itself.
  const stored = JSON.parse(readFileSync(INPUT.configPath, "utf8")).accounts ?? [];
  const anthropic = (account) => !account.provider || account.provider === "anthropic";
  return {
    // TeamClaude finds a sign-in's account by name among all of them, whatever their provider.
    names: stored.map((account) => safe(account.name)),
    ids: stored.map((account) => account.id),
    accounts: stored.filter(anthropic).map((account) => ({
      id: account.id, org: account.orgUuid, name: safe(account.name), identities: [account.id, account.accountUuid, account.orgUuid, account.email],
      type: account.type, disabled: account.disabled === true, upstream: Boolean(account.upstream), delegated: Boolean(account.importFrom),
      // TeamClaude starts without a row it has no credential for, or whose import failed.
      loadable: !account.importFrom && Boolean(account.localAI || (account.type === "apikey" ? account.apiKey : account.accessToken)),
      identified: Boolean(account.accountUuid && account.orgUuid),
    })),
    // Only what teamClaudeAccountRow reads: a balancer's own error text never leaves.
    rows: (status.accounts ?? []).filter(anthropic).map((row) => ({
      name: safe(row.name), type: row.type, upstream: Boolean(row.upstream), status: row.status, disabled: row.disabled, cordoned: row.cordoned,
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
