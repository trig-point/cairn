import { quote, runScript } from "@cairn/host-service";

/** The Users group, a foreign account present on every Windows test machine. */
export const USERS_SID = "S-1-5-32-545";

/** Runs icacls through the host's PowerShell runner, so a failed change fails the test instead of passing silently. */
export async function icacls(path: string, ...argumentList: string[]): Promise<void> {
  const outcome = await runScript(undefined, "test-icacls", `$output = & icacls.exe ${[path, ...argumentList].map(quote).join(" ")} 2>&1 | Out-String
if ($LASTEXITCODE -ne 0) { Emit @{ status = 'failed'; step = 'icacls'; message = $output }; exit 1 }
Emit @{ status = 'done' }`);
  if ("failure" in outcome) throw new Error(`icacls ${argumentList.join(" ")} ${path}: ${outcome.failure.message}`);
}
