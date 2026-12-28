import { isOperatorEmail, SETUP_CLOUDFLARE_TUNNEL_SUFFIX } from "@cairn/contract/config";
import { PRODUCT_NAMES } from "@cairn/contract/config-values";
import { CloudflareError, record } from "./cloudflare-client.ts";
import { checkCloudflareZone, checkCloudflareZoneLayout, checkCloudflareOrganization, type CloudflareCheck } from "./cloudflare-account.ts";
import type { CloudflareReadiness } from "./cloudflare-steps.ts";
import { setupHostnames } from "../setup-answer-schema.ts";

export interface SetupTunnel { tunnelId: string; credentialsPath: string }
export interface CloudflareResources extends CloudflareReadiness, SetupTunnel {
  hostNode: string;
  browserHostname: string;
  uplinkHostname: string;
  relayHostname?: string;
  webhookHostname?: string;
  allowedEmail: string;
}
export interface CloudflareAccess { applicationId: string; audienceTag: string; teamDomain: string }
const unknown = (): CloudflareCheck<never> => ({ state: "unknown", reason: "Cloudflare resources could not be checked." });
const conflict = (reason: string): CloudflareCheck<never> => ({ state: "conflicting", reason });
const identifier = (value: unknown): value is string => typeof value === "string" && /^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.test(value);
const dnsPath = (input: CloudflareResources): string => `/zones/${input.zoneId}/dns_records`;
const appsPath = (input: Pick<CloudflareResources, "accountId">): string => `/accounts/${input.accountId}/access/apps`;
const appName = (input: Pick<CloudflareResources, "browserHostname">): string => `${PRODUCT_NAMES[0]} (${input.browserHostname})`;
// Setup creates only under appName; every name is recognised so a renamed application is still found.
export const appNames = (input: Pick<CloudflareResources, "browserHostname">): string[] => PRODUCT_NAMES.map((name) => `${name} (${input.browserHostname})`);
function valid(input: CloudflareResources): boolean {
  const names = setupHostnames(input);
  return identifier(input.accountId) && identifier(input.zoneId) && identifier(input.identityProviderId)
    && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(input.tunnelId)
    && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(input.hostNode) && isOperatorEmail(input.allowedEmail)
    && new Set(names).size === names.length && checkCloudflareZoneLayout(input.zoneName, names).state === "done-and-ours";
}
async function scope(input: CloudflareResources, signal?: AbortSignal): Promise<CloudflareCheck<true>> {
  if (!valid(input)) return conflict("Check the Cloudflare setup values.");
  const zone = await checkCloudflareZone(input.client, input.accountId, input.zoneName, signal);
  if (zone.state !== "done-and-ours") return zone.state === "conflicting" ? zone : unknown();
  return zone.value.id === input.zoneId ? { state: "done-and-ours", value: true } : conflict("The DNS zone changed.");
}
const hostnameTaken = (hostname: string): CloudflareCheck<never> => conflict(`Choose another hostname for ${hostname}: rerun setup and answer no to Continue.`);
type DnsObservation = { reading: CloudflareCheck<{ recordId: string }>; leftover?: string };
const tunnelTarget = new RegExp(`^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})${SETUP_CLOUDFLARE_TUNNEL_SUFFIX.replaceAll(".", "\\.")}$`);
// A tunnel CNAME routes only within its own account, so a target this account deleted or never had serves no machine.
async function leftoverTarget(input: CloudflareResources, hostname: string, target: string, signal?: AbortSignal): Promise<CloudflareCheck<true>> {
  try {
    const { result } = await input.client.request(`/accounts/${input.accountId}/cfd_tunnel/${target}`, { signal });
    if (!record(result) || result.id !== target || typeof result.name !== "string" || (result.deleted_at !== null && !(typeof result.deleted_at === "string" && Number.isFinite(Date.parse(result.deleted_at))))) return unknown();
    return result.deleted_at === null ? hostnameTaken(hostname) : { state: "done-and-ours", value: true };
  } catch (error) {
    return error instanceof CloudflareError && error.status === 404 && error.rejected ? { state: "done-and-ours", value: true } : unknown();
  }
}
async function observeDns(input: CloudflareResources, hostname: string, signal?: AbortSignal): Promise<DnsObservation> {
  const scoped = await scope(input, signal);
  if (scoped.state !== "done-and-ours") return { reading: scoped };
  if (!setupHostnames(input).includes(hostname)) return { reading: conflict("Use a setup hostname.") };
  try {
    const records = await input.client.list(`${dnsPath(input)}?name=${encodeURIComponent(hostname)}`, signal);
    if (!records.every((entry) => record(entry) && identifier(entry.id) && entry.name === hostname
      && typeof entry.type === "string" && typeof entry.content === "string" && (entry.type !== "CNAME" || typeof entry.proxied === "boolean"))) return { reading: unknown() };
    if (records.length === 0) return { reading: { state: "absent", reason: "Create the DNS record." } };
    if (records.length !== 1) return { reading: hostnameTaken(hostname) };
    const entry = records[0]! as Record<string, unknown>;
    if (entry.type === "CNAME" && entry.content === `${input.tunnelId}${SETUP_CLOUDFLARE_TUNNEL_SUFFIX}` && entry.proxied === true) return { reading: { state: "done-and-ours", value: { recordId: entry.id as string } } };
    const target = entry.type === "CNAME" ? tunnelTarget.exec(entry.content as string)?.[1] : undefined;
    if (target === undefined || target === input.tunnelId) return { reading: hostnameTaken(hostname) };
    const old = await leftoverTarget(input, hostname, target, signal);
    if (old.state !== "done-and-ours") return { reading: old };
    return { reading: { state: "absent", reason: "Point the DNS record at the new tunnel." }, leftover: entry.id as string };
  } catch { return { reading: unknown() }; }
}
export async function checkCloudflareDns(input: CloudflareResources, hostname: string, signal?: AbortSignal): Promise<CloudflareCheck<{ recordId: string }>> {
  return (await observeDns(input, hostname, signal)).reading;
}
export async function createCloudflareDns(input: CloudflareResources, hostname: string, signal?: AbortSignal, notice?: (line: string) => void): Promise<CloudflareCheck<{ recordId: string }>> {
  const before = await observeDns(input, hostname, signal);
  if (before.reading.state !== "absent") return before.reading;
  try {
    await input.client.request(before.leftover === undefined ? dnsPath(input) : `${dnsPath(input)}/${before.leftover}`, { method: before.leftover === undefined ? "POST" : "PATCH", signal, body: {
      type: "CNAME", name: hostname, content: `${input.tunnelId}${SETUP_CLOUDFLARE_TUNNEL_SUFFIX}`,
      proxied: true, ttl: 1, comment: `cairn-setup ${input.hostNode}`,
    } });
  } catch (error) { return recovered(await checkCloudflareDns(input, hostname), error); }
  const after = recovered(await checkCloudflareDns(input, hostname));
  if (before.leftover !== undefined && after.state === "done-and-ours") notice?.(`Pointed ${hostname} at the new tunnel.`);
  return after;
}
function recovered<Value>(reading: CloudflareCheck<Value>, error?: unknown): CloudflareCheck<Value> {
  if (reading.state === "absent" && error instanceof CloudflareError && error.rejected) return { state: "unknown", reason: error.message };
  return reading.state === "done-and-ours" || reading.state === "conflicting" ? reading : unknown();
}
function hostname(value: string): string {
  return value.replace(/^[a-z][a-z\d+.-]*:\/\//i, "").split(/[/:]/)[0]!.toLowerCase();
}
function basicApp(value: unknown): value is Record<string, unknown> & { id: string; name: string; type: string; domain: string } {
  return record(value) && identifier(value.id) && typeof value.name === "string" && typeof value.type === "string" && typeof value.domain === "string"
    && (value.self_hosted_domains === undefined || (Array.isArray(value.self_hosted_domains) && value.self_hosted_domains.every((domain) => typeof domain === "string")))
    && (value.destinations === undefined || (Array.isArray(value.destinations) && value.destinations.every((destination) => record(destination) && typeof destination.uri === "string"
      && destination.type === "public" && (destination.overrides === undefined || Array.isArray(destination.overrides)))));
}
function applicationDomains(value: Record<string, unknown>): string[] {
  const domains: unknown[] = [value.domain];
  if (Array.isArray(value.self_hosted_domains)) domains.push(...value.self_hosted_domains as unknown[]);
  if (Array.isArray(value.destinations)) {
    for (const destination of value.destinations) if (record(destination)) domains.push(destination.uri);
  }
  return domains.filter((domain) => typeof domain === "string");
}
function applicationMatches(value: unknown, input: CloudflareResources): boolean {
  if (!record(value)) return false;
  if (appNames(input).some((name) => value.name === name)) return true;
  const names = [input.browserHostname, input.uplinkHostname, ...(input.relayHostname ? [input.relayHostname] : [])];
  return applicationDomains(value).some((domain) => names.some((name) => hostname(domain) === hostname(name)));
}
/** Access matches a wildcard within one label only, and an app on any path of a hostname still covers that hostname. */
function covers(domain: string, name: string): boolean {
  const pattern = hostname(domain).split(".");
  const labels = name.toLowerCase().split(".");
  return pattern.length === labels.length && pattern.every((label, index) =>
    new RegExp(`^${label.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")).join("[a-z0-9-]*")}$`, "u").test(labels[index]!));
}
export async function checkWebhookAccess(readiness: Pick<CloudflareReadiness, "client" | "accountId">, webhookHostname: string, signal?: AbortSignal): Promise<CloudflareCheck<true>> {
  try {
    const apps = await readiness.client.list(appsPath(readiness), signal);
    if (apps.some((app) => record(app) && applicationDomains(app).some((domain) => covers(domain, webhookHostname)))) return conflict("Choose a webhook hostname that no Access application covers.");
    return { state: "done-and-ours", value: true };
  } catch { return unknown(); }
}
const includedEmail = (rule: unknown): string | undefined =>
  record(rule) && Object.keys(rule).length === 1 && record(rule.email) && typeof rule.email.email === "string" ? rule.email.email.toLowerCase() : undefined;
// Extra allowed emails stay and are never written back: a policy update replaces the whole policy with no version check.
function policyDifference(policy: { decision: unknown; include: unknown[]; exclude: unknown[]; require: unknown[] }, input: CloudflareResources): string | undefined {
  if (policy.decision !== "allow") return "The Access policy is not an allow policy.";
  if (policy.exclude.length > 0 || policy.require.length > 0) return "The Access policy has require or exclude rules.";
  const emails = policy.include.map(includedEmail);
  if (emails.includes(undefined)) return "The Access policy allows more than email addresses.";
  return emails.includes(input.allowedEmail.toLowerCase()) ? undefined : `The Access policy does not allow ${input.allowedEmail}.`;
}
export async function checkCloudflareAccess(input: CloudflareResources, signal?: AbortSignal): Promise<CloudflareCheck<CloudflareAccess>> {
  const scoped = await scope(input, signal);
  if (scoped.state !== "done-and-ours") return scoped;
  try {
    const apps = await input.client.list(appsPath(input), signal);
    const matching = apps.filter((app) => applicationMatches(app, input));
    if (matching.length === 0) return { state: "absent", reason: "Create the Access application." };
    const names = appNames(input);
    const present = names.filter((name) => matching.some((app) => record(app) && app.name === name));
    if (present.length > 1) {
      return conflict(`Choose another hostname for Access: both "${present.join('" and "')}" exist.`);
    }
    if (matching.length !== 1) return conflict("Choose another hostname for Access.");
    const listed = matching[0]!;
    if (!basicApp(listed)) return unknown();
    if (!names.includes(listed.name) || listed.domain !== input.browserHostname || listed.type !== "self_hosted") return conflict("Choose another hostname for Access.");
    const { result: app } = await input.client.request(`${appsPath(input)}/${listed.id}`, { signal });
    if (!basicApp(app) || app.id !== listed.id || typeof app.aud !== "string" || !/^[a-f0-9]{64}$/i.test(app.aud) || !Array.isArray(app.allowed_idps)) return unknown();
    if (app.name !== listed.name || app.type !== "self_hosted" || app.domain !== input.browserHostname
      || app.allowed_idps.length !== 1 || app.allowed_idps[0] !== input.identityProviderId
      || (app.self_hosted_domains as string[] | undefined)?.some((domain) => domain !== input.browserHostname)
      || (app.destinations as { uri: string; overrides?: unknown[] }[] | undefined)?.some((destination) => destination.uri !== input.browserHostname
        || (destination.overrides !== undefined && destination.overrides.length > 0))) return conflict("The Access application settings differ.");
    const policies = await input.client.list(`${appsPath(input)}/${app.id}/policies`, signal);
    if (!policies.every((policy) => record(policy) && identifier(policy.id) && typeof policy.decision === "string"
      && Array.isArray(policy.include) && Array.isArray(policy.exclude) && Array.isArray(policy.require))) return unknown();
    if (policies.length !== 1) return conflict(`The Access application has ${policies.length} policies.`);
    const difference = policyDifference(policies[0] as { decision: unknown; include: unknown[]; exclude: unknown[]; require: unknown[] }, input);
    if (difference !== undefined) return conflict(difference);
    const organization = await checkCloudflareOrganization(input.client, input.accountId, signal);
    if (organization.state !== "done-and-ours") return unknown();
    return { state: "done-and-ours", value: { applicationId: app.id, audienceTag: app.aud, teamDomain: organization.value.auth_domain } };
  } catch { return unknown(); }
}
export async function createCloudflareAccess(input: CloudflareResources, signal?: AbortSignal): Promise<CloudflareCheck<CloudflareAccess>> {
  const before = await checkCloudflareAccess(input, signal);
  if (before.state !== "absent") return before;
  try {
    await input.client.request(appsPath(input), { method: "POST", signal, body: {
      name: appName(input), type: "self_hosted", domain: input.browserHostname, allowed_idps: [input.identityProviderId],
      policies: [{ name: `cairn-setup ${input.hostNode}`, decision: "allow", include: [{ email: { email: input.allowedEmail } }], exclude: [], require: [] }],
    } });
  } catch (error) { return recovered(await checkCloudflareAccess(input), error); }
  return recovered(await checkCloudflareAccess(input));
}
