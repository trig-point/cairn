import { SETUP_CLOUDFLARE_TOKEN_PAGE, SETUP_CLOUDFLARE_ADD_SITE, SETUP_CLOUDFLARE_ONE_ORIGIN, SETUP_CLOUDFLARE_ACCESS_SUFFIX } from "@cairn/contract/config";
import { CloudflareError, UnreadableCloudflareReply, cloudflareFailureDetails, record, type CloudflareClient } from "./cloudflare-client.ts";

export type CloudflareCheck<Value> =
  | { state: "done-and-ours"; value: Value }
  | { state: "absent" | "conflicting" | "unknown"; reason: string; url?: string; detailLines?: readonly string[]; code?: "account-selection-required" | "token-rejected" };
type Account = { id: string; name: string };
type Zone = { id: string; name: string; status: string; type: string; account: { id: string } };
type Organization = { auth_domain: string; name: string };
type IdentityProvider = { id: string; name: string; type: string };
const CLOUDFLARE_PERMISSIONS = [
  { key: "argotunnel", type: "edit", scope: "Account", name: "Cloudflare Tunnel" },
  { key: "dns", type: "edit", scope: "Zone", name: "DNS" },
  { key: "access", type: "edit", scope: "Account", name: "Access: Apps and Policies" },
  { key: "access_acct", type: "edit", scope: "Account", name: "Access: Organizations, Identity Providers, and Groups" },
  { key: "account_settings", type: "read", scope: "Account", name: "Account Settings" },
  { key: "zone", type: "read", scope: "Zone", name: "Zone" },
];
export function cloudflareTokenLink(): string {
  const permissions = CLOUDFLARE_PERMISSIONS.map(({ key, type }) => ({ key, type }));
  return `${SETUP_CLOUDFLARE_TOKEN_PAGE}?permissionGroupKeys=${encodeURIComponent(JSON.stringify(permissions))}&accountId=*&zoneId=all&name=cairn-setup`;
}
export function cloudflareTokenInstructions(): readonly string[] {
  return [
    "If Cloudflare asks, select your account first.",
    "Form incomplete? Choose Create Custom Token with All accounts and All zones.",
    ...CLOUDFLARE_PERMISSIONS.map(({ scope, name, type }) => `${scope}, ${name}, ${type === "edit" ? "Edit" : "Read"}`),
  ];
}
export function cloudflareTokenCleanup(): Readonly<{ instruction: string; page: string }> {
  return { instruction: "Delete the cairn-setup token.", page: SETUP_CLOUDFLARE_TOKEN_PAGE };
}
export async function listCloudflareZones(client: CloudflareClient, signal?: AbortSignal): Promise<Zone[]> {
  const zones = await client.list("/zones", signal);
  if (!zones.every(isZone) || new Set(zones.map(zone => zone.name)).size !== zones.length) throw new Error("Cannot list Cloudflare domains.");
  if (zones.length === 0) throw new Error("Add your domain to Cloudflare, then rerun setup.");
  return zones;
}
function isZone(value: unknown): value is Zone {
  return record(value) && named({ id: value.id, name: value.name }) && typeof value.name === "string" && domain(value.name) && record(value.account) && identifier(value.account.id) && typeof value.status === "string" && typeof value.type === "string";
}
const unreadable = (operation: string, error?: UnreadableCloudflareReply): CloudflareCheck<never> => ({
  state: "unknown", reason: `Cloudflare ${operation} returned a reply setup cannot read${cloudflareFailureDetails(error)}. Retry setup.`,
});
const failed = (operation: string, error?: unknown): CloudflareCheck<never> => error instanceof UnreadableCloudflareReply
  ? unreadable(operation, error)
  : { state: "unknown", reason: `Cloudflare ${operation} failed${cloudflareFailureDetails(error)}. Retry setup.` };
