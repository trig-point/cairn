import { GITHUB_APPS_VAULT_DIRECTORY, GITHUB_WORKFLOW_PUSH_VAULT_DIRECTORY } from "./github-app.ts";

export const GITHUB_ACCESS_VAULT_DIRECTORY = "github-access";
export const LINEAR_CONNECTIONS_VAULT_DIRECTORY = "linear-connections";
export const LINEAR_WEBHOOKS_VAULT_DIRECTORY = "linear-webhooks";

/** Every folder under the host's state folder that a credential vault uses. Uninstall removes each one. */
export const VAULT_DIRECTORIES = [GITHUB_ACCESS_VAULT_DIRECTORY, LINEAR_CONNECTIONS_VAULT_DIRECTORY, LINEAR_WEBHOOKS_VAULT_DIRECTORY,
  GITHUB_APPS_VAULT_DIRECTORY, GITHUB_WORKFLOW_PUSH_VAULT_DIRECTORY] as const;
