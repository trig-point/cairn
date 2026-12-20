import { HERDR_SIGNING_SECURITY_PROGRAM, HERDR_SIGNING_KEYCHAIN_DUMP_CEILING_MS, HERDR_SIGNING_KEYCHAIN_DUMP_OUTPUT_LIMIT_BYTES } from "@cairn/contract/config";
import type { ToolRunner } from "./mac-tools.ts";
import { SigningRefusal } from "./refusal.ts";

export interface KeyRecord { readonly applicationLabel: string; readonly partitions: readonly string[] }
export interface PublicKeyRecord extends KeyRecord { readonly raw: string; readonly partitionEntryPresent: boolean; readonly codesignTrusted: boolean | undefined }

export class MissingKeyRecord extends SigningRefusal {
  public constructor() {
    super("identity-access-setup-failed", "private-key application label not uniquely identified in public dump");
  }
}

export function parsePublicKeyRecord(output: string, applicationLabel: string, printName?: string): PublicKeyRecord {
  if (!/^[a-fA-F0-9]{40}$/.test(applicationLabel)) throw new SigningRefusal("identity-access-setup-failed", "invalid application label");
  const privateRecords = privateKeyAttributes(output);
  if (printName !== undefined) {
    if (privateRecords.some((record) => record.label === applicationLabel.toLowerCase() && record.name === undefined)) throw new SigningRefusal("identity-access-setup-failed", "private-key print name unavailable or hex-encoded");
    const named = privateRecords.filter((record) => record.name === printName);
    if (named.length !== 1) throw new SigningRefusal("identity-access-setup-failed", "private-key print name not uniquely identified in public dump");
    if (named[0]?.label !== applicationLabel.toLowerCase()) throw new SigningRefusal("identity-access-setup-failed", "private-key print name application label disagrees");
  }
  const matches = privateRecords.filter((record) => record.label === applicationLabel.toLowerCase());
  if (matches.length === 0) throw new MissingKeyRecord();
  if (matches.length !== 1 || matches[0] === undefined) throw new SigningRefusal("identity-access-setup-failed", "private-key application label not uniquely identified in public dump");
  const raw = matches[0].raw;
  const accessMatch = raw.match(/^access: \d+ entries[\t ]*\r?\n([\s\S]*)$/m);
  const access = accessMatch?.[1];
  if (access === undefined) throw new SigningRefusal("identity-access-setup-failed", "access metadata unavailable");
  const entries = access.split(/^[\t ]*entry \d+:[\t ]*$/m).slice(1);
  const codesignTrusted = parseCapturedAuthorization(raw.slice(raw.indexOf("access:")));
  const partitionEntries = entries.filter((entry) => entry.match(/^[\t ]*authorizations \(\d+\):[\t ]*(.*)$/m)?.[1]?.split(/[,\t ]+/).includes("partition_id"));
  if (partitionEntries.length === 0) return { applicationLabel: applicationLabel.toLowerCase(), partitions: [], partitionEntryPresent: false, raw, codesignTrusted };
  if (partitionEntries.length !== 1) throw new SigningRefusal("identity-access-setup-failed", "partition metadata unavailable");
  const partitionDescription = partitionEntries[0]?.match(/^[\t ]*description:[\t ]*(.*)$/m)?.[1]?.trim();
  if (partitionDescription === undefined) throw new SigningRefusal("identity-access-setup-failed", "partition metadata unavailable");
  if (/^(?:0x)?[a-fA-F0-9]+$/.test(partitionDescription)) throw new SigningRefusal("identity-access-setup-failed", "hex-encoded partition description unsupported");
  const partitions = partitionDescription.split(",").map((partition) => partition.trim());
  if (partitions.some((partition) => !/^(?:apple-tool:|apple:|teamid:[a-zA-Z0-9]+:?|cdhash:[a-fA-F0-9]+:?)$/.test(partition))) throw new SigningRefusal("identity-access-setup-failed", "partition metadata unparseable");
  return { applicationLabel: applicationLabel.toLowerCase(), partitions: partitions.map((partition) => partition.endsWith(":") ? partition : partition + ":"), partitionEntryPresent: true, raw, codesignTrusted };
}

