import { findGatewayPin, gatewayMoveOpen, gatewayName, gatewayUpdateBlocks, MODEL_GATEWAY_IMAGES, validGatewayMove, validImage, validContainerId, type GatewayMove } from "@cairn/contract/fleet";
import { MODEL_BALANCER_IDS, type ModelBalancerId } from "@cairn/contract/config";

export { gatewayName, gatewayMoveKind, gatewayMoveOpen, openGatewayMove, type GatewayMove, type GatewayMoveAccount, type UpdatableGatewayKind } from "@cairn/contract/fleet";

export const CAIRN_CREATED_LABEL = "cairn.created=1";
/** Its value is the ID of the container that the new one replaces. */
export const GATEWAY_MOVE_LABEL = "cairn.move";
/** The old container's name while the new one has its name. */
export const previousGatewayName = (name: string) => `${name}-previous`;
/** Signs in on the gateway machine, host or member. */
export const GATEWAY_LOGIN_COMMAND = "cairn model-gateway login";

export const GATEWAY_SIGN_IN_COMPLETE = "Gateway sign-in complete.";
export const CODEX_SIGN_IN_OWED = "codex-lb sign-in is not confirmed.";

/** In the last line of an install that asked nobody; setup leaves that line out, because it names its own next step. */
export const ADD_ACCOUNTS_WITH = ". Add accounts with: ";
export const ADD_GEMINI_KEY_WITH = "Add a Gemini key with: ";

export function geminiSettingWarning(label: string, rerunCommand: string): string {
  return `Gemini ${label} could not be confirmed. Run again: ${rerunCommand}`;
}

export function createGeminiSettingWarner(rerunCommand: string, print: (line: string) => void) {
  const warned = new Set<string>();
  return (endLine: () => void) => (label: string): void => {
    if (warned.has(label)) return;
    warned.add(label);
    endLine();
    print(geminiSettingWarning(label, rerunCommand));
  };
}
/** The pause between two asks while the host is still reading the gateway's accounts. */
export const GEMINI_ACCOUNT_POLL_MILLISECONDS = 1_000;

const BALANCER_NAMES: Record<ModelBalancerId, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };
const NOT_CHECKED = ". Not checked: ";

/** Ends an install that left some selected kinds alone, in place of the completion line. */
export function gatewayPartlyCheckedLine(ready: readonly ModelBalancerId[], unchecked: readonly ModelBalancerId[], command: string): string {
  const names = (kinds: readonly ModelBalancerId[]) => kinds.map((kind) => BALANCER_NAMES[kind]).join(", ");
  return `Ready: ${names(ready) || "none"}${NOT_CHECKED}${names(unchecked)}. Check with: ${command}`;
}

const version = (reference: string) => reference.slice(reference.lastIndexOf(":") + 1);

/** The line for a balancer whose image is a pin an earlier release named; nothing for any other image. */
export function earlierGatewayPinLine(kind: ModelBalancerId, image: unknown): string | undefined {
  const pin = findGatewayPin(kind, image);
  const current = MODEL_GATEWAY_IMAGES[kind].reference;
  if (pin === undefined || pin.reference === current) return undefined;
  const line = `${gatewayName(kind)} runs ${version(pin.reference)}; this Cairn has ${version(current)}.`;
  return kind === "claude" ? `${line} Update with: cairn model-gateway update` : line;
}

type ModelGatewayVolumeRecord = Readonly<{
  kind: "volume";
  name: string;
  created: boolean;
}>;

export type ModelGatewayContainerRecord = Readonly<{
  kind: "container";
  name: string;
  image: string;
  volume: string;
  ports: readonly number[];
  containerId?: string;
  created: boolean;
}>;

export type ModelGatewayResourceRecord = ModelGatewayVolumeRecord | ModelGatewayContainerRecord;

/** A gateway this machine handed over: what it recorded, on the Docker it recorded it on. */
export type MovedGateway = Readonly<{ resources: readonly ModelGatewayResourceRecord[]; dockerHost?: string }>;

const sameResource = (one: ModelGatewayResourceRecord, other: ModelGatewayResourceRecord) => one.kind === other.kind && one.name === other.name;

export const resourcesBeyond = (entries: readonly ModelGatewayResourceRecord[], taken: readonly ModelGatewayResourceRecord[]) =>
  entries.filter((entry) => !taken.some((other) => sameResource(entry, other)));

/** Two records of one Docker: the later entries and the rest of the earlier. An entry either calls not Cairn's stays so. */
export function mergedResources(earlier: readonly ModelGatewayResourceRecord[], later: readonly ModelGatewayResourceRecord[]): ModelGatewayResourceRecord[] {
  return [...resourcesBeyond(earlier, later), ...later.map((entry) => earlier.some((other) => sameResource(entry, other) && !other.created) ? { ...entry, created: false } : entry)];
}

