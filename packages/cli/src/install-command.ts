import type { MemberInstallRequest } from "./install-shared-types.ts";

/** The flags `cairn install` accepts; the parser and every command the install prints read this one table. */
export const INSTALL_OPTIONS = {
  "print-admit-line": { type: "boolean" },
  "register-claude-corpus": { type: "boolean" },
  "claude-executable": { type: "string" },
  role: { type: "string" },
  local: { type: "boolean" },
  "node-id": { type: "string" },
  "browser-origin": { type: "string" },
  "tunnel-name": { type: "string" },
  "uplink-hostname": { type: "string" },
  "corpus-repository": { type: "string" },
  "scheduled-review-repository": { type: "string" },
  "snapshot-producer-root": { type: "string" },
  "review-research-host": { type: "string" },
  "review-data-host": { type: "string" },
  "tunnel-id": { type: "string" },
  "tunnel-credentials-file": { type: "string" },
  "access-team-domain": { type: "string" },
  "access-audience-tag": { type: "string" },
  "access-operator-email": { type: "string" },
  session: { type: "string" },
  herdr: { type: "string" },
  cloudflared: { type: "string" },
  "uplink-url": { type: "string" },
  "model-gateway-kinds": { type: "string" },
  "model-gateway": { type: "boolean", default: false },
  "allow-bypass": { type: "boolean" },
  "no-allow-bypass": { type: "boolean" },
  "model-gateway-machine": { type: "string" },
  "relay-hostname": { type: "string" },
  "sidecar-port": { type: "string" },
  "uplink-port": { type: "string" },
  "relay-port": { type: "string" },
  overwrite: { type: "boolean", default: false },
  "update-hold": { type: "boolean" },
  "restart-herdr": { type: "boolean" },
  "take-over-herdr": { type: "boolean" },
  "launch-daemon": { type: "boolean" },
} as const;

type InstallOptions = typeof INSTALL_OPTIONS;
type StringFlag = { [Flag in keyof InstallOptions]: InstallOptions[Flag]["type"] extends "string" ? Flag : never }[keyof InstallOptions];
type BooleanFlag = Exclude<keyof InstallOptions, StringFlag>;

/** A value the operator fills in, printed as written rather than as a literal argument. */
type InstallPlaceholder = Readonly<{ placeholder: string }>;
export type InstallCommandFlag = readonly [StringFlag, string | InstallPlaceholder] | readonly [BooleanFlag];

const SHELL_SAFE = /^[A-Za-z0-9._/:@%+=,-]+$/u;

function shellWord(value: string): string {
  return SHELL_SAFE.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function printedValue(value: string | InstallPlaceholder): string {
  if (typeof value === "string") return shellWord(value);
  return /\s/u.test(value.placeholder) ? `'${value.placeholder}'` : value.placeholder;
}

/** A `cairn install` command line; a flag the parser does not know, or of the wrong kind, is a programming error. */
export function installCommand(...flags: readonly InstallCommandFlag[]): string {
  const words = ["cairn", "install"];
  for (const flag of flags) {
    const [name, value] = flag;
    const declared: { type: string } | undefined = (INSTALL_OPTIONS as Readonly<Record<string, { type: string }>>)[name];
    if (declared === undefined || (declared.type === "boolean") !== (value === undefined)) throw new Error(`install command flag --${name} does not match the parser`);
    words.push(`--${name}`);
    if (value !== undefined) words.push(printedValue(value));
  }
  return words.join(" ");
}

export function memberStatusRerunCommand(nodeId: string, request: Pick<MemberInstallRequest, "browserOrigin" | "printAdmitLine"> = {}): string {
  const flags: InstallCommandFlag[] = [["role", "member"], ["node-id", nodeId]];
  if (request.browserOrigin !== undefined) flags.push(["browser-origin", request.browserOrigin]);
  if (request.printAdmitLine === true) flags.push(["print-admit-line"]);
  return installCommand(...flags);
}

export function memberGatewayRerunCommand(nodeId: string): string {
  return installCommand(["role", "member"], ["node-id", nodeId], ["model-gateway"]);
}

/** Naming this host as the gateway machine is what makes a host rerun install the balancers. */
export function hostGatewayRerunCommand(nodeId: string, relayHostname: string): string {
  return installCommand(["role", "host"], ["node-id", nodeId], ["model-gateway-machine", nodeId], ["relay-hostname", relayHostname]);
}

export function hostTunnelRerunCommand(): string {
  return installCommand(["role", "host"], ["tunnel-id", { placeholder: "<uuid>" }], ["tunnel-credentials-file", { placeholder: "<absolute path>" }]);
}
