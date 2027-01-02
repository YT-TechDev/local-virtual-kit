# Prerequisite checks shared by doctor.ps1 and setup.ps1. Dot-source
# common.ps1 first. Every check here is offline and reads only: it never
# installs, downloads, writes, or opens a camera, and it avoids programs that
# would do so by themselves (rustup proxies, Corepack, version managers).

$script:LvkWorkflows = @('Simulation', 'NativeDummy', 'Camera', 'UpperBody')

# Not declared anywhere in the repository, so tied to the pnpm version it was
# read from (engines.node of that release) and ignored for any other one.
$script:LvkPnpmNodeMinimum = @{ Pnpm = '11.29.2'; Node = [version]'22.13' }

# Mirrors of source constants; the tests compare them with their source.
# The highest Node.js 22 release in the engines.node of the locked packages, now
# of hashery and hookified, which ESLint uses. pnpm itself accepts an older one.
$script:LvkWorkspaceNodeMinimum = [version]'22.18.0' # pnpm-lock.yaml
$script:LvkPythonSeries = '3.11'        # mediapipe_package.rs
$script:LvkUpperBodyMinimumBuild = 26200 # windows_multi_region_prerequisite.h
$script:LvkPythonVariable = 'LVK_MEDIAPIPE_SMOKE_PYTHON'          # camera.rs
$script:LvkFaceModelVariable = 'LVK_MEDIAPIPE_MODEL_ASSET_PATH'
$script:LvkPoseModelVariable = 'LVK_MEDIAPIPE_POSE_MODEL_ASSET_PATH'
$script:LvkUpperBodyVariable = 'LVK_DEV_UPPER_BODY_TRACKING'

# Status: PASS, WARN, FAIL (needed for the selected workflow), SKIP, UNKNOWN.
# Stage tells setup.ps1 who can fix it: Tool, Workspace, Python, or Manual.
# Missing means absent, as opposed to present but unsuitable: setup.ps1 never
# replaces something that exists.
function New-LvkCheck {
    param([string]$Id, [string]$Name, [string]$Status, [string]$Detail, [string]$Fix = '',
        [string]$Stage = 'Tool', [switch]$Missing)
    return [pscustomobject]@{
        Id = $Id; Name = $Name; Status = $Status; Detail = $Detail; Fix = $Fix
        Stage = $Stage; Missing = [bool]$Missing
    }
}

# --- Windows probes (replaced by the tests) -----------------------------------

function Get-LvkRegistryValue {
    param([string]$Key, [string]$Name)
    try {
        return (Get-ItemProperty -LiteralPath "Registry::$Key" -Name $Name -ErrorAction Stop).$Name
    } catch {
        return $null
    }
}

function Get-LvkPlatform {
    if (-not (Test-LvkWindows)) { return $null }
    $machine = 'HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Session Manager\Environment'
    return [pscustomobject]@{
        # Of the machine: an emulated process sees another value in its own
        # environment.
        Architecture = [string](Get-LvkRegistryValue $machine 'PROCESSOR_ARCHITECTURE')
        Build        = [Environment]::OSVersion.Version.Build
        Edition      = [string](Get-LvkRegistryValue 'HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion' 'InstallationType')
        Is64BitShell = [Environment]::Is64BitProcess
    }
}

# Visual Studio's own locator, which comes with every installation since 2017.
# Installed: any Visual Studio product. Version: one with the x64 C++ tools.
function Get-LvkVisualStudio {
    $result = [pscustomobject]@{ Installed = $false; Version = $null }
    if (-not (Test-LvkWindows)) { return $result }
    $programs = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFilesX86)
    $locator = [IO.Path]::Combine($programs, 'Microsoft Visual Studio\Installer\vswhere.exe')
    if (-not (Test-LvkFile $locator)) { return $result }
    $any = @('-products', '*', '-latest', '-property', 'installationVersion')
    $result.Installed = $null -ne (Get-LvkVersion (Invoke-LvkCapture $locator $any).Output)
    $tools = $any + @('-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64')
    $result.Version = Get-LvkVersion (Invoke-LvkCapture $locator $tools).Output
    return $result
}

function Get-LvkWindowsSdkVersion {
    $keys = @('HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Microsoft\Windows Kits\Installed Roots',
        'HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows Kits\Installed Roots')
    foreach ($key in $keys) {
        $root = [string](Get-LvkRegistryValue $key 'KitsRoot10')
        if ($root -eq '') { continue }
        $libraries = [IO.Path]::Combine($root, 'Lib')
        if (-not [IO.Directory]::Exists($libraries)) { continue }
        $versions = @([IO.Directory]::GetDirectories($libraries) |
                Where-Object { [IO.Path]::GetFileName($_) -match '^10(\.\d+){3}$' } |
                Where-Object { Test-LvkFile ([IO.Path]::Combine($_, 'um\x64\kernel32.lib')) } |
                ForEach-Object { [version][IO.Path]::GetFileName($_) } | Sort-Object -Descending)
        if ($versions.Count -gt 0) { return $versions[0] }
    }
    return $null
}

