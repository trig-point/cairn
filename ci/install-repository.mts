import { fileURLToPath } from "node:url";
import { INSTALL_REPOSITORY, isRepositoryName } from "../scripts/archive-names.mts";

const installRepositoryVariable = "CAIRN_INSTALL_REPOSITORY";
const installWorkflowDirectoryVariable = "CAIRN_INSTALL_WORKFLOW_DIR";
const installRoutesVariable = "CAIRN_INSTALL_ROUTES";

// A workflow expression renders a missing variable as "", so an empty value counts as unset.
const setting = (environment: NodeJS.ProcessEnv, name: string) => environment[name] || undefined;

/** The `owner/name` repository Install runs are dispatched in and read from; the build itself always comes from REPOSITORY. */
export function installRepository(environment: NodeJS.ProcessEnv = process.env): string {
  const repository = setting(environment, installRepositoryVariable);
  if (repository === undefined) return INSTALL_REPOSITORY;
  if (!isRepositoryName(repository)) throw new Error(`${installRepositoryVariable} must be owner/name`);
  return repository;
}

/** The local directory Install workflow files are read from. Paths GitHub reports stay under .github/workflows. */
export function installWorkflowDirectory(environment: NodeJS.ProcessEnv = process.env): string {
  return configuredWorkflowDirectory(environment) ?? ".github/workflows";
}

/** The Install workflow directory only when one is configured; unset means this checkout's own workflows. */
export function configuredWorkflowDirectory(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  return setting(environment, installWorkflowDirectoryVariable);
}

/** The local routes file the Install route guard checks; by default the one beside this module. */
export function installRoutesFile(environment: NodeJS.ProcessEnv = process.env): string {
  return setting(environment, installRoutesVariable) ?? fileURLToPath(new URL("./install-route-jobs.yml", import.meta.url));
}
