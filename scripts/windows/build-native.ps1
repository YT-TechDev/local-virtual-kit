<#
.SYNOPSIS
Builds Native Core for LVK Studio and shows which executable Studio would start.

.DESCRIPTION
Configures and builds native/tracker-core into native/tracker-core/build with the
repository's own CMake options, then verifies the result. It never deletes a
build tree or a cache, changes no environment variable, and starts no tracking
and no camera: of the executable it runs only --print-runtime-capabilities.

With -OpenCV it uses the vcpkg toolchain and the default build (Route A in
docs/LOCAL_RUNTIME_CHECKLIST.md), which includes the runtime DLL gate, and then
runs the repository's exact-configuration check as well.

Exit codes:
  0  verified, and LVK Studio starts this executable
  1  a step failed, or the existing build tree does not fit the request
  2  the script could not run (not Windows, invalid toolchain, internal error)
  3  verified, but LVK Studio would start another executable

.PARAMETER Configuration
Release (default), Debug, RelWithDebInfo, or MinSizeRel.

.PARAMETER OpenCV
Builds the camera support. Needs a vcpkg toolchain with opencv4 installed.

.PARAMETER ToolchainFile
<vcpkg-root>\scripts\buildsystems\vcpkg.cmake. The default is the one below
VCPKG_ROOT. Used with -OpenCV only.

.PARAMETER Triplet
The vcpkg triplet, x64-windows by default. Used with -OpenCV only.

.PARAMETER VerifyOnly
Builds nothing and reports on what exists.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy RemoteSigned -File scripts\windows\build-native.ps1
#>
[CmdletBinding()]
param(
    [ValidateSet('Release', 'Debug', 'RelWithDebInfo', 'MinSizeRel')]
    [string]$Configuration = 'Release',
    [switch]$OpenCV,
    [string]$ToolchainFile = '',
    [string]$Triplet = 'x64-windows',
    [switch]$VerifyOnly
)

$ErrorActionPreference = 'Stop'

function ConvertTo-LvkComparablePath {
    param([string]$Path)
    if ($Path -eq '') { return '' }
    return ([IO.Path]::GetFullPath($Path) -replace '\\', '/').TrimEnd('/')
}

function Test-LvkSamePath {
    param([string]$Left, [string]$Right)
    return [string]::Equals((ConvertTo-LvkComparablePath $Left), (ConvertTo-LvkComparablePath $Right), [StringComparison]::OrdinalIgnoreCase)
}

function Test-LvkCacheHasOpenCv {
    param([hashtable]$Cache)
    $directory = Get-LvkCacheValue $Cache 'OpenCV_DIR'
    $isDisabled = @('ON', '1', 'TRUE', 'YES') -contains (Get-LvkCacheValue $Cache 'CMAKE_DISABLE_FIND_PACKAGE_OpenCV')
    return $directory -ne '' -and $directory -notlike '*-NOTFOUND' -and -not $isDisabled
}

# Why the existing build tree cannot take this request, or null. CMake fixes
# the source directory, toolchain, and platform at the first configuration;
# reusing such a tree would fail late or silently build something else.
function Get-LvkCacheConflict {
    param([string]$RepoRoot, [hashtable]$Cache, [string]$Configuration, [bool]$OpenCV, [string]$Toolchain, [string]$Triplet)
    if ($null -eq $Cache) { return $null }
    if (-not (Test-LvkSamePath (Get-LvkCacheValue $Cache 'CMAKE_HOME_DIRECTORY') (Join-LvkPath $RepoRoot 'native/tracker-core'))) {
        return 'it was configured for another checkout or computer'
    }
    $platform = Get-LvkCacheValue $Cache 'CMAKE_GENERATOR_PLATFORM'
    if ($platform -ne '' -and $platform -ne 'x64') { return "it was configured for $platform, not x64" }
    $isMultiConfig = (Get-LvkCacheValue $Cache 'CMAKE_CONFIGURATION_TYPES') -ne ''
    $buildType = Get-LvkCacheValue $Cache 'CMAKE_BUILD_TYPE'
    if (-not $isMultiConfig -and $buildType -ne $Configuration) {
        if ($buildType -eq '') { $buildType = 'unnamed' }
        return "its generator holds one configuration, and that is the $buildType one"
    }
    if (-not $OpenCV) {
        if (Test-LvkCacheHasOpenCv $Cache) { return 'it builds with OpenCV, and this request would replace the camera build with one that lacks it (add -OpenCV to keep it)' }
        return $null
    }
    $cachedToolchain = Get-LvkCacheValue $Cache 'CMAKE_TOOLCHAIN_FILE'
    if ($cachedToolchain -eq '') { return 'it was configured without the vcpkg toolchain, which cannot be added later' }
    if (-not (Test-LvkSamePath $cachedToolchain $Toolchain)) { return 'it was configured with another toolchain file' }
    $cachedTriplet = Get-LvkCacheValue $Cache 'VCPKG_TARGET_TRIPLET'
    if ($cachedTriplet -ne '' -and $cachedTriplet -ne $Triplet) { return "it was configured for the triplet $cachedTriplet" }
    return $null
}