# The registry locations that Microsoft documents for detecting the runtime.
function Get-LvkWebView2Version {
    $client = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    foreach ($root in @('HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node', 'HKEY_LOCAL_MACHINE\SOFTWARE',
            'HKEY_CURRENT_USER\Software')) {
        $version = Get-LvkVersion ([string](Get-LvkRegistryValue "$root\$client" 'pv'))
        if ($null -ne $version -and $version.Major -gt 0) { return $version }
    }
    return $null
}

# A regular Python installation as registered under PEP 514. Neither "py" nor
# "python" is run: both can install a version or open the Store.
function Get-LvkBasePython {
    foreach ($root in @('HKEY_CURRENT_USER\Software', 'HKEY_LOCAL_MACHINE\SOFTWARE')) {
        $key = "$root\Python\PythonCore\$($script:LvkPythonSeries)\InstallPath"
        $path = [string](Get-LvkRegistryValue $key 'ExecutablePath')
        if (Test-LvkFile $path) { return $path }
    }
    return $null
}

function Get-LvkSetting {
    param([string]$Name)
    return ([string][Environment]::GetEnvironmentVariable($Name)).Trim()
}

# --- Checks -------------------------------------------------------------------

function Test-LvkPlatformCheck {
    param([string]$Workflow)
    $target = 'Windows 11 x64'
    $platform = Get-LvkPlatform
    if ($null -eq $platform) {
        return New-LvkCheck 'platform' 'Windows' 'FAIL' 'not Windows' "These scripts support $target." -Stage 'Manual'
    }
    $detail = "build $($platform.Build), $($platform.Architecture), $($platform.Edition)"
    if (-not $platform.Is64BitShell) {
        return New-LvkCheck 'platform' 'Windows' 'WARN' "$detail; this is a 32-bit PowerShell" `
            'Run the script in 64-bit PowerShell; other results can be wrong here.' -Stage 'Manual'
    }
    $isClient11 = $platform.Architecture -eq 'AMD64' -and $platform.Edition -eq 'Client' -and $platform.Build -ge 22000
    if ($Workflow -eq 'UpperBody' -and -not ($isClient11 -and $platform.Build -ge $script:LvkUpperBodyMinimumBuild)) {
        return New-LvkCheck 'platform' 'Windows' 'FAIL' $detail `
            "Native Core runs upper-body tracking on x64 Windows 11 workstations from build $($script:LvkUpperBodyMinimumBuild) only." -Stage 'Manual'
    }
    if (-not $isClient11) {
        return New-LvkCheck 'platform' 'Windows' 'WARN' $detail "The supported development target is $target." -Stage 'Manual'
    }
    return New-LvkCheck 'platform' 'Windows' 'PASS' $detail -Stage 'Manual'
}

# Programs below these directories are shims of version managers, which can
# download the version they stand for when they are run.
function Test-LvkVersionManagerShim {
    param([string]$Path)
    return $Path -match '[\\/]\.?(volta|mise|proto|asdf|vfox)[\\/]'
}

function Get-LvkToolVersion {
    param([string]$Path)
    $run = Invoke-LvkCapture $Path @('--version')
    if ($run.ExitCode -ne 0) { return $null }
    return Get-LvkVersion $run.Output
}

function Test-LvkGit {
    $fix = 'Install Git for Windows: https://git-scm.com/download/win'
    $git = Find-LvkTool 'git'
    if ($null -eq $git) { return New-LvkCheck 'git' 'Git' 'WARN' 'not found; a source archive builds without it' $fix -Missing }
    $version = Get-LvkToolVersion $git
    if ($null -eq $version) { return New-LvkCheck 'git' 'Git' 'UNKNOWN' 'found, but its version is not readable' 'Run: git --version' }
    return New-LvkCheck 'git' 'Git' 'PASS' "$version"
}

