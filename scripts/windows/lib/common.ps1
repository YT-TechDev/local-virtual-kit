# Shared helpers for scripts/windows. Dot-source this file; loading it changes
# nothing on the machine.
#
# Rules for every script in this directory:
# - Windows PowerShell 5.1 and PowerShell 7 must both parse and run it. Keep it
#   ASCII: 5.1 reads a file without a byte order mark in the ANSI code page.
# - Messages contain repository-relative locations only, never an absolute
#   path, an environment value, or the raw error text of a subprocess.

Set-StrictMode -Version 3.0

# Mirrors CONFIG_DIRS in
# apps/desktop-tauri/src-tauri/src/native_runtime/executable.rs: LVK Studio
# starts the first existing file in this order. The tests compare the two.
$script:LvkBuildConfigDirs = @('', 'Debug', 'Release', 'RelWithDebInfo', 'MinSizeRel')

$script:LvkBuildDir = 'native/tracker-core/build'

# --- Platform and repository -------------------------------------------------

function Test-LvkWindows {
    return [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT
}

function Test-LvkFile {
    param([string]$Path)
    return (-not [string]::IsNullOrEmpty($Path)) -and [IO.File]::Exists($Path)
}

function Join-LvkPath {
    param([string]$Root, [string]$Relative)
    return [IO.Path]::GetFullPath([IO.Path]::Combine($Root, $Relative))
}

# The same markers as LVK Studio: package.json is named local-virtual-kit and
# native/tracker-core exists.
function Test-LvkRepoRoot {
    param([string]$Path)
    if (-not [IO.Directory]::Exists((Join-LvkPath $Path 'native/tracker-core'))) { return $false }
    try {
        $package = [IO.File]::ReadAllText((Join-LvkPath $Path 'package.json')) | ConvertFrom-Json
        return $package.name -ceq 'local-virtual-kit'
    } catch {
        return $false
    }
}

# Derived from the location of this file, never from the caller's directory.
function Get-LvkRepoRoot {
    $root = [IO.Path]::GetFullPath([IO.Path]::Combine($PSScriptRoot, '..', '..', '..'))
    if (-not (Test-LvkRepoRoot $root)) {
        throw 'scripts/windows is not inside a Local Virtual Kit checkout.'
    }
    return $root
}

# --- Version requirements, read from the files that own them ------------------

function Get-LvkFileMatch {
    param([string]$RepoRoot, [string]$Relative, [string]$Pattern)
    $match = [regex]::Match([IO.File]::ReadAllText((Join-LvkPath $RepoRoot $Relative)), $Pattern)
    if (-not $match.Success) {
        throw "Cannot read the expected version requirement from $Relative."
    }
    return $match.Groups[1].Value
}

function Get-LvkRequirements {
    param([string]$RepoRoot)
    $pins = [ordered]@{}
    $requirements = 'apps/desktop-tauri/mediapipe/requirements-windows-py311.txt'
    foreach ($line in [IO.File]::ReadAllLines((Join-LvkPath $RepoRoot $requirements))) {
        if ($line -match '^([A-Za-z0-9._-]+)==([^\s\\]+)') {
            $pins[(ConvertTo-LvkPackageName $Matches[1])] = $Matches[2]
        }
    }
    if (-not $pins.Contains('mediapipe')) {
        throw "Cannot read the MediaPipe pin from $requirements."
    }
    return [pscustomobject]@{
        # Recommended: what CI runs. The repository declares no engines field.
        NodeCiMajor  = [int](Get-LvkFileMatch $RepoRoot '.github/workflows/ci.yml' 'node-version:\s*["'']?(\d+)')
        Pnpm         = Get-LvkFileMatch $RepoRoot 'package.json' '"packageManager"\s*:\s*"pnpm@(\d+\.\d+\.\d+)'
        # Declared minimums.
        Rust         = [version](Get-LvkFileMatch $RepoRoot 'apps/desktop-tauri/src-tauri/Cargo.toml' '(?m)^rust-version\s*=\s*"([\d.]+)"')
        CMake        = [version](Get-LvkFileMatch $RepoRoot 'native/tracker-core/CMakeLists.txt' 'cmake_minimum_required\(VERSION\s+([\d.]+)')
        Requirements = $requirements
        Pins         = $pins
    }
}

# Python's own normalization (PEP 503), so a requirement name can be compared
# with the name of an installed package.
function ConvertTo-LvkPackageName {
    param([string]$Name)
    return ($Name -replace '[-_.]+', '-').ToLowerInvariant()
}

function Get-LvkVersion {
    param([string]$Text)
    if ($Text -match '(\d+\.\d+(?:\.\d+)?)') { return [version]$Matches[1] }
    return $null
}

# --- Processes ----------------------------------------------------------------

# The path of a program on PATH, searched like cmd.exe does, but never in the
# current directory. Unlike Get-Command it cannot return an alias, a function,
# or one of the .ps1 files that npm puts next to its .cmd files.
function Find-LvkTool {
    param([string]$Name)
    $extensions = @('')
    if (Test-LvkWindows) { $extensions = @('.com', '.exe', '.bat', '.cmd') }
    foreach ($entry in ([string]$env:PATH).Split([IO.Path]::PathSeparator)) {
        $directory = $entry.Trim().Trim('"')
        foreach ($extension in $extensions) {
            try {
                $path = [IO.Path]::Combine($directory, "$Name$extension")
                if ([IO.Path]::IsPathRooted($path) -and [IO.File]::Exists($path)) { return $path }
            } catch {
                break # An entry with characters that no path can have.
            }
        }
    }
    return $null
}

# Quotes one argument by the rules of CommandLineToArgvW. Windows PowerShell
# 5.1 has no ProcessStartInfo.ArgumentList and quotes incompletely by itself.
function ConvertTo-LvkArgument {
    param([string]$Value)
    if ($Value -ne '' -and $Value -notmatch '[\s"]') { return $Value }
    $escaped = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
    $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
    return '"' + $escaped + '"'
}

function New-LvkStartInfo {
    param([string]$File, [string[]]$Arguments, [string]$WorkingDirectory, [hashtable]$Environment)
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $File
    $info.Arguments = (@($Arguments | ForEach-Object { ConvertTo-LvkArgument $_ }) -join ' ')
    $info.WorkingDirectory = $WorkingDirectory
    $info.UseShellExecute = $false
    if ($null -ne $Environment) {
        foreach ($name in $Environment.Keys) {
            # A null value removes the variable from the child only.
            if ($null -eq $Environment[$name]) {
                $info.EnvironmentVariables.Remove($name)
            } else {
                $info.EnvironmentVariables[$name] = $Environment[$name]
            }
        }
    }
    return $info
}

# A directory without project files, so that no tool acts on a project's pins
# (pnpm, for one, would download the version that package.json names).
function Get-LvkNeutralDirectory {
    if (Test-LvkWindows) { return [Environment]::SystemDirectory }
    return '/'
}

# Runs a program quietly. ExitCode is null if it did not start or finish.
# PrivateError is its stderr, which can contain local paths: never print it.
function Invoke-LvkCapture {
    param(
        [string]$File,
        [string[]]$Arguments = @(),
        [string]$WorkingDirectory = (Get-LvkNeutralDirectory),
        [hashtable]$Environment = $null,
        [int]$TimeoutSeconds = 60
    )
    $result = [pscustomobject]@{ ExitCode = $null; Output = ''; PrivateError = '' }
    $info = New-LvkStartInfo $File $Arguments $WorkingDirectory $Environment
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $process = $null
    try {
        $process = [Diagnostics.Process]::Start($info)
        $process.StandardInput.Close() # A prompt must fail, not wait.
        $output = $process.StandardOutput.ReadToEndAsync()
        $errors = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
            $process.Kill()
            return $result
        }
        $result.Output = $output.Result
        $result.PrivateError = $errors.Result
        $result.ExitCode = $process.ExitCode
    } catch {
        return $result
    } finally {
        if ($null -ne $process) { $process.Dispose() }
    }
    return $result
}

