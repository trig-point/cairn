import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { hostJoinDestination } from "@cairn/contract/fleet";
import { loadConfig, parseExistingConfig, resolveConfigFilePath, type ConfigEnvironment } from "@cairn/contract/config";
import { parseSetupDestination, requireSetup, setupObject, type SetupAnswers, type SetupDestination } from "./setup-answer-schema.ts";
import { hostInstallMode } from "@cairn/contract/install-config";
import { SetupInputError } from "./setup-input-error.ts";
import { setupJoinPayload } from "./setup-selection.ts";

const LOCAL_JOIN_REFUSAL = "A local host has no join address.";
const MAX_JOIN_BYTES = 4096;
export function retainMemberRepository(destination: SetupDestination, previous?: SetupAnswers): SetupDestination {
  return destination.corpusRepository === undefined && previous?.role === "member" && previous.destination.corpusRepository !== undefined
    ? { ...destination, corpusRepository: previous.destination.corpusRepository } : destination;
}
export function hostSetupDestination(answers: SetupAnswers): SetupDestination {
  requireSetup(answers.role === "host", "Print join requires a host.");
  requireSetup(answers.hostMode !== "local", LOCAL_JOIN_REFUSAL);
  requireSetup(answers.cloudflare !== undefined, "Print join requires Cloudflare answers.");
  const destination = { ...answers.destination, browserOrigin: `https://${answers.cloudflare.browserHostname}` };
  delete destination.corpusRepository;
  return parseSetupDestination(destination);
}

/** Saved host answers never hold the review data host, so print-join takes it from the installed config when there is one. */
export async function printedHostDestination(environment: ConfigEnvironment, previous: SetupAnswers | undefined): Promise<SetupDestination> {
  if (previous === undefined) return readInstalledSetupDestination(environment);
  const destination = hostSetupDestination(previous);
  const path = resolveConfigFilePath(environment);
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return destination; throw error; }
  const dataHost = parseExistingConfig(text, path).reviewHistory?.dataHostNodeId;
  return dataHost === undefined ? destination : parseSetupDestination({ ...destination, reviewDataHost: dataHost });
}

async function readInstalledSetupDestination(environment: ConfigEnvironment): Promise<SetupDestination> {
  const config = await loadConfig({ environment });
  const configPath = resolveConfigFilePath(environment);
  requireSetup(config.sidecar.fleet !== undefined, `Print join requires a host. Config: ${configPath}`);
  requireSetup(hostInstallMode(config) !== "local", LOCAL_JOIN_REFUSAL);
  const destination = hostJoinDestination(config);
  requireSetup(destination !== undefined, `Set tunnel.browserHostname, tunnel.uplinkHostname and fleet.reviewResearchHostNodeId in ${configPath}.`);
  return parseSetupDestination(destination);
}
export function encodeSetupJoin(destination: SetupDestination): string {
  const payload = setupJoinPayload(parseSetupDestination(destination));
  requireSetup(Buffer.byteLength(payload) <= MAX_JOIN_BYTES, "Join payload is too large.");
  return payload;
}
export function decodeSetupJoin(payload: string): SetupDestination {
  requireSetup(Buffer.byteLength(payload) > 0 && Buffer.byteLength(payload) <= MAX_JOIN_BYTES, "Invalid join size.");
  const [data, checksum, extra] = payload.split(".");
  requireSetup(data !== undefined && /^[A-Za-z0-9_-]+$/u.test(data) && checksum !== undefined && /^[a-f0-9]{64}$/u.test(checksum) && extra === undefined, "Invalid join encoding.");
  requireSetup(createHash("sha256").update(data).digest("hex") === checksum, "Join checksum does not match.");
  const decoded = Buffer.from(data, "base64url");
  requireSetup(decoded.toString("base64url") === data, "Invalid join encoding.");
  let raw: unknown;
  try { raw = JSON.parse(decoded.toString("utf8")); } catch { throw new SetupInputError("Invalid join JSON."); }
  const value = setupObject(raw, ["version", "destination"]);
  requireSetup(value.version === 1, "Unsupported join version.");
  return parseSetupDestination(value.destination);
}
export function setupJoinCommand(destination: SetupDestination): string {
  return `cairn setup --join ${encodeSetupJoin(destination)}`;
}
/** A setup run prints the join address at most once, so scrollback holds a single copy. */
export function setupJoinPrinter(print: (line: string) => void): (answers: SetupAnswers) => void {
  let printed = false;
  return (answers) => {
    if (printed) return;
    printed = true;
    // The address ends the line, where people copy it from.
    print(`On each member, run the install script with --join ${new URL(hostSetupDestination(answers).uplinkUrl).host}`);
  };
}