function Get-LvkSourceState {
    param([string]$RepoRoot)
    $state = [pscustomobject]@{ Commit = 'unknown'; Tree = 'unknown' }
    $git = Find-LvkTool 'git'
    if ($null -eq $git) { return $state }
    $head = Invoke-LvkCapture $git @('rev-parse', '--verify', 'HEAD') -WorkingDirectory $RepoRoot
    if ($head.ExitCode -eq 0 -and $head.Output.Trim() -match '^[0-9a-f]{40,64}$') { $state.Commit = $head.Output.Trim() }
    $status = Invoke-LvkCapture $git @('--no-optional-locks', 'status', '--porcelain') -WorkingDirectory $RepoRoot
    if ($status.ExitCode -eq 0) {
        $changes = @($status.Output -split "`n" | Where-Object { $_.Trim() -ne '' }).Count
        $state.Tree = 'clean'
        if ($changes -gt 0) { $state.Tree = "dirty, $changes changed or untracked" }
    }
    return $state
}

# Runs CMake. Returns 0, or the script's exit code for the failure.
function Invoke-LvkCMakeBuild {
    param([string]$RepoRoot, [string]$Configuration, [bool]$OpenCV, [string]$Toolchain, [string]$Triplet)
    $cmake = Find-LvkTool 'cmake'
    if ($null -eq $cmake) {
        Write-Host 'error: CMake is not on PATH. Run doctor.ps1 -Workflow NativeDummy.'
        return 1
    }
    $conflict = Get-LvkCacheConflict $RepoRoot (Read-LvkCMakeCache $RepoRoot) $Configuration $OpenCV $Toolchain $Triplet
    if ($null -ne $conflict) {
        Write-Host "error: the build tree $($script:LvkBuildDir) does not fit this request: $conflict."
        Write-Host 'Nothing was changed. To start a new tree, rename that directory yourself, for example to'
        Write-Host 'native/tracker-core/build-previous (ignored by Git, not searched by LVK Studio), and run this again.'
        return 1
    }

    # --no-warn-unused-cli: a Visual Studio generator ignores CMAKE_BUILD_TYPE.
    $configure = @('-S', 'native/tracker-core', '-B', $script:LvkBuildDir, '--no-warn-unused-cli', "-DCMAKE_BUILD_TYPE=$Configuration")
    $expected = 'OFF'
    if ($OpenCV) {
        $expected = 'ON'
        # Manifest mode off, as in CI: vcpkg must not install anything here.
        $configure += @('-DCMAKE_DISABLE_FIND_PACKAGE_OpenCV=OFF', "-DCMAKE_TOOLCHAIN_FILE=$(ConvertTo-LvkComparablePath $Toolchain)",
            "-DVCPKG_TARGET_TRIPLET=$Triplet", '-DVCPKG_APPLOCAL_DEPS=ON', '-DVCPKG_MANIFEST_MODE=OFF')
    } else {
        $configure += '-DCMAKE_DISABLE_FIND_PACKAGE_OpenCV=ON'
    }
    Write-Host 'Configuring Native Core...'
    $lines = New-Object 'Collections.Generic.List[string]'
    $code = Invoke-LvkVisible $cmake $configure $RepoRoot -OutputLines $lines
    if ($code -ne 0) {
        Write-Host "error: the CMake configuration failed (exit code $code). See its output above."
        return 1
    }
    $support = [regex]::Match(($lines -join "`n"), 'LVK OpenCV camera support: (ON|OFF)').Groups[1].Value
    if ($support -ne $expected) {
        if ($OpenCV) {
            Write-Host 'error: CMake did not find OpenCV (core and videoio), so this would be a build without camera support. Nothing was built.'
            Write-Host "Check that the vcpkg of this toolchain has opencv4 for $Triplet, then run this again."
        } else {
            Write-Host 'error: CMake did not report the expected OpenCV state. Nothing was built.'
        }
        return 1
    }

    # The default target on purpose: with OpenCV it includes the runtime DLL
    # gate, which --target lvk-tracker-core would skip.
    Write-Host "Building Native Core ($Configuration)..."
    $code = Invoke-LvkVisible $cmake @('--build', $script:LvkBuildDir, '--config', $Configuration, '--parallel') $RepoRoot
    if ($code -ne 0) {
        Write-Host "error: the build failed (exit code $code). See its output above."
        return 1
    }
    return 0
}

