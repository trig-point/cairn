import { win32 } from "node:path";
import { nodeConfigWriteOperations, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { forgetReceiptEntries, readReceipt, type ReceiptEntry } from "@cairn/contract/install-receipt";
import { serviceName, userEnvironmentValue, type UserEnvironmentAnswer, type UserEnvironmentChange } from "@cairn/host-service";
import type { ServicePlan } from "./host-install-record.ts";
import { checkInstallReceipt, receiptLocation, recordInstallWrite, type ReceiptSite } from "./install-receipt-writes.ts";

/** Herdr's socket override for CLI calls; set per user so a new shell or task reaches the server (CAI-5773). */
export const HERDR_SOCKET_VARIABLE = "HERDR_SOCKET_PATH";

/** Herdr's config file override; set per user so a new shell's `herdr config` edits the file the server reads (CAI-5775). */
export const HERDR_CONFIG_VARIABLE = "HERDR_CONFIG_PATH";

/** One User-level variable and the value the plan wants; none means Cairn's own value is removed. */
export type PlannedUserVariable = Readonly<{ name: string; planned: string | undefined }>;

/** One User-level environment value; it throws when the value cannot be read or changed as requested. */
export type UserEnvironment = (name: string, change: UserEnvironmentChange) => Promise<UserEnvironmentAnswer>;

/** The real `HKCU\Environment`. Only the CLI entry and the setup install steps pass it, so no test reaches a registry. */
export const windowsUserEnvironment: UserEnvironment = async (name, change) => {
  const answer = await userEnvironmentValue(name, change);
  if ("step" in answer) throw new Error(`${answer.step}: ${answer.message}`);
  return answer;
};

/** Windows environment names and paths compare without case. */
export const sameUserValue = (left: string, right: string): boolean => left.toLowerCase() === right.toLowerCase();

/**
 * The values a Herdr CLI call needs to reach the planned Herdr task's server: its HERDR_SOCKET_PATH (none for a named session)
 * and the config file under its XDG_CONFIG_HOME. Neither off Windows or for an external Herdr.
 */
export function plannedHerdrUserVariables(plans: readonly ServicePlan[], platform: NodeJS.Platform): PlannedUserVariable[] {
  const herdr = platform === "win32"
    ? plans.find((plan) => plan.spec.target.kind === "windows-task" && serviceName(plan.spec.target).endsWith(".herdr")) : undefined;
  const configHome = herdr?.spec.environment.XDG_CONFIG_HOME;
  return [
    { name: HERDR_SOCKET_VARIABLE, planned: herdr?.spec.environment[HERDR_SOCKET_VARIABLE] },
    { name: HERDR_CONFIG_VARIABLE, planned: configHome === undefined ? undefined : win32.join(configHome, "herdr", "config.toml") },
  ];
}

type Reconcile = Readonly<{ site: ReceiptSite; variables: readonly PlannedUserVariable[]; registry: UserEnvironment | undefined; print: (line: string) => void;
  receiptWrites?: ConfigWriteOperations }>;

/**
 * Keeps each User-level variable equal to its planned value. Only a value the receipt records as Cairn's is replaced or removed;
 * any other value is kept and named. A failure prints one line and never fails the install, because the deploy runner stops
 * at a failed install before it starts the tasks again.
 */
export async function reconcileUserVariables({ variables, ...reconcile }: Reconcile): Promise<void> {
  if (reconcile.site.platform !== "win32") return;
  for (const variable of variables) await reconcileUserVariable(variable, reconcile);
}

async function reconcileUserVariable({ name, planned }: PlannedUserVariable,
  { site, registry, print, receiptWrites = nodeConfigWriteOperations }: Omit<Reconcile, "variables">): Promise<void> {
  const action = planned === undefined ? "removed" : "set";
  let step = "read";
  try {
    if (registry === undefined) {
      if (planned !== undefined) print(`${name} not set: this run has no registry access`);
      return;
    }
    const live = (await registry(name, { action: "read" })).value;
    if (live === undefined && planned === undefined) return;
    step = "receipt";
    if (live !== undefined && !(await recordedValues(site, name)).some((value) => sameUserValue(value, live))) {
      print(`${name} kept: Cairn did not set it (${live})`);
      return;
    }
    if (live !== undefined && planned !== undefined && sameUserValue(live, planned)) return;
    await checkInstallReceipt(site);
    // Forgotten before the write: a failed write then leaves a value nobody owns, never an entry claiming an operator's later value.
    await forgetReceiptEntries(site.environment, site.platform, (entry) => entry.kind === "windows-user-env" && sameUserValue(entry.name, name),
      (path, text) => writeConfigFileAtomically(path, text, { replaceExisting: true }, receiptWrites));
    step = "write";
    const answer = await registry(name, planned === undefined ? { action: "delete" } : { action: "set", value: planned });
    // Recorded only once the write read back.
    step = "receipt";
    if (planned !== undefined) await recordInstallWrite(site, { kind: "windows-user-env", name, value: planned }, "created");
    print(planned === undefined ? `Removed ${name}.` : `Set ${name} to ${planned}; new windows see it after Explorer restarts.`);
    if (answer.warning !== undefined) print(`${name}: ${answer.warning}`);
  } catch (error) {
    print(`${name} not ${action}: ${step}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function recordedValues(site: ReceiptSite, name: string): Promise<string[]> {
  const entries = (await readReceipt(receiptLocation(site)))?.entries ?? [];
  return entries.filter((entry): entry is Extract<ReceiptEntry, { kind: "windows-user-env" }> => entry.kind === "windows-user-env"
    && entry.ownership === "created" && sameUserValue(entry.name, name)).map((entry) => entry.value);
}
