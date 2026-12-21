import { REPOSITORY } from "../scripts/archive-names.mts";

export const installRepositoryVariable = "CAIRN_INSTALL_REPOSITORY";
export const installWorkflowDirectoryVariable = "CAIRN_INSTALL_WORKFLOW_DIR";
// The owner/name rule bootstrapDownloads applies in scripts/build-archive.mts; importing that module would load the TypeScript compiler.
const ownerName = /^[a-z\d]+(?:-[a-z\d]+)*\/(?!\.{1,2}$)[a-z\d_.-]+$/iu;
const repositoryRelativePath = /^[\w.-]+(?:\/[\w.-]+)*$/u;

// A workflow expression renders a missing variable as "", so an empty value counts as unset.
const setting = (environment: NodeJS.ProcessEnv, name: string) => environment[name] || undefined;

/** The `owner/name` repository whose Install workflows the tooling reads and dispatches. */
export function installRepository(environment: NodeJS.ProcessEnv = process.env): string {
  const repository = setting(environment, installRepositoryVariable);
  if (repository === undefined) return REPOSITORY;
  if (!ownerName.test(repository)) throw new Error(`${installRepositoryVariable} must be owner/name`);
  return repository;
}

/**
 * The directory holding the Install workflows, relative to the repository root and the working directory.
 * GitHub reports a run's workflow by this path, so it is never absolute and never steps outside the repository.
 */
export function installWorkflowDirectory(environment: NodeJS.ProcessEnv = process.env): string {
  const directory = setting(environment, installWorkflowDirectoryVariable);
  if (directory === undefined) return ".github/workflows";
  if (!repositoryRelativePath.test(directory) || directory.split("/").some(segment => segment === "." || segment === ".."))
    throw new Error(`${installWorkflowDirectoryVariable} must be a path inside the repository`);
  return directory;
}