function Test-LvkNode {
    param($Requirements)
    $major = $Requirements.NodeCiMajor
    $fix = "Install the latest Node.js $major (64-bit): https://nodejs.org/en/download"
    # Two independent minimums. The higher one decides, and the result names it.
    $minimum = $script:LvkWorkspaceNodeMinimum
    $source = 'LVK development dependencies require'
    if ($Requirements.Pnpm -eq $script:LvkPnpmNodeMinimum.Pnpm -and $script:LvkPnpmNodeMinimum.Node -gt $minimum) {
        $minimum = $script:LvkPnpmNodeMinimum.Node
        $source = "pnpm $($Requirements.Pnpm) requires"
    }
    $node = Find-LvkTool 'node'
    if ($null -eq $node) { return New-LvkCheck 'node' 'Node.js' 'FAIL' 'not found' $fix -Missing }
    if (Test-LvkVersionManagerShim $node) {
        return New-LvkCheck 'node' 'Node.js' 'UNKNOWN' 'provided by a version manager, not run because it may download' `
            "Check that node --version reports $major.x, $minimum or newer."
    }
    $version = Get-LvkToolVersion $node
    if ($null -eq $version) { return New-LvkCheck 'node' 'Node.js' 'UNKNOWN' 'found, but its version is not readable' 'Run: node --version' }
    if ($version -lt $minimum) {
        return New-LvkCheck 'node' 'Node.js' 'FAIL' "$version; $source Node.js $minimum or newer" $fix
    }
    if ($version.Major -ne $major) {
        return New-LvkCheck 'node' 'Node.js' 'WARN' "$version; CI uses $major" "If something fails, try Node.js $major before reporting it."
    }
    return New-LvkCheck 'node' 'Node.js' 'PASS' "$version (CI uses $major)"
}

# pnpm's version without running a shim: package.json of an npm installation,
# or the cache of Corepack. Version is null if neither applies.
function Get-LvkPnpmFacts {
    param([string]$Pnpm, [string]$Wanted)
    $facts = [pscustomobject]@{ Version = $null; Corepack = $false; Cached = $false }
    $directory = [IO.Path]::GetDirectoryName($Pnpm)
    foreach ($package in @('node_modules/pnpm', 'node_modules/@pnpm/exe', '../pnpm', '../@pnpm/exe')) {
        $manifest = Join-LvkPath $directory "$package/package.json"
        if (Test-LvkFile $manifest) {
            $facts.Version = Get-LvkVersion ([string]([IO.File]::ReadAllText($manifest) | ConvertFrom-Json).version)
            return $facts
        }
    }
    $isProgram = [IO.Path]::GetExtension($Pnpm) -eq '.exe'
    if (-not $isProgram -and [IO.File]::ReadAllText($Pnpm) -match 'corepack') {
        $facts.Corepack = $true
        $base = Get-LvkSetting 'COREPACK_HOME'
        if ($base -eq '') { $base = [IO.Path]::Combine((Get-LvkSetting 'LOCALAPPDATA'), 'node/corepack') }
        $facts.Cached = [IO.Directory]::Exists([IO.Path]::Combine($base, 'v1', 'pnpm', $Wanted))
        return $facts
    }
    if ($isProgram -and -not (Test-LvkVersionManagerShim $Pnpm)) {
        # The standalone program. Outside a project it only prints its version.
        $run = Invoke-LvkCapture $Pnpm @('--version') -Environment @{ NODE_DISABLE_COMPILE_CACHE = '1' }
        if ($run.ExitCode -eq 0) { $facts.Version = Get-LvkVersion $run.Output }
    }
    return $facts
}

function Test-LvkPnpm {
    param($Requirements)
    $wanted = $Requirements.Pnpm
    $fix = "With a suitable Node.js installed, run: npm install --global pnpm@$wanted"
    $pnpm = Find-LvkTool 'pnpm'
    if ($null -eq $pnpm) { return New-LvkCheck 'pnpm' 'pnpm' 'FAIL' 'not found' $fix -Missing }
    $facts = Get-LvkPnpmFacts $pnpm $wanted
    if ($facts.Corepack) {
        if ($facts.Cached) { return New-LvkCheck 'pnpm' 'pnpm' 'PASS' "$wanted (Corepack)" }
        return New-LvkCheck 'pnpm' 'pnpm' 'WARN' "Corepack; $wanted is not in its cache" `
            "Corepack downloads pnpm $wanted at its first use in this repository."
    }
    if ($null -eq $facts.Version) {
        return New-LvkCheck 'pnpm' 'pnpm' 'UNKNOWN' 'found, but its version is not readable without running it' `
            "The repository uses pnpm $wanted. In the repository, pnpm --version may download it."
    }
    if ($facts.Version -eq [version]$wanted) { return New-LvkCheck 'pnpm' 'pnpm' 'PASS' "$wanted" }
    if ($facts.Version.Major -lt 10) {
        return New-LvkCheck 'pnpm' 'pnpm' 'FAIL' "$($facts.Version); the repository needs $wanted" $fix
    }
    return New-LvkCheck 'pnpm' 'pnpm' 'WARN' "$($facts.Version); the repository uses $wanted" `
        "This pnpm downloads version $wanted by itself in this repository. To avoid that, run: npm install --global pnpm@$wanted"
}

function ConvertFrom-LvkTomlString {
    param([string]$Text)
    if ($Text.StartsWith("'")) { return $Text.Trim("'") }
    return ($Text.Trim('"') -replace '\\\\', '\')
}

# The toolchain directory that a rustup proxy would use in the Studio crate.
# rustc and cargo in .cargo\bin are such proxies, and running one can install a
# missing toolchain, so rustup's settings are read instead. Null: undecided.
function Get-LvkRustupToolchain {
    param([string]$RepoRoot)
    $base = Get-LvkSetting 'RUSTUP_HOME'
    if ($base -eq '') {
        $base = [IO.Path]::Combine([Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile), '.rustup')
    }
    $settings = [IO.Path]::Combine($base, 'settings.toml')
    if (-not (Test-LvkFile $settings)) { return $null }
    $crate = Join-LvkPath $RepoRoot 'apps/desktop-tauri/src-tauri'
    $values = @{ default_toolchain = ''; default_host_triple = '' }
    $override = ''
    $overrideLength = 0
    $table = ''
    foreach ($line in [IO.File]::ReadAllLines($settings)) {
        if ($line -match '^\s*\[(.+)\]\s*$') { $table = $Matches[1]; continue }
        if ($line -notmatch '^\s*(?<key>''[^'']*''|"[^"]*"|\w+)\s*=\s*"(?<value>[^"]*)"') { continue }
        $value = $Matches['value']
        $key = ConvertFrom-LvkTomlString $Matches['key']
        if ($table -eq '') {
            $values[$key] = $value
        } elseif ($table -eq 'overrides') {
            $directory = ($key -replace '^\\\\\?\\', '').TrimEnd('\', '/')
            $inside = "$crate/" -replace '\\', '/'
            $prefix = "$directory/" -replace '\\', '/'
            if ($inside.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -and $prefix.Length -gt $overrideLength) {
                $override = $value
                $overrideLength = $prefix.Length
            }
        }
    }
    $name = Get-LvkSetting 'RUSTUP_TOOLCHAIN'
    if ($name -eq '') { $name = $override }
    if ($name -eq '') { $name = $values['default_toolchain'] }
    if ($name -eq '' -or $name -match '[\\/]') { return $null }
    foreach ($candidate in @($name, "$name-$($values['default_host_triple'])")) {
        $directory = [IO.Path]::Combine($base, 'toolchains', $candidate)
        if ([IO.Directory]::Exists($directory)) { return $directory }
    }
    return ''
}

# Only inspect local fixed drives. Never add persisted entries to this
# process or execute a program found outside the current search path.
function Get-LvkSavedToolDirectories {
    if (-not (Test-LvkWindows)) { return }
    foreach ($scope in @('User', 'Machine')) {
        $saved = [Environment]::GetEnvironmentVariable('Path', $scope)
        foreach ($entry in ($saved -split ';')) {
            if (-not $entry) { continue }
            $dir = $entry.Trim().Trim('"')
            if ($dir -notmatch '^[A-Za-z]:[\\/]') { continue }
            try {
                $drive = [IO.DriveInfo]::new($dir.Substring(0, 3))
                if ($drive.DriveType -eq [IO.DriveType]::Fixed) { $dir }
            } catch { continue }
        }
    }
}

function Test-LvkSavedTool {
    param([string]$Name)
    foreach ($dir in (Get-LvkSavedToolDirectories)) {
        try {
            if ([IO.File]::Exists([IO.Path]::Combine($dir, "$Name.exe"))) { return $true }
        } catch { continue }
    }
    return $false
}

function New-LvkStalePathCheck {
    param([string]$Id, [string]$Name)
    return New-LvkCheck $Id $Name 'FAIL' 'found on saved PATH but unavailable in this shell' `
        'Close all terminal windows, reopen from Start and run doctor again. If needed, sign out and back in.'
}

function Test-LvkRust {
    param([string]$RepoRoot, $Requirements)
    $minimum = $Requirements.Rust
    $rustc = Find-LvkTool 'rustc'
    $cargo = Find-LvkTool 'cargo'
    if ($null -eq $rustc -or $null -eq $cargo) {
        if (($null -ne $rustc -or (Test-LvkSavedTool 'rustc')) -and
            ($null -ne $cargo -or (Test-LvkSavedTool 'cargo'))) {
            return New-LvkStalePathCheck 'rust' 'Rust and Cargo'
        }
        return New-LvkCheck 'rust' 'Rust and Cargo' 'FAIL' 'not found' "Install Rust $minimum or newer with rustup: https://rustup.rs" -Missing
    }
    $extension = [IO.Path]::GetExtension($rustc)
    $isProxy = Test-LvkFile ([IO.Path]::Combine([IO.Path]::GetDirectoryName($rustc), "rustup$extension"))
    if ($isProxy) {
        $toolchain = Get-LvkRustupToolchain $RepoRoot
        if ($null -eq $toolchain) {
            return New-LvkCheck 'rust' 'Rust and Cargo' 'UNKNOWN' 'rustup is installed, but its selected toolchain is not readable' 'Run: rustup show'
        }
        $rustc = [IO.Path]::Combine($toolchain, 'bin', "rustc$extension")
        $cargo = [IO.Path]::Combine($toolchain, 'bin', "cargo$extension")
        if ($toolchain -eq '' -or -not (Test-LvkFile $rustc) -or -not (Test-LvkFile $cargo)) {
            return New-LvkCheck 'rust' 'Rust and Cargo' 'FAIL' 'rustup has no complete toolchain selected here' `
                'Run: rustup toolchain install stable'
        }
    } elseif (Test-LvkVersionManagerShim $rustc) {
        return New-LvkCheck 'rust' 'Rust and Cargo' 'UNKNOWN' 'provided by a version manager, not run because it may download' `
            "Check that rustc --version reports $minimum or newer."
    }
    $run = Invoke-LvkCapture $rustc @('--version', '--verbose')
    $version = Get-LvkVersion $run.Output
    if ($run.ExitCode -ne 0 -or $null -eq $version) {
        return New-LvkCheck 'rust' 'Rust and Cargo' 'UNKNOWN' 'found, but the version is not readable' 'Run: rustc --version'
    }
    if ($version -lt $minimum) {
        return New-LvkCheck 'rust' 'Rust and Cargo' 'FAIL' "$version; LVK Studio needs $minimum or newer" 'Run: rustup update stable'
    }
    if ($run.Output -match '(?m)^host:\s*\S+-windows-gnu') {
        return New-LvkCheck 'rust' 'Rust and Cargo' 'WARN' "$version for the GNU ABI" 'CI builds LVK Studio with the MSVC toolchain. Run: rustup default stable-msvc'
    }
    return New-LvkCheck 'rust' 'Rust and Cargo' 'PASS' "$version (minimum $minimum)"
}

function Test-LvkMsvc {
    param($VisualStudio)
    $download = 'https://visualstudio.microsoft.com/visual-cpp-build-tools/'
    if ($null -ne $VisualStudio.Version) {
        return New-LvkCheck 'msvc' 'MSVC build tools' 'PASS' "Visual Studio $($VisualStudio.Version)"
    }
    if ($VisualStudio.Installed) {
        return New-LvkCheck 'msvc' 'MSVC build tools' 'FAIL' 'Visual Studio is installed without the x64 C++ tools' `
            'In Visual Studio Installer, select Modify and add "Desktop development with C++".'
    }
    return New-LvkCheck 'msvc' 'MSVC build tools' 'FAIL' 'not found' `
        "Install the Build Tools with `"Desktop development with C++`": $download" -Missing
}

function Test-LvkWindowsSdk {
    $version = Get-LvkWindowsSdkVersion
    if ($null -ne $version) { return New-LvkCheck 'windows-sdk' 'Windows SDK' 'PASS' "$version" }
    return New-LvkCheck 'windows-sdk' 'Windows SDK' 'FAIL' 'no x64 libraries found' `
        'It is part of "Desktop development with C++" in Visual Studio Installer.'
}

function Test-LvkWebView2 {
    $version = Get-LvkWebView2Version
    if ($null -ne $version) { return New-LvkCheck 'webview2' 'WebView2 Runtime' 'PASS' "$version" }
    return New-LvkCheck 'webview2' 'WebView2 Runtime' 'FAIL' 'not found' `
        'Install the Evergreen Runtime: https://developer.microsoft.com/microsoft-edge/webview2/' -Missing
}

# pnpm keeps a copy of the lockfile that it installed last.
function Test-LvkWorkspace {
    param([string]$RepoRoot)
    $name = 'Workspace packages'
    $fix = 'In the repository root, run: pnpm install --frozen-lockfile'
    $installed = Join-LvkPath $RepoRoot 'node_modules/.pnpm/lock.yaml'
    if (-not (Test-LvkFile $installed)) {
        return New-LvkCheck 'workspace' $name 'FAIL' 'not installed' $fix -Stage 'Workspace' -Missing
    }
    $texts = @($installed, (Join-LvkPath $RepoRoot 'pnpm-lock.yaml')) |
        ForEach-Object { [IO.File]::ReadAllText($_) -replace "`r`n", "`n" }
    $isLinked = [IO.Directory]::Exists((Join-LvkPath $RepoRoot 'apps/desktop-tauri/node_modules'))
    if ($texts[0] -cne $texts[1] -or -not $isLinked) {
        return New-LvkCheck 'workspace' $name 'FAIL' 'not installed from the current pnpm-lock.yaml' $fix -Stage 'Workspace' -Missing
    }
    return New-LvkCheck 'workspace' $name 'PASS' 'match pnpm-lock.yaml' -Stage 'Workspace'
}

function Test-LvkCMake {
    param($Requirements, $VisualStudio)
    $fix = 'Install a current CMake and add it to PATH: https://cmake.org/download/'
    $cmake = Find-LvkTool 'cmake'
    if ($null -eq $cmake) {
        if (Test-LvkSavedTool 'cmake') { return New-LvkStalePathCheck 'cmake' 'CMake' }
        return New-LvkCheck 'cmake' 'CMake' 'FAIL' 'not found' $fix -Missing
    }
    $version = Get-LvkToolVersion $cmake
    if ($null -eq $version) { return New-LvkCheck 'cmake' 'CMake' 'UNKNOWN' 'found, but its version is not readable' 'Run: cmake --version' }
    if ($version -lt $Requirements.CMake) {
        return New-LvkCheck 'cmake' 'CMake' 'FAIL' "$version; Native Core declares $($Requirements.CMake) as its minimum" $fix
    }
    # First CMake release with a generator for that Visual Studio.
    $generators = @{ 17 = [version]'3.21'; 18 = [version]'4.2' }
    if ($null -ne $VisualStudio.Version -and $generators.ContainsKey($VisualStudio.Version.Major)) {
        $needed = $generators[$VisualStudio.Version.Major]
        if ($version -lt $needed) {
            return New-LvkCheck 'cmake' 'CMake' 'WARN' "$version has no generator for the installed Visual Studio" "CMake $needed or newer has one. $fix"
        }
    }
    return New-LvkCheck 'cmake' 'CMake' 'PASS' "$version (declared minimum $($Requirements.CMake))"
}

function Test-LvkTracker {
    param([object[]]$Trackers)
    $name = 'Native Core executable'
    if ($Trackers.Count -eq 0) {
        return New-LvkCheck 'tracker' $name 'FAIL' 'not built' 'Run scripts\windows\build-native.ps1 (see scripts/windows/README.md).' -Stage 'Manual'
    }
    if ($Trackers.Count -gt 1) {
        $others = @($Trackers | Select-Object -Skip 1 | ForEach-Object { $_.Relative }) -join ', '
        return New-LvkCheck 'tracker' $name 'WARN' "LVK Studio starts $($Trackers[0].Relative)" `
            "It never reaches: $others. If you meant one of those, move the first one away yourself." -Stage 'Manual'
    }
    return New-LvkCheck 'tracker' $name 'PASS' "LVK Studio starts $($Trackers[0].Relative)" -Stage 'Manual'
}

function Test-LvkChecksumLibrary {
    param($Tracker)
    $name = Get-LvkChecksumLibraryName
    if (Test-LvkFile $Tracker.ChecksumLibrary) {
        return New-LvkCheck 'checksum-library' $name 'PASS' 'next to the executable' -Stage 'Manual'
    }
    return New-LvkCheck 'checksum-library' $name 'FAIL' 'missing next to the executable' 'Build again with build-native.ps1.' -Stage 'Manual'
}

# Starts the executable that Studio would select, with its capability query.
function Test-LvkOpenCvRuntime {
    param([string]$RepoRoot, $Tracker)
    $name = 'OpenCV and runtime DLLs'
    $cache = Read-LvkCMakeCache $RepoRoot
    $configuration = $Tracker.ConfigDir
    if ($configuration -eq '') {
        # Directly in build/ only for a single-configuration generator.
        if ((Get-LvkCacheValue $cache 'CMAKE_CONFIGURATION_TYPES') -eq '') {
            $configuration = Get-LvkCacheValue $cache 'CMAKE_BUILD_TYPE'
        }
    }
    if ($configuration -eq '') {
        return New-LvkCheck 'opencv-runtime' $name 'UNKNOWN' 'the executable does not belong to a known build configuration' `
            'Build again with build-native.ps1 -OpenCV.' -Stage 'Manual'
    }
    $node = Find-LvkTool 'node'
    $category = 'not-verified'
    if ($null -eq $node -or -not (Test-LvkVersionManagerShim $node)) {
        $category = Invoke-LvkAdjacencyCheck $RepoRoot $configuration
    }
    if ($category -eq 'pass') {
        return New-LvkCheck 'opencv-runtime' $name 'PASS' 'the executable starts and reports OpenCV camera support' -Stage 'Manual'
    }
    if (@('node-not-found', 'not-verified') -contains $category) {
        return New-LvkCheck 'opencv-runtime' $name 'UNKNOWN' $category "Run: pnpm smoke:native-dev-runtime-adjacency:local -- --config $configuration" -Stage 'Manual'
    }
    return New-LvkCheck 'opencv-runtime' $name 'FAIL' $category 'Build with build-native.ps1 -OpenCV (see Troubleshooting in scripts/windows/README.md).' -Stage 'Manual'
}

# Only needed to build. VCPKG_ROOT is vcpkg's own variable.
function Test-LvkOpenCvDevelopment {
    $name = 'OpenCV for building'
    $root = Get-LvkSetting 'VCPKG_ROOT'
    if ($root -eq '') {
        return New-LvkCheck 'opencv-development' $name 'SKIP' 'VCPKG_ROOT is not set; build-native.ps1 -ToolchainFile works without it' -Stage 'Manual'
    }
    if (-not (Test-LvkFile ([IO.Path]::Combine($root, 'scripts/buildsystems/vcpkg.cmake')))) {
        return New-LvkCheck 'opencv-development' $name 'WARN' 'VCPKG_ROOT is set, but has no vcpkg CMake toolchain' 'Correct it, or use build-native.ps1 -ToolchainFile.' -Stage 'Manual'
    }
    if (-not [IO.Directory]::Exists([IO.Path]::Combine($root, 'installed/x64-windows/share/opencv4'))) {
        return New-LvkCheck 'opencv-development' $name 'WARN' 'vcpkg has no opencv4 for x64-windows' 'With that vcpkg, run: vcpkg install opencv4:x64-windows (a long download and build)' -Stage 'Manual'
    }
    return New-LvkCheck 'opencv-development' $name 'PASS' 'vcpkg has opencv4 for x64-windows' -Stage 'Manual'
}

# A simplified form of the rules that LVK Studio applies to the same values
# (camera.rs): a plain absolute path on a local drive that names a file.
function Get-LvkConfiguredFileState {
    param([string]$Value)
    if ($Value -eq '') { return 'NotSet' }
    $isAbsolute = $Value -match '^[A-Za-z]:[\\/][^"<>|?*:]+$'
    if (-not (Test-LvkWindows)) { $isAbsolute = $Value -match '^/[^/"]' }
    if (-not $isAbsolute) { return 'NotLocalAbsolute' }
    if (-not (Test-LvkFile $Value)) { return 'NotFound' }
    return 'File'
}

# Reads a virtual environment without running anything. Absent: the folder
# does not exist or is empty. Ready: every pinned package is recorded with its
# exact version. Incomplete: nothing contradicts the pins, but some are
# missing. Incompatible: something would have to be replaced.
function Get-LvkVenvState {
    param([string]$Path, $Requirements)
    function State([string]$Name, [string]$Detail) { return [pscustomobject]@{ Name = $Name; Detail = $Detail } }
    if (-not [IO.Directory]::Exists($Path)) {
        if ([IO.File]::Exists($Path)) { return State 'Incompatible' 'this is a file' }
        return State 'Absent' 'does not exist'
    }
    if (@([IO.Directory]::GetFileSystemEntries($Path)).Count -eq 0) { return State 'Absent' 'is empty' }
    $config = [IO.Path]::Combine($Path, 'pyvenv.cfg')
    if (-not (Test-LvkFile $config) -or -not (Test-LvkFile ([IO.Path]::Combine($Path, 'Scripts', 'python.exe')))) {
        return State 'Incompatible' 'not a Windows virtual environment'
    }
    $values = @([IO.File]::ReadAllLines($config) | Where-Object { $_ -match '=' } | ForEach-Object {
            $key, $value = $_ -split '=', 2
            [pscustomobject]@{ Key = $key.Trim(); Value = $value.Trim() }
        })
    $system = @($values | Where-Object { $_.Key -eq 'include-system-site-packages' })
    if ($system.Count -ne 1 -or $system[0].Value -ne 'false') { return State 'Incompatible' 'not isolated from system packages' }
    $versions = @($values | Where-Object { @('version', 'version_info') -contains $_.Key })
    $others = @($versions | Where-Object { -not $_.Value.StartsWith("$($script:LvkPythonSeries).") })
    if ($versions.Count -eq 0 -or $others.Count -gt 0) { return State 'Incompatible' "not Python $($script:LvkPythonSeries)" }

    $installed = @{}
    $packages = [IO.Path]::Combine($Path, 'Lib', 'site-packages')
    if ([IO.Directory]::Exists($packages)) {
        foreach ($directory in [IO.Directory]::GetDirectories($packages, '*.dist-info')) {
            if ([IO.Path]::GetFileName($directory) -match '^(.+)-([^-]+)\.dist-info$') {
                $version = $Matches[2]
                $installed[(ConvertTo-LvkPackageName $Matches[1])] = $version
            }
        }
    }
    $missing = 0
    foreach ($name in $Requirements.Pins.Keys) {
        if (-not $installed.ContainsKey($name)) {
            $missing++
        } elseif ($installed[$name] -ne $Requirements.Pins[$name]) {
            return State 'Incompatible' "has $name $($installed[$name]), but $($Requirements.Pins[$name]) is pinned"
        }
    }
    if ($missing -gt 0) { return State 'Incomplete' "$missing of $($Requirements.Pins.Count) pinned packages missing" }
    return State 'Ready' "records mediapipe $($Requirements.Pins['mediapipe']) and every other pin"
}

function Test-LvkPythonSetup {
    param($Requirements)
    $name = 'Python for MediaPipe'
    $variable = $script:LvkPythonVariable
    $fix = 'See "Camera: Face and Upper Body" in scripts/windows/README.md.'
    foreach ($redirect in @('PYTHONPATH', 'PYTHONHOME')) {
        if ([string][Environment]::GetEnvironmentVariable($redirect) -ne '') {
            return New-LvkCheck 'python' $name 'FAIL' "$redirect is set, which LVK Studio refuses" "Clear it in this shell: set `"$redirect=`"" -Stage 'Manual'
        }
    }
    $python = Get-LvkSetting $variable
    $state = Get-LvkConfiguredFileState $python
    if ($state -eq 'NotSet') { return New-LvkCheck 'python' $name 'FAIL' "$variable is not set in this shell" $fix -Stage 'Python' -Missing }
    if ($state -ne 'File') { return New-LvkCheck 'python' $name 'FAIL' "$variable does not name an existing local file" $fix -Stage 'Python' }
    $scripts = [IO.Path]::GetDirectoryName($python)
    if ([IO.Path]::GetFileName($scripts) -ne 'Scripts' -or [IO.Path]::GetExtension($python) -ne '.exe') {
        return New-LvkCheck 'python' $name 'FAIL' "$variable is not Scripts\python.exe of a virtual environment" $fix -Stage 'Python'
    }
    $venv = Get-LvkVenvState ([IO.Path]::GetDirectoryName($scripts)) $Requirements
    if ($venv.Name -ne 'Ready') { return New-LvkCheck 'python' $name 'FAIL' "the virtual environment: $($venv.Detail)" $fix -Stage 'Python' }
    return New-LvkCheck 'python' $name 'PASS' "$($venv.Detail); LVK Studio verifies the MediaPipe binary itself at each start" -Stage 'Python'
}

function Test-LvkModel {
    param([string]$Id, [string]$Name, [string]$Variable)
    $state = Get-LvkConfiguredFileState (Get-LvkSetting $Variable)
    if ($state -eq 'File') {
        return New-LvkCheck $Id $Name 'PASS' 'the configured file exists; its content is not checked' -Stage 'Manual'
    }
    $detail = 'does not name an existing local file'
    if ($state -eq 'NotSet') { $detail = 'is not set in this shell' }
    return New-LvkCheck $Id $Name 'FAIL' "$Variable $detail" `
        'Get the .task file yourself, set its absolute path in env.local.bat, and use lvk-shell.bat.' -Stage 'Manual'
}

function Test-LvkUpperBodyOptIn {
    $variable = $script:LvkUpperBodyVariable
    # Untrimmed: Studio accepts exactly 1.
    if ([Environment]::GetEnvironmentVariable($variable) -ceq '1') {
        return New-LvkCheck 'upper-body-opt-in' 'Upper Body opt-in' 'PASS' "$variable is 1" -Stage 'Manual'
    }
    return New-LvkCheck 'upper-body-opt-in' 'Upper Body opt-in' 'FAIL' "$variable is not exactly 1" `
        'To use this experimental source, set it in env.local.bat and use lvk-shell.bat.' -Stage 'Manual'
}

# The canonical spelling of a workflow. ValidateSet accepts any case, but the
# lookup of its level does not. An unknown name must never pass as Simulation.
function Resolve-LvkWorkflow {
    param([string]$Workflow)
    foreach ($name in $script:LvkWorkflows) {
        if ([string]::Equals($name, $Workflow, [StringComparison]::OrdinalIgnoreCase)) { return $name }
    }
    throw "Unknown workflow. Known: $($script:LvkWorkflows -join ', ')."
}

# Every check of the selected workflow, plus one SKIP entry that names what the
# selection leaves out.
function Get-LvkChecks {
    param([string]$RepoRoot, [string]$Workflow)
    $Workflow = Resolve-LvkWorkflow $Workflow
    $requirements = Get-LvkRequirements $RepoRoot
    $level = [array]::IndexOf($script:LvkWorkflows, $Workflow)
    $studio = Get-LvkVisualStudio
    Test-LvkPlatformCheck $Workflow
    Test-LvkGit
    Test-LvkNode $requirements
    Test-LvkPnpm $requirements
    Test-LvkMsvc $studio
    Test-LvkWindowsSdk
    Test-LvkRust $RepoRoot $requirements
    Test-LvkWebView2
    Test-LvkWorkspace $RepoRoot
    if ($level -lt 1) {
        New-LvkCheck 'native' 'Native Core and camera' 'SKIP' 'Simulation needs neither; see -Workflow' -Stage 'Manual'
        return
    }
    Test-LvkCMake $requirements $studio
    $trackers = @(Get-LvkTrackers $RepoRoot)
    Test-LvkTracker $trackers
    if ($level -lt 2) {
        New-LvkCheck 'camera' 'OpenCV, Python, models' 'SKIP' 'the dummy source needs none of them; see -Workflow' -Stage 'Manual'
        return
    }
    if ($trackers.Count -gt 0) {
        Test-LvkChecksumLibrary $trackers[0]
        Test-LvkOpenCvRuntime $RepoRoot $trackers[0]
    }
    Test-LvkOpenCvDevelopment
    Test-LvkPythonSetup $requirements
    Test-LvkModel 'face-model' 'Face Landmarker model' $script:LvkFaceModelVariable
    if ($level -lt 3) {
        New-LvkCheck 'upper-body' 'Upper Body' 'SKIP' 'off unless you opt in; see -Workflow UpperBody' -Stage 'Manual'
    } else {
        Test-LvkModel 'pose-model' 'Pose Landmarker model' $script:LvkPoseModelVariable
        Test-LvkUpperBodyOptIn
    }
    New-LvkCheck 'camera-access' 'Camera device' 'SKIP' 'never listed or opened by this script' -Stage 'Manual'
}

function Write-LvkCheck {
    param($Check)
    Write-Host ('[{0}] {1}: {2}' -f $Check.Status, $Check.Name, $Check.Detail)
    if ($Check.Fix -ne '' -and @('PASS', 'SKIP') -notcontains $Check.Status) { Write-Host "       $($Check.Fix)" }
}