function privateKeyAttributes(output: string) {
  return keychainRecords(output).filter((record) => /^class: 0x00000010[\t ]*$/im.test(record)).map((record) => {
    const attributes = record.split(/^access:/m)[0];
    const label = attributes?.match(/^[\t ]*0x00000006[\t ]+<blob>=0x([a-fA-F0-9]{40})(?:[\t ]|$)/m)?.[1];
    const name = attributes?.match(/^[\t ]*0x00000001[\t ]+<blob>="([^"\r\n]*)"[\t ]*$/m)?.[1];
    return { raw: record, label: label?.toLowerCase(), name };
  });
}

export async function readPrivateKeyInventory(run: ToolRunner, keychain: string, hasCertificates = false) {
  const plain = await readStablePlainDump(run, keychain);
  const anchor = dumpIdentities(plain);
  if (plain === "" && hasCertificates) throw new SigningRefusal("identity-incomplete", "empty key inventory contradicts certificate inventory");
  if (plain !== "" && !plain.startsWith("keychain:")) throw new SigningRefusal("identity-incomplete", "unexpected private key inventory format");
  if (!anchor.complete) throw new SigningRefusal("identity-incomplete", `private key inventory incomplete: ${anchor.reason}`);
  return privateKeyAttributes(plain);
}

function parseCapturedAuthorization(access: string): boolean | undefined {
  // macOS can reorder captured entries without changing their access rules.
  const [header, ...entries] = access.split(/^ {4}entry \d+:\n/m);
  const bodies = new Set(entries);
  if (header !== "access: 4 entries\n" || entries.length !== 4 || bodies.size !== 4) return undefined;
  const transfer = "        don't-require-password\n        description: transfer\n";
  if (!bodies.has("        authorizations (1): encrypt\n" + transfer + "        applications: <null>\n")) return undefined;
  if (!bodies.has("        authorizations (1): change_acl\n" + transfer + "        applications (0):\n")) return undefined;
  const partitionBody = entries.find(entry => entry.startsWith("        authorizations (1): partition_id\n"));
  const partition = partitionBody?.match(/^ {8}authorizations \(1\): partition_id\n {8}don't-require-password\n {8}description: (apple-tool:(?:, apple:)?)\n {8}applications: <null>\n$/);
  if (partition === null || partition === undefined || partition[0] !== partitionBody) return undefined;
  const applications = '        applications (1):\n            0: /usr/bin/codesign (OK)\n                requirement: identifier "com.apple.security.codesign" and anchor apple\n';
  const grant = "        authorizations (6): decrypt derive export_clear export_wrapped mac sign\n" + transfer + applications;
  const noGrant = "        authorizations (5): decrypt derive export_clear export_wrapped mac\n" + transfer + applications;
  if (!bodies.has(grant) && !bodies.has(noGrant)) return undefined;
  // The native evidence does not establish the form missing both conditions.
  if (partition[1] === "apple-tool:" && bodies.has(noGrant)) return undefined;
  return bodies.has(grant);
}

export async function readPublicKeyRecord(run: ToolRunner, keychain: string, applicationLabel: string, printName?: string): Promise<PublicKeyRecord> {
  const plain = await readStablePlainDump(run, keychain);
  const plainCount = countKeychainRecords(plain);
  if (plainCount === 0) throw new SigningRefusal("identity-access-setup-failed", "plain keychain dump record count unavailable");
  const anchor = dumpIdentities(plain);
  if (!anchor.complete) throw new SigningRefusal("identity-access-setup-failed", `plain keychain dump incomplete: ${anchor.reason}`);
  const identities = anchor.identities.sort();
  let aclCount = 0;
  let incompleteReason = "record identities differ from plain dump";
  // A matching count can still hide a same-name key replaced by a duplicate record.
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["dump-keychain", "-a", keychain], ceilingMs: HERDR_SIGNING_KEYCHAIN_DUMP_CEILING_MS, outputLimitBytes: HERDR_SIGNING_KEYCHAIN_DUMP_OUTPUT_LIMIT_BYTES });
    if (result.code !== 0) throw new SigningRefusal("identity-access-setup-failed", "public keychain dump failed");
    aclCount = countKeychainRecords(result.stdout);
    const recordReason = incompletePrivateRecordReason(result.stdout);
    if (recordReason !== undefined) { incompleteReason = recordReason; continue; }
    const observed = dumpIdentities(result.stdout);
    if (!observed.complete) { incompleteReason = observed.reason; continue; }
    const aclIdentities = observed.identities.sort();
    if (aclIdentities.length !== identities.length || aclIdentities.some((record, index) => record !== identities[index])) { incompleteReason = "record identities differ from plain dump"; continue; }
    return parsePublicKeyRecord(result.stdout, applicationLabel, printName);
  }
  throw new SigningRefusal("identity-access-setup-failed", `public keychain dump incomplete: ACL records ${aclCount}, plain records ${plainCount}; ${incompleteReason}`);
}

