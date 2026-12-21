import { REPOSITORY, isRepositoryName } from "../scripts/archive-names.mts";

const installRepositoryVariable = "CAIRN_INSTALL_REPOSITORY";
const installWorkflowDirectoryVariable = "CAIRN_INSTALL_WORKFLOW_DIR";

// A workflow expression renders a missing variable as "", so an empty value counts as unset.
const setting = (environment: NodeJS.ProcessEnv, name: string) => environment[name] || undefined;

/** The `owner/name` repository Install runs are dispatched in and read from; the build itself always comes from REPOSITORY. */
export function installRepository(environment: NodeJS.ProcessEnv = process.env): string {
  const repository = setting(environment, installRepositoryVariable);
  if (repository === undefined) return REPOSITORY;
  if (!isRepositoryName(repository)) throw new Error(`${installRepositoryVariable} must be owner/name`);
  return repository;
}

/** The local directory Install workflow files are read from. Paths GitHub reports stay under .github/workflows. */
export function installWorkflowDirectory(environment: NodeJS.ProcessEnv = process.env): string {
  return setting(environment, installWorkflowDirectoryVariable) ?? ".github/workflows";
}
