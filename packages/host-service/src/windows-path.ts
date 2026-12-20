export const MANAGED_HERDR_RELEASE = "0.9.5";
export const MANAGED_HERDR_DIRECTORY = `herdr-${MANAGED_HERDR_RELEASE}`;

export function windowsPathRefreshSource(preferManagedHerdr = false): string {
  const userPath = "[Environment]::GetEnvironmentVariable('Path','User')";
  const inheritedPaths = "$env:Path,[Environment]::GetEnvironmentVariable('Path','Machine')";
  const managedHerdr = preferManagedHerdr ? `
$cairnPathEntryValue = {
  param([string]$entry)
  [Environment]::ExpandEnvironmentVariables($entry).Trim().Trim('"').Trim().Replace('/', '\\').TrimEnd([char]'\\')
}
$cairnUserPath = ${userPath}
$cairnManagedHerdr = if ($env:LOCALAPPDATA) {
  [IO.Path]::Combine($env:LOCALAPPDATA, 'Cairn', 'tools', '${MANAGED_HERDR_DIRECTORY}')
}
$cairnManagedKey = & $cairnPathEntryValue $cairnManagedHerdr
$cairnExposedHerdr = if ($cairnManagedHerdr) {
  $userEntries = @($cairnUserPath -split ';' | ForEach-Object { & $cairnPathEntryValue $_ })
  if ($userEntries -contains $cairnManagedKey -and (Test-Path -LiteralPath (Join-Path $cairnManagedHerdr 'herdr.exe') -PathType Leaf)) { $cairnManagedHerdr }
}
` : "";
  const pathSources = preferManagedHerdr ? `$cairnExposedHerdr,${inheritedPaths},$cairnUserPath` : `${inheritedPaths},${userPath}`;
  const omitUnexposed = preferManagedHerdr
    ? "if (!$cairnExposedHerdr -and $cairnPathKey -eq $cairnManagedKey) { return }\n  "
    : "";
  return `${managedHerdr}$cairnPathSeen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$env:Path = (@(${pathSources}) | ForEach-Object { $_ -split ';' } | ForEach-Object {
  $cairnPathEntry = [Environment]::ExpandEnvironmentVariables([string]$_).Trim()
  if ($cairnPathEntry.Length -ge 2 -and $cairnPathEntry[0] -eq '"' -and $cairnPathEntry[$cairnPathEntry.Length - 1] -eq '"') {
    $cairnPathEntry = $cairnPathEntry.Substring(1, $cairnPathEntry.Length - 2).Trim()
  }
  $cairnPathKey = $cairnPathEntry.Replace('/', '\\').TrimEnd([char]'\\')
  if ($cairnPathKey -match '^[A-Za-z]:$' -and $cairnPathEntry.Length -gt 2) { $cairnPathKey += '\\' }
  ${omitUnexposed}if ($cairnPathEntry.Length -gt 0 -and $cairnPathSeen.Add($cairnPathKey)) { $cairnPathEntry }
}) -join ';'
`;
}

const DRIVE_PATH = /^[A-Za-z]:\\/u;

export function isWindowsDrivePath(path: string): boolean {
  return DRIVE_PATH.test(path);
}
