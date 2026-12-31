import { runHostInstall as productionHostInstall } from "../../src/install-host.ts";
import { runInstall as productionInstall } from "../../src/install.ts";
import { runMemberInstall as productionMemberInstall } from "../../src/install-member.ts";
import { runUninstallCommand as productionUninstall } from "../../src/uninstall.ts";
import { requireIsolatedInstallHome } from "./installation-home-guard.mts";
import type { GitGlobalConfig, UserPath } from "../../src/uninstall-bootstrap.ts";
import { installPhases } from "../../src/install-progress.ts";

export * from "../../src/install.ts";
export type { HostInstallRequest } from "../../src/install-host.ts";
export { memberAdmitLine } from "../../src/install-member.ts";

export function runInstall(...argumentsList: Parameters<typeof productionInstall>) {
  requireIsolatedInstallHome(argumentsList[1].environment);
  return productionInstall(...argumentsList);
}

export function runMemberInstall(...argumentsList: Parameters<typeof productionMemberInstall>) {
  requireIsolatedInstallHome(argumentsList[1].environment);
  return productionMemberInstall(...argumentsList);
}

/** Stands in for the machine's own Windows user Path, which a test must never read or change. */
export const EMPTY_USER_PATH: UserPath = { entriesInside: () => Promise.resolve([]) };

export const EMPTY_GIT_CONFIG: GitGlobalConfig = { checkEditable: () => Promise.resolve(), read: () => Promise.resolve([]), replace: () => Promise.reject(new Error("unexpected Git write")) };

type TestUninstallContext = Omit<Parameters<typeof productionUninstall>[1], "git" | "userPath"> & Partial<Pick<Parameters<typeof productionUninstall>[1], "git" | "userPath">>;

export function runUninstallCommand(argumentsList: Parameters<typeof productionUninstall>[0], context: TestUninstallContext) {
  requireIsolatedInstallHome(context.environment);
  const phases = process.argv[1]?.endsWith("uninstall-gateway.test.mts") ? installPhases("UNINSTALL_PHASE", console.error) : context.phases;
  // A member fixture names the real default uplink port, so no test dials it unless it passes its own probe.
  return productionUninstall(argumentsList, { git: EMPTY_GIT_CONFIG, userPath: EMPTY_USER_PATH,
    admission: () => Promise.resolve({ kind: "unconfirmed", reason: "timeout" }), ...context, phases }).finally(() => phases?.end("end"));
}

export function runHostInstall(...argumentsList: Parameters<typeof productionHostInstall>) {
  requireIsolatedInstallHome(argumentsList[1].environment);
  return productionHostInstall(...argumentsList);
}
