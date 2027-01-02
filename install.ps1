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
$initialTokenOwner = $env:CAIRN_TOKEN_OWNER_USER
$changedTokenOwner = $false
try {
    # Set elevated token default owner to the user so installer and child files stay user-owned.
    if ((New-Object Security.Principal.WindowsPrincipal($identity)).IsInRole('S-1-5-32-544')) {
        if (-not ('CairnTokenOwner' -as [type])) {
            Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class CairnTokenOwner {
    const uint ProcessQueryLimitedInformation = 0x1000;
    const uint TokenQueryAdjustDefault = 0x0088;
    const uint TokenUser = 1;
    const uint TokenOwner = 4;
    const int ErrorInsufficientBuffer = 122;
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, uint infoClass, IntPtr info, uint length, out uint needed);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, uint infoClass, ref IntPtr info, uint length);
    public static void UseCurrentUser(int pid) {
        IntPtr process = pid == 0 ? GetCurrentProcess() : OpenProcess(ProcessQueryLimitedInformation, false, pid);
        if (process == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        IntPtr token = IntPtr.Zero;
        IntPtr userBuffer = IntPtr.Zero;
        try {
            if (!OpenProcessToken(process, TokenQueryAdjustDefault, out token)) throw new Win32Exception(Marshal.GetLastWin32Error());
            uint needed = 0;
            GetTokenInformation(token, TokenUser, IntPtr.Zero, 0u, out needed);
            int firstError = Marshal.GetLastWin32Error();
            if (needed == 0 || firstError != ErrorInsufficientBuffer) throw new Win32Exception(firstError);
            userBuffer = Marshal.AllocHGlobal((int)needed);
            uint actual = 0;
            if (!GetTokenInformation(token, TokenUser, userBuffer, needed, out actual)) throw new Win32Exception(Marshal.GetLastWin32Error());
            IntPtr userSid = Marshal.ReadIntPtr(userBuffer);
            if (!SetTokenInformation(token, TokenOwner, ref userSid, (uint)IntPtr.Size)) throw new Win32Exception(Marshal.GetLastWin32Error());
        } finally {
            if (userBuffer != IntPtr.Zero) Marshal.FreeHGlobal(userBuffer);
            if (token != IntPtr.Zero) CloseHandle(token);
            if (pid != 0) CloseHandle(process);
        }
    }
}
'@
        }
        [CairnTokenOwner]::UseCurrentUser(0)
        $env:CAIRN_TOKEN_OWNER_USER = '1'
        $changedTokenOwner = $true
    }
} finally {
    $identity.Dispose()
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
    if ((Test-Path Variable:changedTokenOwner) -and $changedTokenOwner) {
        if ($null -eq $initialTokenOwner) { Remove-Item -LiteralPath Env:CAIRN_TOKEN_OWNER_USER -ErrorAction SilentlyContinue }
        else { $env:CAIRN_TOKEN_OWNER_USER = $initialTokenOwner }
    }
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