const rejectedToken = (): CloudflareCheck<never> => ({ state: "conflicting", code: "token-rejected", reason: "Cloudflare rejected the token.", url: cloudflareTokenLink(), detailLines: cloudflareTokenInstructions() });
const identifier = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
const named = (value: unknown): value is Account => record(value) && identifier(value.id) && typeof value.name === "string" && value.name.length > 0;
const domain = (value: string): boolean => value.length <= 253 && value.split(".").length >= 2 && value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
function organization(value: unknown): value is Organization {
  return record(value) && typeof value.auth_domain === "string" && domain(value.auth_domain) && value.auth_domain.endsWith(SETUP_CLOUDFLARE_ACCESS_SUFFIX) && typeof value.name === "string";
}
function provider(value: unknown): value is IdentityProvider {
  return record(value) && typeof value.id === "string" && /^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.test(value.id) && typeof value.name === "string" && typeof value.type === "string" && value.type.length > 0;
}
export async function checkCloudflareToken(client: CloudflareClient, signal?: AbortSignal): Promise<CloudflareCheck<true>> {
  const operation = "token verify";
  try {
    const { result } = await client.request("/user/tokens/verify", { signal });
    if (!record(result) || !identifier(result.id) || typeof result.status !== "string") return unreadable(operation);
    if (result.status === "active") return { state: "done-and-ours", value: true };
    return ["disabled", "expired"].includes(result.status) ? { state: "conflicting", reason: "Create an active cairn-setup token, then rerun setup.", url: cloudflareTokenLink(), detailLines: cloudflareTokenInstructions() } : unreadable(operation);
  } catch (error) {
    if (error instanceof CloudflareError && error.kind === "authentication") {
      // Account-owned tokens are rejected by the user-only verification endpoint.
      if (error.status === 401 && error.codes.includes(1000)) return checkAccountToken(client, signal);
      const account = await checkCloudflareAccount(client, undefined, signal);
      if (account.state === "done-and-ours" || (account.state === "conflicting" && account.code === "account-selection-required")) return { state: "done-and-ours", value: true };
      if (account.state === "unknown" || account.code === "token-rejected") return account;
    }
    return failed(operation, error);
  }
}
async function checkAccountToken(client: CloudflareClient, signal?: AbortSignal): Promise<CloudflareCheck<true>> {
  const operation = "account token verify";
  try {
    const accounts = await listCloudflareAccounts(client, signal);
    if (accounts.length === 0) return failed("account list");
    let uncertain: CloudflareCheck<never> | undefined;
    for (const account of accounts) {
      try {
        const { result } = await client.request(`/accounts/${account.id}/tokens/verify`, { signal });
        if (!record(result) || !identifier(result.id)) { uncertain ??= unreadable(operation); continue; }
        if (result.status === "active") return { state: "done-and-ours", value: true };
        if (result.status !== "disabled" && result.status !== "expired") uncertain ??= unreadable(operation);
      } catch (error) {
        if (!explicitTokenRejection(error)) uncertain ??= failed(operation, error);
      }
    }
    return uncertain ?? rejectedToken();
  } catch (error) { return explicitTokenRejection(error) ? rejectedToken() : failed("account list", error); }
}
function explicitTokenRejection(error: unknown): boolean {
  return error instanceof CloudflareError && error.kind === "authentication"
    && (error.status === 401 && error.codes.includes(1000) || error.status === 403 && error.codes.includes(9109));
}
export async function checkCloudflareAccount(client: CloudflareClient, selectedId?: string, signal?: AbortSignal): Promise<CloudflareCheck<Account>> {
  const operation = "account list";
  try {
    const accounts = await client.list("/accounts", signal);
    if (!accounts.every(named) || new Set(accounts.map((account) => account.id)).size !== accounts.length) return unreadable(operation);
    const selected = selectedId === undefined && accounts.length === 1 ? accounts[0] : accounts.find((account) => account.id === selectedId);
    if (selected) return { state: "done-and-ours", value: { id: selected.id, name: selected.name } };
    if (selectedId === undefined && accounts.length > 1) return { state: "conflicting", code: "account-selection-required", reason: "Select a Cloudflare account." };
    return { state: "conflicting", reason: accounts.length === 0 ? "Grant the token access to your Cloudflare account." : "Select a Cloudflare account." };
  } catch (error) {
    return error instanceof CloudflareError && error.status === 403 && error.codes.includes(9109) ? rejectedToken() : failed(operation, error);
  }
}
export async function listCloudflareAccounts(client: CloudflareClient, signal?: AbortSignal): Promise<Account[]> {
  const accounts = await client.list("/accounts", signal);
  if (!accounts.every(named) || new Set(accounts.map((account) => account.id)).size !== accounts.length) throw new UnreadableCloudflareReply();
  return accounts.map((account) => ({ id: account.id, name: account.name }));
}
export function checkCloudflareZoneLayout(zoneName: string, hostnames: readonly string[]): CloudflareCheck<true> {
  if (!domain(zoneName) || hostnames.length === 0 || !hostnames.every((hostname) => domain(hostname) && hostname.endsWith(`.${zoneName}`) && hostname.split(".").length === zoneName.split(".").length + 1)) {
    return { state: "conflicting", reason: "Use hostnames directly under one full DNS zone." };
  }
  return { state: "done-and-ours", value: true };
}
export async function checkCloudflareZone(client: CloudflareClient, accountId: string, zoneName: string, signal?: AbortSignal): Promise<CloudflareCheck<Zone>> {
  const operation = "zone list";
  if (!identifier(accountId) || !domain(zoneName)) return { state: "conflicting", reason: "Enter the account and full DNS zone domain." };
  try {
    const zones = await client.list(`/zones?name=${encodeURIComponent(zoneName)}`, signal);
    if (!zones.every(isZone)) return unreadable(operation);
    if (zones.some((zone) => !record(zone) || zone.name !== zoneName)) return unreadable(operation);
    const matching = zones;
    if (matching.length === 0) return { state: "absent", reason: "Add your domain to Cloudflare.", url: SETUP_CLOUDFLARE_ADD_SITE };
    if (matching.length !== 1 || matching[0]?.account.id !== accountId) return { state: "conflicting", reason: "Select the account that owns your DNS zone." };
    const zone = matching[0];
    if (zone.type !== "full") return { state: "conflicting", reason: "Use a full Cloudflare DNS zone." };
    if (zone.status === "active") return { state: "done-and-ours", value: { id: zone.id, name: zone.name, status: zone.status, type: zone.type, account: { id: zone.account.id } } };
    if (["pending", "initializing"].includes(zone.status)) return { state: "absent", reason: "Activate your Cloudflare DNS zone.", url: SETUP_CLOUDFLARE_ADD_SITE };
    return unreadable(operation);
  } catch (error) { return failed(operation, error); }
}
function zeroTrustOnboarding(accountId: string): CloudflareCheck<never> {
  return { state: "absent", reason: "Choose the free Zero Trust plan, then retry.", url: `${SETUP_CLOUDFLARE_ONE_ORIGIN}/${accountId}/onboarding` };
}
export async function checkCloudflareOrganization(client: CloudflareClient, accountId: string, signal?: AbortSignal): Promise<CloudflareCheck<Organization>> {
  const operation = "Access organization read";
  if (!identifier(accountId)) return failed(operation);
  try {
    const { result } = await client.request(`/accounts/${accountId}/access/organizations`, { signal });
    if (!organization(result)) return unreadable(operation);
    return { state: "done-and-ours", value: { name: result.name, auth_domain: result.auth_domain } };
  } catch (error) {
    if (error instanceof CloudflareError && error.kind === "missing") return { state: "absent", reason: "Choose a Zero Trust team name." };
    if (error instanceof CloudflareError && error.kind === "plan-required") return zeroTrustOnboarding(accountId);
    return failed(operation, error);
  }
}
export async function createCloudflareOrganization(client: CloudflareClient, accountId: string, teamName: string, signal?: AbortSignal): Promise<CloudflareCheck<Organization>> {
  const operation = "Access organization create";
  const before = await checkCloudflareOrganization(client, accountId, signal);
  if (before.state !== "absent" || before.url !== undefined) return before;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(teamName)) return { state: "conflicting", reason: "Choose a valid Zero Trust team name." };
  try {
    await client.request(`/accounts/${accountId}/access/organizations`, { method: "POST", signal, body: { name: teamName, auth_domain: `${teamName}${SETUP_CLOUDFLARE_ACCESS_SUFFIX}` } });
  } catch (error) {
    const recovered = await checkCloudflareOrganization(client, accountId);
    if (recovered.state === "done-and-ours" || recovered.state === "unknown") return recovered;
    if (recovered.state === "absent" && recovered.url !== undefined) return recovered;
    if (error instanceof CloudflareError && error.kind === "plan-required") return zeroTrustOnboarding(accountId);
    if (error instanceof CloudflareError && error.kind === "conflict") return { state: "conflicting", reason: "Choose another Zero Trust team name." };
    return failed(operation, error);
  }
  const after = await checkCloudflareOrganization(client, accountId);
  return after.state === "done-and-ours" || after.state === "unknown" ? after : failed(operation);
}
export async function checkCloudflareIdentityProvider(client: CloudflareClient, accountId: string, signal?: AbortSignal): Promise<CloudflareCheck<IdentityProvider>> {
  const operation = "identity provider read";
  if (!identifier(accountId)) return failed(operation);
  try {
    const providers = await client.list(`/accounts/${accountId}/access/identity_providers`, signal);
    if (!providers.every(provider)) return unreadable(operation);
    const selected = providers[0];
    return selected ? { state: "done-and-ours", value: { id: selected.id, name: selected.name, type: selected.type } } : { state: "absent", reason: "Add the One-time PIN login method." };
  } catch (error) { return failed(operation, error); }
}
export async function createCloudflareIdentityProvider(client: CloudflareClient, accountId: string, signal?: AbortSignal): Promise<CloudflareCheck<IdentityProvider>> {
  const operation = "identity provider create";
  const before = await checkCloudflareIdentityProvider(client, accountId, signal);
  if (before.state !== "absent") return before;
  try {
    await client.request(`/accounts/${accountId}/access/identity_providers`, { method: "POST", signal, body: { name: "One-time PIN", type: "onetimepin", config: {} } });
  } catch (error) {
    const recovered = await checkCloudflareIdentityProvider(client, accountId);
    return recovered.state === "done-and-ours" ? recovered : failed(operation, error);
  }
  const after = await checkCloudflareIdentityProvider(client, accountId);
  return after.state === "done-and-ours" || after.state === "unknown" ? after : failed(operation);
}