# Runs a program in the user's console and returns its exit code. With
# -OutputLines its stdout is still shown, and also collected into that list.
function Invoke-LvkVisible {
    param(
        [string]$File,
        [string[]]$Arguments,
        [string]$WorkingDirectory,
        [hashtable]$Environment = $null,
        [Collections.Generic.List[string]]$OutputLines = $null
    )
    $info = New-LvkStartInfo $File $Arguments $WorkingDirectory $Environment
    $info.RedirectStandardOutput = ($null -ne $OutputLines)
    $process = $null
    try {
        $process = [Diagnostics.Process]::Start($info)
        if ($null -ne $OutputLines) {
            while ($null -ne ($line = $process.StandardOutput.ReadLine())) {
                $OutputLines.Add($line)
                Write-Host $line
            }
        }
        $process.WaitForExit()
        return $process.ExitCode
    } catch {
        Write-Host 'The program could not be started.'
        return -1
    } finally {
        if ($null -ne $process) { $process.Dispose() }
    }
}

# An unexpected exception: its type and place, but not its message, which can
# contain a local path.
function Write-LvkUnexpected {
    param($ErrorRecord)
    $where = [IO.Path]::GetFileName([string]$ErrorRecord.InvocationInfo.ScriptName)
    $line = $ErrorRecord.InvocationInfo.ScriptLineNumber
    Write-Host "Unexpected error: $($ErrorRecord.Exception.GetType().Name) at ${where}:$line"
}