async function readStablePlainDump(run: ToolRunner, keychain: string): Promise<string> {
  const request = { program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["dump-keychain", keychain],
    ceilingMs: HERDR_SIGNING_KEYCHAIN_DUMP_CEILING_MS, outputLimitBytes: HERDR_SIGNING_KEYCHAIN_DUMP_OUTPUT_LIMIT_BYTES };
  const first = await run(request);
  if (first.code !== 0) throw new SigningRefusal("identity-access-setup-failed", "public keychain dump failed");
  const second = await run(request);
  if (second.code !== 0) throw new SigningRefusal("identity-access-setup-failed", "public keychain dump failed");
  if (first.stdout !== second.stdout) throw new SigningRefusal("identity-access-setup-failed", "plain keychain dump changed between reads");
  return first.stdout;
}

function keychainRecords(output: string): string[] {
  return output.split(/(?=^keychain:)/m).filter(record => record.startsWith("keychain:"));
}

type DumpIdentities = { readonly complete: true; readonly identities: string[] } | { readonly complete: false; readonly reason: string };

function requiredKeyIdentityFields(recordClass: string): readonly string[] {
  if (recordClass.toLowerCase() !== "0x0000000f" && recordClass !== "0x00000010") return [];
  return ["0x00000000", "0x00000001", "0x00000002", "0x00000003", "0x00000004", "0x00000005", "0x00000006", "0x00000007", "0x00000008", "0x00000009", "0x0000000A", "0x0000000B", "0x0000000C", "0x0000000D", "0x0000000E", "0x0000000F", "0x00000010", "0x00000011", "0x00000012", "0x00000013", "0x00000014", "0x00000015", "0x00000016", "0x00000017", "0x00000018", "0x00000019", "0x0000001A"];
}

function dumpIdentities(output: string): DumpIdentities {
  if (output === "") return { complete: true, identities: [] };
  if (!output.endsWith("\n")) return { complete: false, reason: "dump ends inside a line" };
  const identities: string[] = [];
  for (const record of keychainRecords(output)) {
    const identity = recordIdentity(record);
    if (!identity.complete) return identity;
    identities.push(...identity.identities);
  }
  return { complete: true, identities };
}

function recordIdentity(record: string): DumpIdentities {
  const attributes = record.split(/^access:/m)[0]!;
  const classes = attributes.match(/^class:.*$/gm) ?? [];
  if (classes.length !== 1 || !/^class: (?:0x[a-fA-F0-9]{8}|"[a-zA-Z0-9]{4}")[\t ]*$/.test(classes[0])) return { complete: false, reason: "record class unavailable or incomplete" };
  const fields = requiredKeyIdentityFields(classes[0].slice("class: ".length).trim());
  // Non-key attributes can change during a dump without changing which signing keys exist.
  if (fields.length === 0) return { complete: true, identities: [JSON.stringify(classes)] };
  if (!/^attributes:[\t ]*$/m.test(attributes)) return { complete: false, reason: "record attributes block unavailable" };
  const lines = new Map<string, string[]>();
  for (const line of attributes.split("\n")) {
    const attribute = line.match(/^[\t ]*(0x[a-fA-F0-9]{8}|"[a-zA-Z0-9_]+")[\t ]*<[^>]+>=(.*)$/);
    if (attribute === null) continue;
    const field = attribute[1]!;
    const value = attribute[2]!.trim();
    if (value === "" || (value.startsWith('"') && !/^"(?:[^"\\\r\n]|\\.)*"$/.test(value))) return { complete: false, reason: `record attribute ${field} incomplete` };
    lines.set(field, [...(lines.get(field) ?? []), line]);
  }
  const included = [classes[0]];
  for (const field of fields) {
    const values = lines.get(field);
    if (values?.length !== 1) return { complete: false, reason: `record attribute ${field} unavailable, incomplete or duplicated` };
    included.push(values[0]!);
  }
  return { complete: true, identities: [JSON.stringify(included)] };
}