# Checks the executable of exactly this configuration and reports it next to
# the one that LVK Studio would start.
function Invoke-LvkVerification {
    param([string]$RepoRoot, [string]$Configuration, [bool]$OpenCV, $Source)
    $cache = Read-LvkCMakeCache $RepoRoot
    if ($null -eq $cache) {
        Write-Host "error: $($script:LvkBuildDir) has no CMake cache, so nothing is built there."
        return 1
    }
    $directory = $Configuration
    if ((Get-LvkCacheValue $cache 'CMAKE_CONFIGURATION_TYPES') -eq '') {
        $directory = ''
        $buildType = Get-LvkCacheValue $cache 'CMAKE_BUILD_TYPE'
        if ($buildType -ne $Configuration) {
            Write-Host "error: the build tree holds the configuration '$buildType', not $Configuration."
            return 1
        }
    }
    $built = New-LvkTracker $RepoRoot $directory
    if (-not (Test-LvkFile $built.Path)) {
        Write-Host "error: $($built.Relative) does not exist."
        return 1
    }

    $failures = @()
    $library = Get-LvkChecksumLibraryName
    $libraryState = 'next to the executable'
    if (-not (Test-LvkFile $built.ChecksumLibrary)) {
        $libraryState = 'MISSING'
        $failures += "$library is missing next to the executable; the camera helpers need it."
    }
    if ($OpenCV -or (Test-LvkCacheHasOpenCv $cache)) {
        $category = Invoke-LvkAdjacencyCheck $RepoRoot $Configuration
        $camera = 'yes; the executable starts with the DLLs next to it and reports it'
        if ($category -ne 'pass') {
            $camera = "NOT VERIFIED ($category)"
            $failures += "The exact-configuration runtime check did not pass ($category)."
        }
    } else {
        $query = Invoke-LvkCapture $built.Path @('--print-runtime-capabilities')
        $camera = 'no; dummy source only'
        if ($query.ExitCode -ne 0 -or $query.Output -notmatch '(?m)^opencvCameraSupport=(true|false)') {
            $camera = 'NOT VERIFIED'
            $failures += 'The executable did not answer --print-runtime-capabilities. A runtime DLL can be missing.'
        } elseif ($Matches[1] -eq 'true') {
            $camera = 'yes, although the CMake cache does not say so'
        }
    }

    $selected = @(Get-LvkTrackers $RepoRoot)[0]
    $isSelected = $selected.Relative -eq $built.Relative
    $builtHash = (Get-FileHash -LiteralPath $built.Path -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Host ''
    Write-Host "Configuration:         $Configuration"
    Write-Host "Executable:            $($built.Relative)"
    Write-Host "  SHA-256:             $builtHash"
    Write-Host "LVK Studio starts:     $($selected.Relative)"
    if (-not $isSelected) {
        Write-Host "  SHA-256:             $((Get-FileHash -LiteralPath $selected.Path -Algorithm SHA256).Hash.ToLowerInvariant())"
    }
    Write-Host "Camera support:        $camera"
    Write-Host "$("${library}:".PadRight(22)) $libraryState"
    Write-Host "Source commit:         $($Source.Commit)"
    Write-Host "Working tree:          $($Source.Tree)"
    Write-Host '(Commit and tree describe the checkout, not the origin of an executable that already existed.)'
    Write-Host ''
    if ($failures.Count -gt 0) {
        foreach ($failure in $failures) { Write-Host "error: $failure" }
        return 1
    }
    if (-not $isSelected) {
        Write-Host "MISMATCH: LVK Studio would start $($selected.Relative), not $($built.Relative)."
        Write-Host 'Its fixed search order is build/, Debug, Release, RelWithDebInfo, MinSizeRel, whichever was built last.'
        Write-Host 'Nothing was removed. If the other one is obsolete, rename or delete that file yourself, then run'
        Write-Host "build-native.ps1 -Configuration $Configuration -VerifyOnly."
        return 3
    }
    Write-Host 'OK: LVK Studio starts this executable. Tracking was not started.'
    return 0
}

function Invoke-LvkNativeBuild {
    param([string]$RepoRoot, [string]$Configuration, [bool]$OpenCV, [string]$ToolchainFile, [string]$Triplet, [bool]$VerifyOnly)
    # ValidateSet ignores case, but directory names below use this spelling.
    $Configuration = @($script:LvkBuildConfigDirs | Where-Object { $_ -eq $Configuration })[0]
    $source = Get-LvkSourceState $RepoRoot
    if (-not $VerifyOnly) {
        if ($OpenCV) {
            if ($ToolchainFile -eq '') {
                $vcpkg = [string][Environment]::GetEnvironmentVariable('VCPKG_ROOT')
                if ($vcpkg -ne '') { $ToolchainFile = [IO.Path]::Combine($vcpkg, 'scripts/buildsystems/vcpkg.cmake') }
            }
            if (-not (Test-LvkFile $ToolchainFile)) {
                Write-Host 'error: -OpenCV needs the vcpkg CMake toolchain. Pass -ToolchainFile <vcpkg-root>\scripts\buildsystems\vcpkg.cmake,'
                Write-Host 'or set VCPKG_ROOT. The given file does not exist, or none was given.'
                return 2
            }
        } elseif ($ToolchainFile -ne '') {
            Write-Host 'error: -ToolchainFile has no effect without -OpenCV.'
            return 2
        }
        $code = Invoke-LvkCMakeBuild $RepoRoot $Configuration $OpenCV $ToolchainFile $Triplet
        if ($code -ne 0) { return $code }
    }
    return Invoke-LvkVerification $RepoRoot $Configuration $OpenCV $source
}

# Dot-sourcing loads the functions only (used by the tests).
if ($MyInvocation.InvocationName -ne '.') {
    try {
        . ([IO.Path]::Combine($PSScriptRoot, 'lib', 'common.ps1'))
        if (Test-LvkWindows) {
            # Relative to the caller's location, which .NET does not track.
            if ($ToolchainFile -ne '') { $ToolchainFile = $PSCmdlet.GetUnresolvedProviderPathFromPSPath($ToolchainFile) }
            $code = Invoke-LvkNativeBuild (Get-LvkRepoRoot) $Configuration $OpenCV.IsPresent $ToolchainFile $Triplet $VerifyOnly.IsPresent
        } else {
            Write-Host 'error: this script supports Windows only. See the root README for other systems.'
            $code = 2
        }
    } catch {
        if (Get-Command -Name Write-LvkUnexpected -ErrorAction SilentlyContinue) { Write-LvkUnexpected $_ }
        $code = 2
    }
    exit $code
}