# --- Native Core build tree ---------------------------------------------------

function Get-LvkTrackerName {
    if (Test-LvkWindows) { return 'lvk-tracker-core.exe' }
    return 'lvk-tracker-core'
}

function Get-LvkChecksumLibraryName {
    if (Test-LvkWindows) { return 'lvk-fnv1a32.dll' }
    return 'liblvk-fnv1a32.so'
}

function New-LvkTracker {
    param([string]$RepoRoot, [string]$ConfigDir)
    $relative = $script:LvkBuildDir
    if ($ConfigDir -ne '') { $relative = "$relative/$ConfigDir" }
    return [pscustomobject]@{
        ConfigDir       = $ConfigDir
        Relative        = "$relative/$(Get-LvkTrackerName)"
        Path            = Join-LvkPath $RepoRoot "$relative/$(Get-LvkTrackerName)"
        ChecksumLibrary = Join-LvkPath $RepoRoot "$relative/$(Get-LvkChecksumLibraryName)"
    }
}

# The existing executables in LVK Studio's search order. Studio starts the
# first one, whichever was built last.
function Get-LvkTrackers {
    param([string]$RepoRoot)
    $trackers = @($script:LvkBuildConfigDirs | ForEach-Object { New-LvkTracker $RepoRoot $_ })
    return @($trackers | Where-Object { Test-LvkFile $_.Path })
}

# The entries of CMakeCache.txt, or null without a readable cache.
function Read-LvkCMakeCache {
    param([string]$RepoRoot)
    $path = Join-LvkPath $RepoRoot "$($script:LvkBuildDir)/CMakeCache.txt"
    if (-not (Test-LvkFile $path)) { return $null }
    $cache = @{}
    foreach ($line in [IO.File]::ReadAllLines($path)) {
        if ($line -match '^([A-Za-z0-9_]+):[A-Za-z]+=(.*)$') { $cache[$Matches[1]] = $Matches[2] }
    }
    return $cache
}

function Get-LvkCacheValue {
    param([hashtable]$Cache, [string]$Name)
    if ($null -ne $Cache -and $Cache.ContainsKey($Name)) { return [string]$Cache[$Name] }
    return ''
}

# Runs the repository's own exact-configuration check: the executable must
# start with nothing but the Windows directories on PATH and report OpenCV
# camera support. It opens no camera. Returns 'pass' or a fixed category.
function Invoke-LvkAdjacencyCheck {
    param([string]$RepoRoot, [string]$Configuration)
    $node = Find-LvkTool 'node'
    if ($null -eq $node) { return 'node-not-found' }
    $run = Invoke-LvkCapture -File $node -WorkingDirectory $RepoRoot -Arguments @(
        'tools/check-native-dev-runtime-adjacency.mjs', '--config', $Configuration)
    if ($run.ExitCode -eq 0 -and $run.Output -match 'native-dev-runtime-adjacency: PASS') { return 'pass' }
    if ($run.PrivateError -match 'FAIL \(([a-z0-9-]+)\)') { return $Matches[1] }
    return 'not-verified'
}