function incompletePrivateRecordReason(output: string): string | undefined {
  if (!output.endsWith("\n")) return "dump ends inside a line";
  for (const record of output.split(/(?=^keychain:)/m).filter((record) => /^keychain:/m.test(record))) {
    if (!/^class: (?:0x[a-fA-F0-9]{8}|"[a-zA-Z0-9]{4}")[\t ]*$/m.test(record)) return "record class unavailable or incomplete";
    if (!/^class: 0x00000010[\t ]*$/im.test(record)) continue;
    const reason = incompletePrivateKeyReason(record);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

function incompletePrivateKeyReason(record: string): string | undefined {
  const attributes = record.split(/^access:/m)[0];
  if (attributes === undefined || !/^attributes:[\t ]*$/m.test(attributes)) return "private-key attributes block unavailable";
  if (!/^[\t ]*0x00000006[\t ]+<blob>=0x[a-fA-F0-9]{40}(?:[\t ]|$)/m.test(attributes)) return "private-key application label unavailable";
  const name = attributes.match(/^[\t ]*0x00000001[\t ]+<blob>=(.*)$/m)?.[1];
  if (name === undefined || !(/^(?:"(?:[^"\\\r\n]|\\.)*"[\t ]*$|0x(?:[a-fA-F0-9]{2})+(?:[\t ]|$))/.test(name))) return "private-key print name unavailable";
  const access = record.match(/^access: (\d+) entries[\t ]*\r?\n([\s\S]*)$/m);
  if (access === null) return "private-key access metadata unavailable";
  const body = access[2];
  if (body === undefined) return "private-key access metadata unavailable";
  const headers = [...body.matchAll(/^[\t ]*entry (\d+):[\t ]*$/gm)];
  if (headers.length !== Number(access[1])) return `private-key access entries ${headers.length}, expected ${access[1]}`;
  if (body.slice(0, headers[0]?.index ?? body.length).trim() !== "") return "private-key access entries unparseable";
  for (const [index, header] of headers.entries()) {
    if (Number(header[1]) !== index) return "private-key access entry order unparseable";
    const entry = body.slice(header.index + header[0].length, headers[index + 1]?.index ?? body.length);
    const reason = incompleteAccessEntryReason(entry);
    if (reason !== undefined) return `private-key access entry ${index}: ${reason}`;
  }
  return undefined;
}

function incompleteAccessEntryReason(entry: string): string | undefined {
  const lines = entry.trim().split(/\r?\n/).map(line => line.trim());
  const authorizations = lines[0]?.match(/^authorizations \((\d+)\):[\t ]*(.*)$/);
  if (authorizations === undefined || authorizations === null || authorizations[2]?.split(/[\t ]+/).filter(Boolean).length !== Number(authorizations[1])) return "authorizations incomplete";
  if (!/^(?:don't-require-password|require-password)$/.test(lines[1] ?? "")) return "password policy unavailable";
  if (!/^description:/.test(lines[2] ?? "")) return "description unavailable";
  if (lines[3] === "applications: <null>" && lines.length === 4) return undefined;
  const applications = lines[3]?.match(/^applications \((\d+)\):$/);
  if (applications === undefined || applications === null) return "applications unavailable";
  let cursor = 4;
  for (let index = 0; index < Number(applications[1]); index++) {
    if (!lines[cursor]?.startsWith(`${index}: `)) return "application list incomplete";
    cursor++;
    if (lines[cursor]?.startsWith("requirement: ")) cursor++;
  }
  if (cursor !== lines.length) return "application list unparseable";
  return undefined;
}

function countKeychainRecords(output: string): number {
  return output.match(/^keychain:/gm)?.length ?? 0;
}
