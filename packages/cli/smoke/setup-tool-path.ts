import { quotePowerShell, runToolPowerShell } from "../src/setup-tool-platform.ts";
import { TOOL_ENVIRONMENT_BROADCAST_SOURCE } from "../src/setup-tool-registry.ts";
import type { SetupToolContext } from "../src/setup-tool-spec.ts";

export interface UserPathSnapshot { exists: boolean; value: string; kind: string }

export async function snapshotUserPath(context: SetupToolContext): Promise<UserPathSnapshot> {
  return JSON.parse(await runToolPowerShell(context, "$key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment'); $exists=$null -ne $key -and $key.GetValueNames() -contains 'Path'; $value=''; $kind='String'; if ($exists) { $value=$key.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $kind=$key.GetValueKind('Path').ToString() }; if ($null -ne $key) { $key.Close() }; @{exists=$exists;value=$value;kind=$kind} | ConvertTo-Json -Compress")) as UserPathSnapshot;
}

export async function restoreUserPath(context: SetupToolContext, snapshot: UserPathSnapshot): Promise<void> {
  if (!["String", "ExpandString"].includes(snapshot.kind)) throw new Error("Unexpected user PATH registry kind");
  const restore = snapshot.exists ? `$registry.SetValue('Path',${quotePowerShell(snapshot.value)},[Microsoft.Win32.RegistryValueKind]::${snapshot.kind})` : "$registry.DeleteValue('Path',$false)";
  await runToolPowerShell(context, `$registry=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment'); try { ${restore} } finally { $registry.Close() }; ${TOOL_ENVIRONMENT_BROADCAST_SOURCE}`);
}