export function carryingCreated(entries: readonly ModelGatewayResourceRecord[], earlier: readonly ModelGatewayResourceRecord[]): ModelGatewayResourceRecord[] {
  return entries.map((entry) => {
    const known = earlier.find((other) => sameResource(entry, other));
    return known === undefined ? entry : { ...entry, created: known.created };
  });
}

export type ModelGatewayInstallRecord = Readonly<{
  move?: GatewayMove;
  resources: readonly ModelGatewayResourceRecord[];
  balancers?: readonly ModelBalancerId[];
  /** Kinds whose setup, sign-in included, has started and not finished. Absent when there are none. */
  unfinished?: readonly ModelBalancerId[];
  publicCaPath: string;
  codexOnboarding?: Readonly<{ confirmed: true; containerId: string }>;
  /** The image each missing server container ran, so a new one is made on the same version. It says nothing about ownership. */
  missingImages?: Readonly<Partial<Record<ModelBalancerId, string>>>;
  /** An install was ordered to delete Gemini's container and keys; any later install without Gemini finishes it. */
  removingGemini?: true;
}>;

/** A choice with Gemini ends an earlier removal order; callers clear it with the first save of that choice. */
export function geminiUpdateRefusal(gateway: ModelGatewayInstallRecord | undefined, changesGemini = true): string | undefined {
  return changesGemini && gatewayUpdateBlocks(gateway, "gemini") ? gatewayMoveOpen("gemini").message : undefined;
}

export function cancelGeminiRemoval(record: { modelGateway?: ModelGatewayInstallRecord }): boolean {
  if (record.modelGateway?.removingGemini === undefined) return false;
  const gateway = { ...record.modelGateway };
  delete gateway.removingGemini;
  record.modelGateway = gateway;
  return true;
}

export const resolveInstalledGemini: typeof import("@cairn/host-service/cliproxy-install").resolveInstalledGemini =
  async (...args) => (await import("@cairn/host-service/cliproxy-install")).resolveInstalledGemini(...args);

export function validModelGatewayRecord(value: unknown): value is ModelGatewayInstallRecord {
  if (!isRecord(value) || !Array.isArray(value.resources) || !absolutePath(value.publicCaPath)) return false;
  if (value.unfinished === undefined ? value.resources.length === 0 : !validGatewayBalancers(value.unfinished)) return false;
  if (value.balancers !== undefined && !validGatewayBalancers(value.balancers)) return false;
  if (!validGatewayResources(value.resources)) return false;
  if (!validOptionalFields(value)) return false;
  return value.codexOnboarding === undefined || validCodexOnboarding(value.codexOnboarding, value.resources);
}

export function validGatewayResources(value: unknown): value is ModelGatewayResourceRecord[] {
  if (!Array.isArray(value)) return false;
  const resourceKeys = new Set<string>();
  for (const resource of value as unknown[]) {
    if (!isRecord(resource) || typeof resource.name !== "string" || !validName(resource.name) || typeof resource.created !== "boolean") return false;
    if (resource.kind !== "volume" && resource.kind !== "container") return false;
    const resourceKind = resource.kind;
    const key = `${resourceKind}:${resource.name}`;
    if (resourceKeys.has(key)) return false;
    resourceKeys.add(key);
    if (resourceKind === "volume") continue;
    if (typeof resource.image !== "string" || !validImage(resource.image)
      || typeof resource.volume !== "string" || !validName(resource.volume) || !Array.isArray(resource.ports)
      || !resource.ports.every(validPort)
      || resource.containerId !== undefined && (typeof resource.containerId !== "string" || !validContainerId(resource.containerId))) return false;
  }
  return true;
}

function validOptionalFields({ move, missingImages, removingGemini }: Record<string, unknown>): boolean {
  return (removingGemini === undefined || removingGemini === true) && (move === undefined || validGatewayMove(move)) && (missingImages === undefined || validMissingImages(missingImages));
}

// No known-pin check: one unlisted version must not make the whole record unreadable.
function validMissingImages(value: unknown): boolean {
  return isRecord(value) && Object.entries(value).every(([kind, image]) =>
    MODEL_BALANCER_IDS.some((allowed) => allowed === kind) && typeof image === "string" && validImage(image));
}

function validCodexOnboarding(onboarding: unknown, resources: readonly unknown[]): boolean {
  if (!isRecord(onboarding) || Object.keys(onboarding).length !== 2 || onboarding.confirmed !== true
    || typeof onboarding.containerId !== "string" || !validContainerId(onboarding.containerId)) return false;
  return resources.some((resource: unknown) => isRecord(resource) && resource.kind === "container"
    && findGatewayPin("codex", resource.image) !== undefined && resource.containerId === onboarding.containerId);
}

function validGatewayBalancers(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && new Set(value).size === value.length
    && value.every((kind: unknown) => MODEL_BALANCER_IDS.some(allowed => allowed === kind));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validName(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(value);
}

function validPort(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65535;
}

function absolutePath(value: unknown): value is string {
  return typeof value === "string" && (value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value));
}
