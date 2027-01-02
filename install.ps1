param([switch]$KeepWindowOpen)
$result = 130
$callerModulePath = [Environment]::GetEnvironmentVariable('PSModulePath', 'Process')
try {
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
# PowerShell 7 hands its module folders down; Windows PowerShell has to look in its own first.
$env:PSModulePath = if ($null -eq $callerModulePath) { "$PSHOME\Modules" } else { "$PSHOME\Modules;$callerModulePath" }
# Keep redirected timing lines for the nightly; terminal runs record the same lines in the named file.
$timed = [Console]::IsOutputRedirected
$stageStart = (Get-Process -Id $PID).StartTime.ToUniversalTime()
function Initialize-BootstrapLog([string]$root) {
    $folder = Join-Path $root 'logs'
    $env:CAIRN_BOOTSTRAP_LOGS_FOUND = if (Get-Item -LiteralPath $folder -Force -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }
    [IO.Directory]::CreateDirectory($folder) | Out-Null
    $env:CAIRN_BOOTSTRAP_LOG = Join-Path $folder ('bootstrap-' + [Guid]::NewGuid().ToString('N') + '.log')
    [IO.File]::WriteAllText($env:CAIRN_BOOTSTRAP_LOG, '')
    [Console]::Out.WriteLine("Bootstrap log: $env:CAIRN_BOOTSTRAP_LOG")
}
function Write-StageTiming([string]$name) {
    $now = [DateTime]::UtcNow
    $milliseconds = [int][Math]::Round(($now - $script:stageStart).TotalMilliseconds)
    $line = "[timing] $($script:stageStart.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')) exit=0 ms=$milliseconds install.ps1 $name"
    [IO.File]::AppendAllText($env:CAIRN_BOOTSTRAP_LOG, "$line`n")
    if ($script:timed) {
        [Console]::Out.WriteLine($line)
    }
    $script:stageStart = $now
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Open a normal PowerShell window and rerun.'
}
if (-not [IO.Path]::IsPathRooted($env:LOCALAPPDATA)) { throw 'LOCALAPPDATA must be absolute.' }
$entry = Join-Path $PSScriptRoot 'scripts\bootstrap-tools.mts'
if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw 'Extract the whole Cairn ZIP first.' }
$cpu = $env:PROCESSOR_ARCHITECTURE
if ($env:PROCESSOR_ARCHITEW6432) { $cpu = $env:PROCESSOR_ARCHITEW6432 }
switch ($cpu) {
    'AMD64' { $arch = 'x64'; $checksum = 'cbc74b5e0982c9dbb41525fd8fb5dcd32fbee237863f7829072f4639a1ce5f20' }
    'ARM64' { $arch = 'arm64'; $checksum = 'a8b8cd79cbbb3062435f449591d98dd63730bbbf30ce2d7cc3a6376c236cb111' }
    default { throw 'This Windows CPU is unsupported.' }
}
$tools = Join-Path $env:LOCALAPPDATA 'Cairn\tools'
$nodeDir = Join-Path $tools 'node-v22.23.4'
# The bootstrap records whether these were here first; by the time Node runs, this script has made both. Get-Item
# also sees a link whose target is gone, as install.sh's -L does.
$rootFound = if (Get-Item -LiteralPath (Split-Path -Parent $tools) -Force -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }
$toolsFound = if (Get-Item -LiteralPath $tools -Force -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }
[IO.Directory]::CreateDirectory($tools) | Out-Null
$lockPath = Join-Path $tools 'bootstrap.lock'
$lock = New-Object IO.FileStream($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite,
    [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
$stage = $null
$initialPath = $env:PATH
# PowerShell 5.1 progress drawing slows the Node download and unpack by minutes. Expand-Archive is a module
# function, which reads only the global preference, so set it there and restore it with PATH below.
$callerProgress = $global:ProgressPreference
$global:ProgressPreference = 'SilentlyContinue'
try {
    Initialize-BootstrapLog (Split-Path -Parent $tools)
    Write-StageTiming 'start'
    if (-not (Test-Path -LiteralPath $nodeDir)) {
        $stage = Join-Path $tools ('.node-' + [Guid]::NewGuid().ToString('N'))
        [IO.Directory]::CreateDirectory($stage) | Out-Null
        $archive = "node-v22.23.4-win-$arch.zip"
        $download = Join-Path $stage $archive
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest "https://nodejs.org/dist/v22.23.4/$archive" -UseBasicParsing -TimeoutSec 300 -OutFile $download
        Write-StageTiming 'node-download'
        if ((Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash.ToLowerInvariant() -ne $checksum) {
            throw 'Node archive checksum failed.'
        }
        Expand-Archive -LiteralPath $download -DestinationPath $stage
        $unpacked = Join-Path $stage "node-v22.23.4-win-$arch"
        $version = & (Join-Path $unpacked 'node.exe') --version
        if ($LASTEXITCODE -ne 0 -or $version -ne 'v22.23.4') { throw 'Node archive version failed.' }
        [IO.Directory]::Move($unpacked, $nodeDir)
        Write-StageTiming 'node-unpack'
    }
    if ((Get-Item -LiteralPath $nodeDir).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Conflicting Node folder: $nodeDir"
    }
    $node = Join-Path $nodeDir 'node.exe'
    $version = & $node --version
    if ($LASTEXITCODE -ne 0 -or $version -ne 'v22.23.4') { throw "Wrong Node version in $nodeDir" }
    $env:PATH = "$nodeDir;$env:PATH"
    $env:CAIRN_BOOTSTRAP_ROOT_FOUND = $rootFound
    $env:CAIRN_BOOTSTRAP_TOOLS_FOUND = $toolsFound
    Write-StageTiming 'node-check'
    & $node $entry @args
    $childResult = $LASTEXITCODE
} finally {
    $env:PATH = $initialPath
    $global:ProgressPreference = $callerProgress
    Remove-Item -LiteralPath Env:CAIRN_BOOTSTRAP_ROOT_FOUND, Env:CAIRN_BOOTSTRAP_TOOLS_FOUND, Env:CAIRN_BOOTSTRAP_LOG, Env:CAIRN_BOOTSTRAP_LOGS_FOUND -ErrorAction SilentlyContinue
    if ($stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
    $lock.Dispose()
}
$result = $childResult
} catch {
    if (-not $KeepWindowOpen) { throw }
    [Console]::Error.WriteLine($_.ToString())
    $result = 1
} finally {
    [Environment]::SetEnvironmentVariable('PSModulePath', $callerModulePath, 'Process')
    if ($KeepWindowOpen) {
        try {
            if (-not [Console]::IsInputRedirected) {
                # A stopped pipeline still runs finally, but cannot print through cmdlets.
                [Console]::TreatControlCAsInput = $true
                [Console]::WriteLine('Press any key to close')
                [void][Console]::ReadKey($true)
            }
        } catch {
            [Console]::Error.WriteLine("Could not wait for a key: $($_.Exception.Message)")
        } finally {
            exit $result
        }
    }
}
exit $result
