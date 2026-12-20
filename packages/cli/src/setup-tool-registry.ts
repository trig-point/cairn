// No imports: scripts/bootstrap-checkout.mts loads this file from a ZIP without node_modules, so it cannot reach @cairn/host-service. A cli test pins this copy to WINDOWS_ADD_TYPE_PRELUDE.
const ADD_TYPE_RETRY = `# Retry a vanished CodeDOM output once without hiding other compilation failures.
function Add-CairnType([string]$TypeDefinition) {
  for ($attempt = 1; $attempt -le 2; $attempt++) {
    try { Add-Type -TypeDefinition $TypeDefinition -ErrorAction Stop; return }
    catch {
      $missing = $_.Exception
      while ($null -ne $missing -and $missing -isnot [IO.FileNotFoundException]) { $missing = $missing.InnerException }
      if ($null -eq $missing -or [IO.Path]::GetExtension($missing.FileName) -ine '.dll' -or
          [IO.Path]::GetDirectoryName($missing.FileName).TrimEnd([IO.Path]::DirectorySeparatorChar) -ine [IO.Path]::GetTempPath().TrimEnd([IO.Path]::DirectorySeparatorChar)) { throw }
      if ($attempt -eq 2) { throw "Add-Type compilation DLL was missing after one retry: $($missing.FileName)" }
    }
  }
}
`;
export const TOOL_ENVIRONMENT_BROADCAST_SOURCE = `${ADD_TYPE_RETRY}Add-CairnType -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class CairnSetupEnvironment { [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr parameter, string value, uint flags, uint timeout, out UIntPtr result); }'; $result=[UIntPtr]::Zero; $sent=[CairnSetupEnvironment]::SendMessageTimeout([IntPtr]0xffff,0x001a,[UIntPtr]::Zero,'Environment',2,5000,[ref]$result); if ($sent -eq [IntPtr]::Zero) { throw 'Environment update could not be announced' }`;
