<#
.SYNOPSIS
Tests of scripts/windows. Needs no test framework and no network.

.DESCRIPTION
Uses temporary directories, synthetic tools, and replaced system probes. It
installs nothing, opens no camera, and changes neither the checkout nor any
persistent setting. The batch tests need Windows and are reported as NOT RUN
elsewhere. Exit code 0: every test that ran has passed.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy RemoteSigned -File scripts\windows\tests\run-tests.ps1
#>
[CmdletBinding()]
param([string]$Filter = '*')

$ErrorActionPreference = 'Stop'
$scripts = [IO.Path]::GetFullPath([IO.Path]::Combine($PSScriptRoot, '..'))
. ([IO.Path]::Combine($scripts, 'lib', 'common.ps1'))
. ([IO.Path]::Combine($scripts, 'lib', 'prerequisites.ps1'))
. ([IO.Path]::Combine($scripts, 'doctor.ps1'))
. ([IO.Path]::Combine($scripts, 'setup.ps1'))
. ([IO.Path]::Combine($scripts, 'build-native.ps1'))

$repo = Get-LvkRepoRoot
$shell = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
$originalCapture = ${function:Invoke-LvkCapture}
$originalVisible = ${function:Invoke-LvkVisible}
$work = [IO.Path]::Combine([IO.Path]::GetTempPath(), "lvk windows tests $PID private-marker")
$originalPath = $env:PATH
$counts = @{ Passed = 0; Failed = 0; NotRun = 0 }

# --- Harness --------------------------------------------------------------

function Test {
    param([string]$Name, [scriptblock]$Body, [switch]$WindowsOnly)
    if ($Name -notlike $Filter) { return }
    if ($WindowsOnly -and -not (Test-LvkWindows)) {
        $counts.NotRun++
        Write-Host "NOT RUN  $Name (needs Windows)"
        return
    }
    try {
        Reset-Fixture
        & $Body
        $counts.Passed++
        Write-Host "ok       $Name"
    } catch {
        $counts.Failed++
        Write-Host "FAILED   $Name"
        Write-Host "         $($_.Exception.Message)"
        Write-Host "         $($_.ScriptStackTrace -replace "`n", "`n         ")"
    }
}

function Assert-Equal { param($Expected, $Actual) if ("$Expected" -cne "$Actual") { throw "expected '$Expected', got '$Actual'" } }
function Assert-Match { param([string]$Pattern, [string]$Text) if ($Text -notmatch $Pattern) { throw "expected /$Pattern/ in: $Text" } }
function Assert-NoMatch { param([string]$Pattern, [string]$Text) if ($Text -match $Pattern) { throw "unexpected /$Pattern/ in: $Text" } }

# Runs a block and separates what it shows from what it returns.
function Watch {
    param([scriptblock]$Block)
    $all = @(& $Block 6>&1)
    $shown = @($all | Where-Object { $_ -is [Management.Automation.InformationRecord] })
    $returned = @($all | Where-Object { $_ -isnot [Management.Automation.InformationRecord] })
    if ($returned.Count -ne 1) { throw "expected one return value, got $($returned.Count)" }
    return [pscustomobject]@{ Text = (@($shown | ForEach-Object { "$_" }) -join "`n"); Code = $returned[0] }
}

function Write-File {
    param([string]$Path, [string]$Text = '')
    $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path))
    [IO.File]::WriteAllText($Path, $Text)
}

# Every file below a directory with its time and content.
function Get-Snapshot {
    param([string]$Directory)
    return @(Get-ChildItem -LiteralPath $Directory -Recurse -Force -File | Sort-Object FullName | ForEach-Object {
            "$($_.FullName) $($_.LastWriteTimeUtc.Ticks) $((Get-FileHash -LiteralPath $_.FullName).Hash)"
        }) -join "`n"
}

# --- Fixture: a small fake checkout and fake programs on an otherwise empty PATH

function Add-Tool {
    param([string]$Name, [string]$Output = '', [int]$ExitCode = 0, [string]$ErrorOutput = '', [string]$Directory = $tools)
    $null = [IO.Directory]::CreateDirectory($Directory)
    if (Test-LvkWindows) {
        $lines = @('@echo off', "echo $Name %*>>`"$log`"")
        if ($Output -ne '') { $lines += "echo $Output" }
        if ($ErrorOutput -ne '') { $lines += "echo $ErrorOutput 1>&2" }
        [IO.File]::WriteAllText([IO.Path]::Combine($Directory, "$Name.cmd"), ((($lines + "exit /b $ExitCode") -join "`r`n") + "`r`n"))
    } else {
        $path = [IO.Path]::Combine($Directory, $Name)
        [IO.File]::WriteAllText($path, "#!/bin/sh`necho `"$Name `$*`" >> '$log'`necho '$Output'`necho '$ErrorOutput' >&2`nexit $ExitCode`n")
        & /bin/chmod +x $path
    }
}

function Remove-Tool { param([string]$Name) Get-ChildItem -LiteralPath $tools -Filter "$Name*" -File | Remove-Item }
function Get-Log { if ([IO.File]::Exists($log)) { return [IO.File]::ReadAllText($log) } return '' }
function Set-Variable-Process {
    param([string]$Name, $Value)
    if ($null -eq $Value) { $Value = [NullString]::Value } # Otherwise it becomes an empty string.
    [Environment]::SetEnvironmentVariable($Name, $Value, 'Process')
}

function Set-Pnpm {
    param([string]$Version)
    Add-Tool 'pnpm' $Version
    Write-File ([IO.Path]::Combine($tools, 'node_modules', 'pnpm', 'package.json')) "{`"version`":`"$Version`"}"
}

function Set-Workspace {
    Write-File (Join-LvkPath $fake 'node_modules/.pnpm/lock.yaml') "lockfileVersion: '9.0'`n"
    $null = [IO.Directory]::CreateDirectory((Join-LvkPath $fake 'apps/desktop-tauri/node_modules'))
}

function Add-Tracker {
    param([string]$ConfigDir, [string]$Text = 'tracker', [switch]$WithoutLibrary)
    $tracker = New-LvkTracker $fake $ConfigDir
    Write-File $tracker.Path $Text
    if (-not $WithoutLibrary) { Write-File $tracker.ChecksumLibrary 'library' }
}

function Set-Cache {
    param([string[]]$Extra = @(), [string]$Source = (Join-LvkPath $fake 'native/tracker-core'))
    $lines = @("CMAKE_HOME_DIRECTORY:INTERNAL=$Source", 'CMAKE_CONFIGURATION_TYPES:STRING=Debug;Release;MinSizeRel;RelWithDebInfo') + $Extra
    Write-File (Join-LvkPath $fake 'native/tracker-core/build/CMakeCache.txt') ($lines -join "`n")
}

function Add-Venv {
    param([string]$Path, [string[]]$Skip = @(), [hashtable]$Other = @{}, [string]$Config = "include-system-site-packages = false`nversion = 3.11.9`n")
    Write-File ([IO.Path]::Combine($Path, 'pyvenv.cfg')) $Config
    Write-File ([IO.Path]::Combine($Path, 'Scripts', 'python.exe'))
    $pins = (Get-LvkRequirements $fake).Pins
    foreach ($name in $pins.Keys) {
        if ($Skip -contains $name) { continue }
        $version = $pins[$name]
        if ($Other.ContainsKey($name)) { $version = $Other[$name] }
        Write-File ([IO.Path]::Combine($Path, 'Lib', 'site-packages', "$($name -replace '-', '_')-$version.dist-info", 'METADATA'))
    }
}

function Reset-Fixture {
    if ([IO.Directory]::Exists($work)) { [IO.Directory]::Delete($work, $true) }
    $script:savedDirs = @()
    $script:fake = [IO.Path]::Combine($work, 'check out')
    $script:tools = [IO.Path]::Combine($work, 'to ols')
    $script:log = [IO.Path]::Combine($work, 'calls.log')
    $script:venv = [IO.Path]::Combine($work, 'python environment')
    foreach ($file in @('package.json', '.github/workflows/ci.yml', 'native/tracker-core/CMakeLists.txt',
            'apps/desktop-tauri/src-tauri/Cargo.toml', 'apps/desktop-tauri/mediapipe/requirements-windows-py311.txt',
            'tools/check-native-dev-runtime-adjacency.mjs', 'scripts/windows/doctor.ps1', 'scripts/windows/setup.ps1',
            'scripts/windows/build-native.ps1', 'scripts/windows/lib/common.ps1', 'scripts/windows/lib/prerequisites.ps1',
            'scripts/windows/env.example.bat', 'scripts/windows/lvk-shell.bat')) {
        Write-File (Join-LvkPath $fake $file) ([IO.File]::ReadAllText((Join-LvkPath $repo $file)))
    }
    Write-File (Join-LvkPath $fake 'pnpm-lock.yaml') "lockfileVersion: '9.0'`n"

    foreach ($name in @('PYTHONPATH', 'PYTHONHOME', 'VCPKG_ROOT', 'RUSTUP_TOOLCHAIN', $LvkPythonVariable, $LvkFaceModelVariable,
            $LvkPoseModelVariable, $LvkUpperBodyVariable)) { Set-Variable-Process $name $null }
    Set-Variable-Process 'PATH' $tools
    Set-Variable-Process 'RUSTUP_HOME' ([IO.Path]::Combine($work, 'rustup'))
    Set-Variable-Process 'COREPACK_HOME' ([IO.Path]::Combine($work, 'corepack'))
    Add-Tool 'git' 'git version 2.50.0'
    Add-Tool 'node' 'v22.20.0'
    Add-Tool 'rustc' 'rustc 1.95.0'
    Add-Tool 'cargo' 'cargo 1.95.0'
    Add-Tool 'cmake' 'cmake version 4.2.0'
    Set-Pnpm (Get-LvkRequirements $fake).Pnpm
    Set-Workspace

    # Replaced probes and effects. Nothing below reaches the real system.
    $script:platform = [pscustomobject]@{ Architecture = 'AMD64'; Build = 26200; Edition = 'Client'; Is64BitShell = $true }
    $script:studio = [pscustomobject]@{ Installed = $true; Version = [version]'17.14.0' }
    $script:sdk = [version]'10.0.26100.0'
    $script:webview = [version]'140.0.0'
    $script:python = $null
    $script:pythonWorks = $true
    $script:answers = @()
    $script:calls = New-Object 'Collections.Generic.List[object]'
    $script:onRun = { return 0 }
    $script:capabilities = "LVK native runtime capabilities`nopencvCameraSupport=false`n"
}

# script: because the callers have local variables of the same names.
function Get-LvkSavedToolDirectories { return $script:savedDirs }
function Get-LvkPlatform { return $script:platform }
function Get-LvkVisualStudio { return $script:studio }
function Get-LvkWindowsSdkVersion { return $script:sdk }
function Get-LvkWebView2Version { return $script:webview }
function Get-LvkBasePython { return $script:python }
function Test-LvkBasePython { param([string]$Path) return $script:pythonWorks }
function Read-LvkAnswer {
    param([string]$Question)
    if ($script:answers.Count -eq 0) { throw "unexpected question: $Question" }
    $answer, $rest = $script:answers
    $script:answers = @($rest)
    return $answer
}
function Invoke-LvkVisible {
    param([string]$File, [string[]]$Arguments, [string]$WorkingDirectory, [hashtable]$Environment = $null, $OutputLines = $null)
    $call = [pscustomobject]@{ File = $File; Name = [IO.Path]::GetFileNameWithoutExtension($File); Line = ($Arguments -join ' ')
        Arguments = $Arguments; Directory = $WorkingDirectory; Environment = $Environment; OutputLines = $OutputLines }
    $script:calls.Add($call)
    return & $script:onRun $call
}
# The fake tracker is no real program, so its answer is given here.
function Invoke-LvkCapture {
    param([string]$File, [string[]]$Arguments = @(), [string]$WorkingDirectory = (Get-LvkNeutralDirectory), [hashtable]$Environment = $null, [int]$TimeoutSeconds = 60)
    if ([IO.Path]::GetFileName($File) -eq (Get-LvkTrackerName)) {
        Assert-Equal '--print-runtime-capabilities' ($Arguments -join ' ')
        return [pscustomobject]@{ ExitCode = 0; Output = $script:capabilities; PrivateError = '' }
    }
    return & $originalCapture -File $File -Arguments $Arguments -WorkingDirectory $WorkingDirectory -Environment $Environment -TimeoutSeconds $TimeoutSeconds
}

function Get-Check { param([string]$Id, [string]$Workflow = 'Simulation') return @(Get-LvkChecks $fake $Workflow | Where-Object { $_.Id -eq $Id })[0] }
function Assert-Check {
    param([string]$Id, [string]$Status, [string]$Workflow = 'Simulation')
    $check = Get-Check $Id $Workflow
    if ($null -eq $check) { throw "no check $Id" }
    if ($check.Status -ne $Status) { throw "expected $Id to be $Status, got $($check.Status): $($check.Detail)" }
}
function Invoke-Setup {
    param([string]$Workflow = 'Simulation', [string]$VenvPath = '', [switch]$DryRun)
    return Watch { Invoke-LvkSetup $fake $Workflow $VenvPath '' $DryRun.IsPresent }
}
function Invoke-Build {
    param([string]$Configuration = 'Release', [switch]$OpenCV, [string]$Toolchain = '', [switch]$VerifyOnly)
    return Watch { Invoke-LvkNativeBuild $fake $Configuration $OpenCV.IsPresent $Toolchain 'x64-windows' $VerifyOnly.IsPresent }
}
# A CMake that configures and builds the requested configuration.
function Use-WorkingCMake {
    param([string]$Support = 'OFF', [string]$CacheLine = 'CMAKE_DISABLE_FIND_PACKAGE_OpenCV:UNINITIALIZED=ON')
    $script:support = $Support
    $script:cacheLine = $CacheLine
    $script:onRun = {
        param($Call)
        if ($Call.Arguments[0] -eq '-S') {
            $Call.OutputLines.Add("--   LVK OpenCV camera support: $support (components: core + videoio)")
            Set-Cache @($cacheLine)
        } else {
            Add-Tracker ($Call.Arguments[3]) 'new build'
        }
        return 0
    }
}

# Spellings that ValidateSet accepts for each workflow, and the checks that tell
# the workflows apart: a present one, and the SKIP entry for what is left out.
$workflowCases = @(
    @{ Name = 'Simulation'; Spellings = @('Simulation', 'simulation', 'SIMULATION', 'sImuLation'); Has = @('workspace'); Lacks = @('cmake'); Skips = 'native' }
    @{ Name = 'NativeDummy'; Spellings = @('NativeDummy', 'nativedummy', 'NATIVEDUMMY', 'nativeDummy'); Has = @('cmake', 'tracker'); Lacks = @('python'); Skips = 'camera' }
    @{ Name = 'Camera'; Spellings = @('Camera', 'camera', 'CAMERA', 'cAmErA'); Has = @('cmake', 'tracker', 'python', 'face-model'); Lacks = @('pose-model'); Skips = 'upper-body' }
    @{ Name = 'UpperBody'; Spellings = @('UpperBody', 'upperbody', 'UPPERBODY', 'upperBody')
        Has = @('cmake', 'tracker', 'python', 'face-model', 'pose-model', 'upper-body-opt-in'); Lacks = @('native', 'camera'); Skips = 'camera-access'
    }
)
$unknownWorkflows = @('', ' Camera', 'Cameras', 'Upper Body', 'Simulation,Camera', '0', '-1')

try {
    # --- The mirrored constants agree with their source ---------------------

    Test 'executable search order equals executable.rs' {
        $source = Get-LvkFileMatch $repo 'apps/desktop-tauri/src-tauri/src/native_runtime/executable.rs' 'const CONFIG_DIRS: \[&str; \d+\] = \[([^\]]*)\]'
        Assert-Equal ($source -replace '[\s"]', '') ($LvkBuildConfigDirs -join ',')
    }
    Test 'variables, Python, and MediaPipe equal the camera route' {
        $directory = 'apps/desktop-tauri/src-tauri/src/native_runtime'
        foreach ($pair in @(@('PYTHON_ENV', $LvkPythonVariable), @('MODEL_ENV', $LvkFaceModelVariable),
                @('POSE_MODEL_ENV', $LvkPoseModelVariable), @('UPPER_BODY_OPT_IN_ENV', $LvkUpperBodyVariable))) {
            Assert-Equal (Get-LvkFileMatch $repo "$directory/camera.rs" "pub const $($pair[0]): &str = `"(\w+)`"") $pair[1]
            Assert-Match "(?m)^(rem )?set `"$($pair[1])=" ([IO.File]::ReadAllText((Join-LvkPath $repo 'scripts/windows/env.example.bat')))
        }
        Assert-Equal (Get-LvkFileMatch $repo "$directory/mediapipe_package.rs" 'python: "([\d.]+)\."') $LvkPythonSeries
        Assert-Equal (Get-LvkFileMatch $repo "$directory/mediapipe_package.rs" 'dist_info: "mediapipe-([\d.]+)\.dist-info"') (Get-LvkRequirements $repo).Pins['mediapipe']
        Assert-Equal (Get-LvkFileMatch $repo "$directory/mediapipe_package.rs" 'REDIRECTING_ENV: \[&str; 2\] = \[(.*)\]') '"PYTHONPATH", "PYTHONHOME"'
        Assert-Equal (Get-LvkFileMatch $repo "$directory/camera.rs" 'CHECKSUM_LIBRARY: &str = "(.*)"') 'lvk-fnv1a32.dll'
    }
    Test 'upper-body build and pnpm requirement are current' {
        Assert-Equal (Get-LvkFileMatch $repo 'native/tracker-core/src/windows_multi_region_prerequisite.h' 'kWindowsClientMinimumBuild = (\d+)') $LvkUpperBodyMinimumBuild
        # If this fails, read engines.node of the new pnpm release again.
        Assert-Equal (Get-LvkRequirements $repo).Pnpm $LvkPnpmNodeMinimum.Pnpm
    }
    Test 'workspace Node.js minimum fits the locked packages that set it' {
        # Every locked version of the two packages that need the newest Node.js,
        # with its engines.node. The ranges are compared as they are written and
        # never interpreted: a person decides what a changed one means.
        $reviewed = @("hashery@1.5.1 node: '>=20'", "hashery@3.0.6 node: '>=22.18'", 'hookified@1.15.1', "hookified@3.3.1 node: '>=22.18.0'")
        $entry = '(?m)^  ((?:hashery|hookified)@[^:\s]+):\r?\n    resolution: [^\r\n]*(?:\r?\n    engines: \{([^\r\n]*)\})?'
        $locked = @([regex]::Matches([IO.File]::ReadAllText((Join-LvkPath $repo 'pnpm-lock.yaml')), $entry) |
                ForEach-Object { "$($_.Groups[1].Value) $($_.Groups[2].Value)".Trim() })
        if (($locked -join '; ') -cne ($reviewed -join '; ')) {
            throw ("pnpm-lock.yaml now has [$($locked -join '; ')], reviewed was [$($reviewed -join '; ')]. Read these ranges, " +
                'set LvkWorkspaceNodeMinimum in prerequisites.ps1 and the version in both READMEs to a Node.js that fits all of them, then update the list in this test.')
        }
        Assert-Equal '22.18.0' $LvkWorkspaceNodeMinimum
    }
    Test 'scripts stay ASCII, parse, and use no PowerShell 7 syntax' {
        $newer = @('AndAnd', 'OrOr', 'QuestionQuestion', 'QuestionQuestionEquals', 'QuestionDot', 'QuestionLBracket', 'QuestionMark')
        foreach ($file in Get-ChildItem -LiteralPath $scripts -Recurse -File | Where-Object { @('.ps1', '.bat') -contains $_.Extension -and $_.Name -ne 'env.local.bat' }) {
            if ([IO.File]::ReadAllText($file.FullName) -match '[^\x00-\x7F]') { throw "$($file.Name) is not ASCII" }
            if ($file.Extension -ne '.ps1') { continue }
            $tokens = $null; $errors = $null
            $null = [Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errors)
            Assert-Equal 0 $errors.Count
            foreach ($token in $tokens) { if ($newer -contains "$($token.Kind)") { throw "$($file.Name):$($token.Extent.StartLineNumber) uses $($token.Kind)" } }
        }
    }
    Test 'scripts call no download, persistence, or evaluation command' {
        $forbidden = 'Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|WebClient|HttpClient|Invoke-Expression|Set-ExecutionPolicy|\bsetx\b|\breg(\.exe)? add\b|SetEnvironmentVariable|Set-ItemProperty|New-ItemProperty|Remove-Item'
        foreach ($name in @('doctor.ps1', 'setup.ps1', 'build-native.ps1', 'lib/common.ps1', 'lib/prerequisites.ps1', 'env.example.bat', 'lvk-shell.bat')) {
            Assert-NoMatch $forbidden ([IO.File]::ReadAllText((Join-LvkPath $scripts $name)))
        }
    }
    Test 'Git ignores env.local.bat but not the template' {
        Set-Variable-Process 'PATH' $originalPath
        $git = Find-LvkTool 'git'
        if ($null -eq $git -or -not (Test-Path -LiteralPath (Join-LvkPath $repo '.git'))) { Write-Host '         (skipped: needs git and a clone)'; return }
        $local = Invoke-LvkCapture $git @('check-ignore', '-v', 'scripts/windows/env.local.bat') -WorkingDirectory $repo
        Assert-Match '^\.gitignore:\d+:/scripts/windows/env\.local\.bat\s' $local.Output
        Assert-Equal 1 (Invoke-LvkCapture $git @('check-ignore', 'scripts/windows/env.example.bat') -WorkingDirectory $repo).ExitCode
    }

    # --- Processes ----------------------------------------------------------

    Test 'arguments reach a program unchanged' {
        $echo = [IO.Path]::Combine($work, 'echo args.ps1')
        Write-File $echo 'foreach ($a in $args) { [Console]::Out.WriteLine("<$a>") }'
        $values = @('plain', 'two words', 'C:\ends with\', 'a"b', 'c\"d e', 'X=C:/a b/c.cmake', '')
        $run = Invoke-LvkCapture $shell (@('-NoProfile', '-NonInteractive', '-File', $echo) + $values)
        # -File gives PowerShell the values as they are, except leading dashes.
        Assert-Equal ((@($values | ForEach-Object { "<$_>" })) -join '|') (@($run.Output -split "\r?\n" | Where-Object { $_ -ne '' }) -join '|')
    }
    Test 'a program that cannot start has no exit code' {
        Assert-Equal '' (Invoke-LvkCapture ([IO.Path]::Combine($work, 'nothing.exe'))).ExitCode
        Assert-Equal '-1' (Watch { & $originalVisible -File ([IO.Path]::Combine($work, 'nothing.exe')) -Arguments @() -WorkingDirectory $work }).Code
    }
    Test 'exit codes, collected output, and child-only environment changes' {
        $child = [IO.Path]::Combine($work, 'child.ps1')
        Write-File $child '[Console]::Out.WriteLine("home=[$env:PYTHONHOME] extra=[$env:LVK_TEST_EXTRA]"); exit 7'
        Set-Variable-Process 'PYTHONHOME' 'x'
        $lines = New-Object 'Collections.Generic.List[string]'
        $run = Watch { & $originalVisible -File $shell -Arguments @('-NoProfile', '-NonInteractive', '-File', $child) -WorkingDirectory $work -Environment @{ PYTHONHOME = $null; LVK_TEST_EXTRA = 'a b' } -OutputLines $lines }
        Assert-Equal 7 $run.Code
        Assert-Match 'home=\[\] extra=\[a b\]' ($lines -join "`n")
        Assert-Equal 'x' $env:PYTHONHOME
        Assert-Equal '' ([string]$env:LVK_TEST_EXTRA)
    }

    # --- Doctor -------------------------------------------------------------

    Test 'doctor: simulation passes without any native or camera prerequisite' {
        Remove-Tool 'cmake'
        $run = Watch { Invoke-LvkDoctor $fake 'Simulation' }
        Assert-NoMatch '\[(WARN|FAIL|UNKNOWN)\]' $run.Text
        Assert-Match '\[SKIP\] Native Core and camera' $run.Text
        Assert-Equal 0 $run.Code
    }
    Test 'doctor: missing required tools fail with a remedy, missing Git only warns' {
        foreach ($name in @('git', 'node', 'pnpm', 'rustc', 'cargo')) { Remove-Tool $name }
        $script:studio = [pscustomobject]@{ Installed = $false; Version = $null }
        $script:sdk = $null; $script:webview = $null
        [IO.Directory]::Delete((Join-LvkPath $fake 'node_modules'), $true)
        foreach ($id in @('node', 'pnpm', 'rust', 'msvc', 'windows-sdk', 'webview2', 'workspace')) {
            Assert-Check $id 'FAIL'
            Assert-Match '\w' (Get-Check $id).Fix
        }
        Assert-Check 'git' 'WARN'
        Assert-Equal 1 (Watch { Invoke-LvkDoctor $fake 'Simulation' }).Code
    }
    Test 'doctor: versions are compared with CI and with real minimums' {
        foreach ($case in @(@('v22.20.0', 'PASS'), @('v22.12.0', 'FAIL'), @('v20.19.0', 'FAIL'), @('v24.1.0', 'WARN'), @('nonsense', 'UNKNOWN'),
                @('v22.13.0', 'FAIL'), @('v22.17.0', 'FAIL'), @('v22.17.9', 'FAIL'), @('v22.18.0', 'PASS'), @('v22.18.1', 'PASS'), @('v22.24.0', 'PASS'))) {
            Add-Tool 'node' $case[0]; Assert-Check 'node' $case[1]
        }
        Assert-Check 'pnpm' 'PASS'
        foreach ($case in @(@('10.28.0', 'WARN'), @('12.0.0', 'WARN'), @('9.15.0', 'FAIL'), @('11.5.0', 'WARN'), @('11.29.1', 'WARN'), @('11.29.2', 'PASS'))) {
            Set-Pnpm $case[0]; Assert-Check 'pnpm' $case[1]
        }
        foreach ($case in @(@('rustc 1.92.0', 'PASS'), @('rustc 1.91.1', 'FAIL'))) { Add-Tool 'rustc' $case[0]; Assert-Check 'rust' $case[1] }
        foreach ($case in @(@('3.15.7', 'FAIL'), @('3.20.0', 'WARN'), @('3.21.0', 'PASS'))) { Add-Tool 'cmake' "cmake version $($case[0])"; Assert-Check 'cmake' $case[1] 'NativeDummy' }
        $script:studio = [pscustomobject]@{ Installed = $true; Version = $null }
        Assert-Check 'msvc' 'FAIL'
        Assert-Equal $false (Get-Check 'msvc').Missing
    }
    Test 'doctor: the higher of two independent Node.js minimums decides and is named' {
        $workspace = 'LVK development dependencies require Node\.js 22\.18\.0 or newer$'
        # Above the minimum of pnpm, below the one of the workspace.
        Add-Tool 'node' 'v22.17.0'
        Assert-Match "^22\.17\.0; $workspace" (Get-Check 'node').Detail
        Assert-Match 'latest Node\.js 22 .*https://nodejs\.org' (Get-Check 'node').Fix
        Assert-Equal $false (Get-Check 'node').Missing
        $pinned = $LvkPnpmNodeMinimum.Node
        try {
            $LvkPnpmNodeMinimum.Node = [version]'22.19'
            Add-Tool 'node' 'v22.18.0'
            Assert-Match "^22\.18\.0; pnpm $([regex]::Escape($LvkPnpmNodeMinimum.Pnpm)) requires Node\.js 22\.19 or newer$" (Get-Check 'node').Detail
            # Another pnpm has an unknown minimum; the workspace keeps its own.
            Write-File (Join-LvkPath $fake 'package.json') '{"name":"local-virtual-kit","packageManager":"pnpm@11.99.0"}'
            Assert-Check 'node' 'PASS'
            Add-Tool 'node' 'v22.17.9'
            Assert-Match "^22\.17\.9; $workspace" (Get-Check 'node').Detail
        } finally {
            $LvkPnpmNodeMinimum.Node = $pinned
        }
    }
    Test 'doctor: never runs pnpm, a rustup proxy, or a version manager' {
        $rustup = $env:RUSTUP_HOME
        Write-File ([IO.Path]::Combine($rustup, 'settings.toml')) "default_host_triple = `"x86_64-pc-windows-msvc`"`ndefault_toolchain = `"stable-x86_64-pc-windows-msvc`"`n[overrides]`n"
        Add-Tool 'rustup' 'rustup'
        Assert-Check 'rust' 'FAIL'
        $bin = [IO.Path]::Combine($rustup, 'toolchains', 'stable-x86_64-pc-windows-msvc', 'bin')
        Add-Tool 'rustc' 'rustc 1.93.0' -Directory $bin
        Add-Tool 'cargo' 'cargo 1.93.0' -Directory $bin
        Assert-Match '^1\.93\.0' (Get-Check 'rust').Detail
        Assert-NoMatch '(?m)^(pnpm|cargo|rustup)' (Get-Log)
        Assert-Equal 1 ([regex]::Matches((Get-Log), '(?m)^rustc').Count)

        [IO.File]::Delete($log)
        $volta = [IO.Path]::Combine($work, 'Volta')
        Add-Tool 'node' 'v22.20.0' -Directory $volta
        Set-Variable-Process 'PATH' "$volta$([IO.Path]::PathSeparator)$tools"
        Assert-Check 'node' 'UNKNOWN'
        Assert-Match '22\.18\.0 or newer' (Get-Check 'node').Fix
        Assert-NoMatch '(?m)^node' (Get-Log)
        Assert-Equal 3 (Watch { Invoke-LvkDoctor $fake 'Simulation' }).Code
    }
    Test 'doctor: a rustup override of the checkout wins' {
        $rustup = $env:RUSTUP_HOME
        Add-Tool 'rustup'
        Write-File ([IO.Path]::Combine($rustup, 'settings.toml')) "default_toolchain = `"old`"`n[overrides]`n'\\?\$fake' = `"new`"`n'$fake-other' = `"old`"`n"
        foreach ($pair in @(@('old', '1.80.0'), @('new', '1.94.0'))) {
            foreach ($name in @('rustc', 'cargo')) { Add-Tool $name "$name $($pair[1])" -Directory ([IO.Path]::Combine($rustup, 'toolchains', $pair[0], 'bin')) }
        }
        Assert-Match '^1\.94\.0' (Get-Check 'rust').Detail
        Set-Variable-Process 'RUSTUP_TOOLCHAIN' 'old'
        Assert-Match '^1\.80\.0' (Get-Check 'rust').Detail
    }
    Test 'doctor: a Corepack shim is read, not run' {
        [IO.Directory]::Delete([IO.Path]::Combine($tools, 'node_modules'), $true)
        Add-Tool 'pnpm' 'node corepack pnpm.js'
        Assert-Check 'pnpm' 'WARN'
        $null = [IO.Directory]::CreateDirectory([IO.Path]::Combine($env:COREPACK_HOME, 'v1', 'pnpm', '11.5.0'))
        Assert-Check 'pnpm' 'WARN'
        $null = [IO.Directory]::CreateDirectory([IO.Path]::Combine($env:COREPACK_HOME, 'v1', 'pnpm', (Get-LvkRequirements $fake).Pnpm))
        Assert-Check 'pnpm' 'PASS'
        Assert-NoMatch 'pnpm' (Get-Log)
    }
    Test 'doctor: workspace packages must match the lockfile' {
        Assert-Check 'workspace' 'PASS'
        Write-File (Join-LvkPath $fake 'pnpm-lock.yaml') "lockfileVersion: '9.0'`r`n"
        Assert-Check 'workspace' 'PASS'
        Write-File (Join-LvkPath $fake 'pnpm-lock.yaml') "lockfileVersion: '10.0'`n"
        Assert-Check 'workspace' 'FAIL'
    }
    Test 'doctor: platform limits' {
        $script:platform.Build = 26100
        Assert-Check 'platform' 'PASS' 'Camera'
        Assert-Check 'platform' 'FAIL' 'UpperBody'
        $script:platform.Build = 19045
        Assert-Check 'platform' 'WARN'
        $script:platform.Build = 26200; $script:platform.Edition = 'Server'
        Assert-Check 'platform' 'FAIL' 'UpperBody'
        $script:platform = $null
        Assert-Check 'platform' 'FAIL'
    }
    Test 'doctor: camera prerequisites, with spaces in every path' {
        foreach ($id in @('tracker', 'python', 'face-model')) { Assert-Check $id 'FAIL' 'Camera' }
        Add-Venv $venv
        Set-Variable-Process $LvkPythonVariable ([IO.Path]::Combine($venv, 'Scripts', 'python.exe'))
        Set-Variable-Process $LvkFaceModelVariable ([IO.Path]::Combine($work, 'face model.task'))
        Assert-Check 'face-model' 'FAIL' 'Camera'
        Write-File $env:LVK_MEDIAPIPE_MODEL_ASSET_PATH 'model'
        Set-Cache; Add-Tracker 'Release'
        Add-Tool 'node' 'v22.20.0 native-dev-runtime-adjacency: PASS'
        $run = Watch { Invoke-LvkDoctor $fake 'Camera' }
        Assert-NoMatch '\[(WARN|FAIL|UNKNOWN)\]' $run.Text
        Assert-Equal 0 $run.Code
        Assert-Match '--config Release' (Get-Log)
        Set-Variable-Process 'PYTHONPATH' 'x'
        Assert-Check 'python' 'FAIL' 'Camera'
    }
    Test 'doctor: upper body needs its model and exactly 1' {
        foreach ($value in @($null, '0', 'true', ' 1')) {
            Set-Variable-Process $LvkUpperBodyVariable $value
            Assert-Check 'upper-body-opt-in' 'FAIL' 'UpperBody'
        }
        Set-Variable-Process $LvkUpperBodyVariable '1'
        Assert-Check 'upper-body-opt-in' 'PASS' 'UpperBody'
        Assert-Check 'pose-model' 'FAIL' 'UpperBody'
        Assert-Check 'upper-body' 'SKIP' 'Camera'
    }
    Test 'doctor: virtual environments that LVK Studio would refuse' {
        $requirements = Get-LvkRequirements $fake
        $cases = @(
            @('Ready', @{}), @('Incomplete', @{ Skip = @('numpy') }), @('Incompatible', @{ Other = @{ mediapipe = '0.10.35' } }),
            @('Incompatible', @{ Config = "include-system-site-packages = true`nversion = 3.11.9`n" }),
            @('Incompatible', @{ Config = "include-system-site-packages = false`nversion = 3.12.1`n" }))
        foreach ($case in $cases) {
            if ([IO.Directory]::Exists($venv)) { [IO.Directory]::Delete($venv, $true) }
            $extra = $case[1]
            Add-Venv $venv @extra
            Assert-Equal $case[0] (Get-LvkVenvState $venv $requirements).Name
        }
        Assert-Equal 'Absent' (Get-LvkVenvState ([IO.Path]::Combine($work, 'none')) $requirements).Name
        Assert-Equal 'Incompatible' (Get-LvkVenvState $tools $requirements).Name
    }
    Test 'doctor: shadowed executables, checksum library, and runtime DLLs' {
        Set-Cache; Add-Tracker 'Release' -WithoutLibrary
        Assert-Check 'tracker' 'PASS' 'NativeDummy'
        Assert-Check 'checksum-library' 'FAIL' 'Camera'
        Add-Tool 'node' 'v22.20.0' -ErrorOutput 'native-dev-runtime-adjacency: FAIL (nonzero-exit)'
        Assert-Equal 'nonzero-exit' (Get-Check 'opencv-runtime' 'Camera').Detail
        Add-Tool 'node' 'v22.20.0'
        Assert-Check 'opencv-runtime' 'UNKNOWN' 'Camera'
        Add-Tracker 'Debug'
        $check = Get-Check 'tracker' 'NativeDummy'
        Assert-Equal 'WARN' $check.Status
        Assert-Match 'starts native/tracker-core/build/Debug/' $check.Detail
        Assert-Match 'build/Release/' $check.Fix
    }
    Test 'doctor: changes no file and prints no private value' {
        Add-Venv $venv -Skip @('numpy')
        Set-Variable-Process $LvkPythonVariable ([IO.Path]::Combine($venv, 'Scripts', 'python.exe'))
        Set-Variable-Process $LvkFaceModelVariable ([IO.Path]::Combine($work, 'missing.task'))
        Set-Variable-Process 'VCPKG_ROOT' ([IO.Path]::Combine($work, 'vcpkg'))
        Set-Cache; Add-Tracker 'Release'; Add-Tracker 'Debug'
        Add-Tool 'node' 'v22.20.0' -ErrorOutput "cannot open private-marker"
        Add-Tool 'git' 'private-marker' -ExitCode 3 -ErrorOutput 'private-marker'
        [IO.File]::Delete($log)
        $before = Get-Snapshot $work
        $run = Watch { Invoke-LvkDoctor $fake 'UpperBody' }
        [IO.File]::Delete($log) # Written by the fake tools themselves.
        Assert-Equal $before (Get-Snapshot $work)
        Assert-NoMatch 'private-marker' $run.Text
        Assert-Equal 1 $run.Code
    }
    Test 'doctor: works as a script from another directory, and reports its own failure' {
        $path = Join-LvkPath $fake 'scripts/windows/doctor.ps1'
        $arguments = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', $path)
        $run = Invoke-LvkCapture $shell $arguments -WorkingDirectory $work
        Assert-Match '\[PASS\] Node\.js: 22\.20\.0' $run.Output
        Assert-NoMatch 'private-marker' ($run.Output + $run.PrivateError)
        Write-File (Join-LvkPath $fake 'package.json') '{"name":"other"}'
        $run = Invoke-LvkCapture $shell $arguments -WorkingDirectory $work
        Assert-Equal 2 $run.ExitCode
        Assert-NoMatch 'private-marker' ($run.Output + $run.PrivateError)
    }

    Test 'doctor: every spelling of a workflow runs the same checks' {
        # Below the minimum of UpperBody, so its platform check differs too.
        $script:platform.Build = 26100
        foreach ($case in $workflowCases) {
            $expected = @(Get-LvkChecks $fake $case.Name)
            foreach ($id in $case.Has) { Assert-Equal 1 @($expected | Where-Object { $_.Id -eq $id -and $_.Status -ne 'SKIP' }).Count }
            foreach ($id in $case.Lacks) { Assert-Equal 0 @($expected | Where-Object { $_.Id -eq $id }).Count }
            Assert-Equal 'SKIP' @($expected | Where-Object { $_.Id -eq $case.Skips })[0].Status
            foreach ($spelling in $case.Spellings) {
                Assert-Equal (ConvertTo-Json $expected -Compress) (ConvertTo-Json @(Get-LvkChecks $fake $spelling) -Compress)
                Assert-Equal (Watch { Invoke-LvkDoctor $fake $case.Name }).Code (Watch { Invoke-LvkDoctor $fake $spelling }).Code
            }
        }
    }
    Test 'doctor: an unknown workflow is an error, not a simulation' {
        foreach ($name in $unknownWorkflows) {
            $message = ''
            try { $null = Get-LvkChecks $fake $name } catch { $message = $_.Exception.Message }
            Assert-Match 'Unknown workflow' $message
        }
    }
    Test 'doctor: the script accepts any case and rejects other workflows' {
        $script = Join-LvkPath $fake 'scripts/windows/doctor.ps1'
        $runs = @(foreach ($name in @('Camera', 'cAmErA', 'Cameras')) {
                Invoke-LvkCapture $shell @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', $script, '-Workflow', $name) -WorkingDirectory $work
            })
        Assert-Match 'Face Landmarker model' $runs[0].Output
        Assert-Equal 1 $runs[0].ExitCode
        Assert-Equal $runs[0].ExitCode $runs[1].ExitCode
        Assert-Equal $runs[0].Output.ToLowerInvariant() $runs[1].Output.ToLowerInvariant()
        Assert-Equal 1 $runs[2].ExitCode
        Assert-NoMatch '\[PASS\]' $runs[2].Output
    }

    # --- Setup --------------------------------------------------------------

    Test 'setup: a compatible environment needs nothing, again and again' {
        foreach ($round in 1..2) {
            $before = Get-Snapshot $fake
            $run = Invoke-Setup
            Assert-Equal 0 $run.Code
            Assert-Match 'Nothing to do' $run.Text
            Assert-Equal 0 $calls.Count
            Assert-Equal $before (Get-Snapshot $fake)
        }
    }
    Test 'setup: a dry run shows commands, network, and elevation, and does nothing' {
        [IO.Directory]::Delete((Join-LvkPath $fake 'node_modules'), $true)
        Remove-Tool 'cmake'; Add-Tool 'winget'
        [IO.File]::Delete($log)
        $before = Get-Snapshot $fake
        $run = Invoke-Setup 'Camera' $venv -DryRun
        Assert-Equal 0 $run.Code
        foreach ($text in @('winget install --id Kitware\.CMake --exact', 'Network: +yes', 'Administrator: +yes', 'pnpm install --frozen-lockfile',
                'Dry run: nothing was changed', 'copy scripts\\windows\\env\.example\.bat')) { Assert-Match $text $run.Text }
        Assert-Equal 0 $calls.Count
        Assert-NoMatch 'winget' (Get-Log)
        Assert-Equal $before (Get-Snapshot $fake)
        Assert-NoMatch 'private-marker' $run.Text
    }
    Test 'setup: only an explicit yes runs a step' {
        [IO.Directory]::Delete((Join-LvkPath $fake 'node_modules'), $true)
        foreach ($answer in @('', 'q')) {
            $script:answers = @($answer)
            Assert-Equal 3 (Invoke-Setup).Code
            Assert-Equal 0 $calls.Count
        }
        $script:answers = @('y')
        $script:onRun = { Set-Workspace; return 0 }
        Assert-Equal 0 (Invoke-Setup).Code
        Assert-Equal 'pnpm install --frozen-lockfile' "$($calls[0].Name) $($calls[0].Line)"
        Assert-Equal $fake $calls[0].Directory
        Assert-Equal 0 (Invoke-Setup).Code
        Assert-Equal 1 $calls.Count
    }
    Test 'setup: the end of the input is no consent' {
        $script = [IO.Path]::Combine($work, 'ask.ps1')
        Write-File $script ". '$(Join-LvkPath $repo 'scripts/windows/setup.ps1')'`n[Console]::Out.WriteLine(`"answer=[`$(Read-LvkAnswer 'Run?')]`")"
        foreach ($mode in @('-NoProfile', '-NonInteractive')) {
            $run = Invoke-LvkCapture $shell @('-NoLogo', $mode, '-ExecutionPolicy', 'RemoteSigned', '-File', $script)
            Assert-Match 'answer=\[q?\]' $run.Output
        }
    }
    Test 'setup: cancelling keeps finished steps and names the rest' {
        [IO.Directory]::Delete((Join-LvkPath $fake 'node_modules'), $true)
        $script:python = 'base python'
        $script:answers = @('y', 'q')
        $run = Invoke-Setup 'Camera' $venv
        Assert-Equal 3 $run.Code
        Assert-Equal 1 $calls.Count
        Assert-Match 'Finished now:\s+- Install the workspace packages\s+Declined:\s+- Create the Python virtual environment\s+- Install the pinned MediaPipe' $run.Text
        Assert-Equal $false ([IO.File]::Exists((Join-LvkPath $fake 'scripts/windows/env.local.bat')))
    }
    Test 'setup: a failed step ends the run' {
        [IO.Directory]::Delete((Join-LvkPath $fake 'node_modules'), $true)
        $script:answers = @('y')
        $script:onRun = { return 9 }
        $run = Invoke-Setup 'Camera'
        Assert-Equal 1 $run.Code
        Assert-Match 'failed \(exit code 9\)' $run.Text
        Assert-Match 'pnpm.cmd install --frozen-lockfile --network-concurrency=4 --fetch-timeout=600000 --fetch-retries=5' $run.Text
        Assert-Equal 1 $calls.Count
    }
    Test 'setup: saved PATH prevents redundant Rust and CMake installs without changing the shell' {
        Add-Tool 'winget'
        $script:savedDirs = @([IO.Path]::Combine($work, 'saved tools'))
        foreach ($name in @('rustc', 'cargo', 'cmake')) {
            Remove-Tool $name
            Write-File ([IO.Path]::Combine($savedDirs[0], "$name.exe")) 'not executable'
        }
        $before = $env:PATH
        foreach ($id in @('rust', 'cmake')) {
            $check = Get-Check $id 'NativeDummy'
            Assert-Equal 'FAIL' $check.Status
            Assert-Equal $false $check.Missing
            Assert-Match 'saved PATH' $check.Detail
        }
        $run = Invoke-Setup 'NativeDummy'
        Assert-Equal 1 $run.Code
        Assert-Match 'Close all terminal windows' $run.Text
        Assert-NoMatch 'winget install|private-marker' $run.Text
        Assert-Equal 0 $calls.Count
        Assert-Equal $before $env:PATH
    }
    Test 'setup: absent files on saved PATH still allow installation, MSVC before Rust' {
        Add-Tool 'winget'
        $script:savedDirs = @([IO.Path]::Combine($work, 'missing'))
        $script:studio = [pscustomobject]@{ Installed = $false; Version = $null }
        Remove-Tool 'rustc'; Remove-Tool 'cargo'; Remove-Tool 'cmake'
        $run = Invoke-Setup 'NativeDummy' -DryRun
        Assert-Match '(?s)Microsoft[.]VisualStudio[.]2022[.]BuildTools.*Rustlang[.]Rustup.*Kitware[.]CMake' $run.Text
        Assert-Equal 0 $calls.Count
    }
    Test 'setup: missing tools are offered, unsuitable ones are left alone' {
        Add-Tool 'winget'; Add-Tool 'npm'
        Remove-Tool 'rustc'; Remove-Tool 'pnpm'
        [IO.Directory]::Delete([IO.Path]::Combine($tools, 'node_modules'), $true)
        Add-Tool 'node' 'v20.1.0'
        # Rust does not need Node.js, so it is still offered; pnpm is not.
        $script:answers = @('y')
        $run = Invoke-Setup
        Assert-Equal 4 $run.Code
        Assert-Equal 1 $calls.Count
        Assert-Equal 'winget install --id Rustlang.Rustup --exact --source winget --no-upgrade' "$($calls[0].Name) $($calls[0].Line)"
        Assert-Match 'Fix by hand first[^\n]*\n  - Node\.js: 20\.1\.0' $run.Text
        Assert-NoMatch 'OpenJS|npm install' $run.Text
    }
    Test 'setup: pnpm is offered only for a suitable Node.js' {
        Add-Tool 'npm'
        Remove-Tool 'pnpm'
        [IO.Directory]::Delete([IO.Path]::Combine($tools, 'node_modules'), $true)
        [IO.Directory]::Delete((Join-LvkPath $fake 'node_modules'), $true)
        foreach ($version in @('20.1.0', '22.17.9')) {
            Add-Tool 'node' "v$version"
            $before = Get-Snapshot $work
            foreach ($dryRun in @($true, $false)) {
                # A question would fail the test: no answer is prepared.
                $run = Invoke-Setup -DryRun:$dryRun
                Assert-Equal ([int](-not $dryRun)) $run.Code
                Assert-Match "Fix by hand first[^\n]*\n  - Node\.js: $([regex]::Escape($version)); .*22\.18\.0 or newer\. Install the latest Node\.js 22" $run.Text
                Assert-Match 'pnpm: run setup again when a suitable Node\.js is in place' $run.Text
                Assert-NoMatch 'Planned steps|npm install' $run.Text
            }
            Assert-Equal 0 $calls.Count
            Assert-NoMatch '(?m)^npm' (Get-Log)
            [IO.File]::Delete($log) # Written by the fake tools themselves.
            Assert-Equal $before (Get-Snapshot $work)
        }
        # Suitable, and a newer major version that is only a warning.
        foreach ($version in @('v22.18.0', 'v24.1.0')) {
            Add-Tool 'node' $version
            $calls.Clear()
            Assert-Match 'npm install --global pnpm@11\.29\.2' (Invoke-Setup -DryRun).Text
            $script:answers = @('')
            Assert-Equal 3 (Invoke-Setup).Code
            Assert-Equal 0 $calls.Count
            $script:answers = @('y')
            $run = Invoke-Setup
            Assert-Equal 4 $run.Code
            Assert-Equal 1 $calls.Count
            Assert-Equal 'npm install --global pnpm@11.29.2' "$($calls[0].Name) $($calls[0].Line)"
            Assert-Match 'Workspace packages: run setup again' $run.Text
        }
        # The next run, with the right pnpm: only the packages are left.
        Set-Pnpm '11.29.2'
        $run = Invoke-Setup -DryRun
        Assert-Match '- pnpm: 11\.29\.2' $run.Text
        Assert-Match '1\. Install the workspace packages' $run.Text
        Assert-NoMatch 'npm install --global' $run.Text
    }
    Test 'setup: a missing Node.js comes first, pnpm and the packages with later runs' {
        Add-Tool 'winget'
        Remove-Tool 'node'; Remove-Tool 'pnpm'
        [IO.Directory]::Delete([IO.Path]::Combine($tools, 'node_modules'), $true)
        [IO.Directory]::Delete((Join-LvkPath $fake 'node_modules'), $true)
        $script:answers = @('y')
        $run = Invoke-Setup
        Assert-Equal 4 $run.Code
        Assert-Equal 1 $calls.Count
        Assert-Equal 'winget install --id OpenJS.NodeJS.22 --exact --source winget --no-upgrade' "$($calls[0].Name) $($calls[0].Line)"
        Assert-Match 'Open a new terminal' $run.Text
        Assert-Match 'pnpm: run setup again when a suitable Node\.js is in place' $run.Text
        Assert-NoMatch 'Fix by hand first|npm install' $run.Text
    }
    Test 'setup: a Node.js below the workspace minimum is never ready and blocks its packages' {
        Add-Tool 'winget'
        Add-Tool 'node' 'v22.17.9'
        foreach ($packages in @('installed', 'absent')) {
            if ($packages -eq 'absent') { [IO.Directory]::Delete((Join-LvkPath $fake 'node_modules'), $true) }
            $before = Get-Snapshot $fake
            # A question would fail the test: no answer is prepared.
            $run = Invoke-Setup
            Assert-Equal 1 $run.Code
            Assert-Match 'Fix by hand first[^\n]*\n  - Node\.js: 22\.17\.9; LVK development dependencies require Node\.js 22\.18\.0 or newer' $run.Text
            Assert-NoMatch 'Planned steps|Nothing to do|OpenJS' $run.Text
            Assert-Equal 1 (Watch { Invoke-LvkDoctor $fake 'Simulation' }).Code
            Assert-Equal 0 $calls.Count
            Assert-Equal $before (Get-Snapshot $fake)
        }
        Assert-Match 'run setup again when Node\.js and pnpm are in place' $run.Text
        Add-Tool 'node' 'v22.18.0'
        $script:answers = @('y')
        $script:onRun = { Set-Workspace; return 0 }
        Assert-Equal 0 (Invoke-Setup).Code
        Assert-Equal 'pnpm install --frozen-lockfile' "$($calls[0].Name) $($calls[0].Line)"
    }
    Test 'setup: declining an optional tool does not block the repository steps' {
        Add-Tool 'winget'; Remove-Tool 'git'
        [IO.Directory]::Delete((Join-LvkPath $fake 'node_modules'), $true)
        $script:answers = @('', 'y')
        Assert-Equal 3 (Invoke-Setup).Code
        Assert-Equal 'pnpm' $calls[0].Name
    }
    Test 'setup: without winget it names the manual installation' {
        Remove-Tool 'rustc'
        $run = Invoke-Setup
        Assert-Equal 1 $run.Code
        Assert-Match 'https://rustup\.rs' $run.Text
    }
    Test 'setup: MediaPipe goes into the chosen environment, hash-pinned' {
        $script:python = 'base python'
        Set-Variable-Process 'PYTHONPATH' 'x'
        $script:answers = @('y', 'y', 'y')
        $script:onRun = { param($Call) if ($Call.Line -like '-m venv*') { Add-Venv $venv -Skip @('numpy') } else { Add-Venv $venv }; return 0 }
        Assert-Equal 0 (Invoke-Setup 'Camera' $venv).Code
        Assert-Equal 'base python' $calls[0].File
        Assert-Equal $venv $calls[0].Arguments[2]
        Assert-Equal ([IO.Path]::Combine($venv, 'Scripts', 'python.exe')) $calls[1].File
        Assert-Equal '-m pip install --require-hashes --only-binary :all: -r apps/desktop-tauri/mediapipe/requirements-windows-py311.txt' $calls[1].Line
        Assert-Equal $true ($calls[1].Environment.ContainsKey('PYTHONPATH') -and $null -eq $calls[1].Environment['PYTHONPATH'])
        Assert-Equal 0 (Invoke-Setup 'Camera' $venv).Code
        Assert-Equal 2 $calls.Count
    }
    Test 'setup: resumes an incomplete environment, never changes a different one' {
        Write-File (Join-LvkPath $fake 'scripts/windows/env.local.bat') 'mine'
        Add-Venv $venv -Skip @('numpy', 'mediapipe')
        $script:answers = @('y')
        $null = Invoke-Setup 'Camera' $venv
        Assert-Match '^-m pip install' $calls[0].Line
        [IO.Directory]::Delete($venv, $true)
        Add-Venv $venv -Other @{ mediapipe = '0.10.35' }
        $before = Get-Snapshot $venv
        $run = Invoke-Setup 'Camera' $venv
        Assert-Equal 1 $run.Code
        Assert-Match 'left as it is' $run.Text
        Assert-Equal $before (Get-Snapshot $venv)
        Assert-Equal 1 $calls.Count
        $script:python = 'base python'
        Assert-Match 'inside the repository' (Invoke-Setup 'Camera' (Join-LvkPath $fake 'venv')).Text
    }
    Test 'setup: creates env.local.bat once and keeps local edits' {
        $local = Join-LvkPath $fake 'scripts/windows/env.local.bat'
        $script:answers = @('y')
        Assert-Equal 0 (Invoke-Setup 'Camera').Code
        Assert-Equal ([IO.File]::ReadAllText((Join-LvkPath $fake 'scripts/windows/env.example.bat'))) ([IO.File]::ReadAllText($local))
        Write-File $local 'my own private-marker settings'
        $run = Invoke-Setup 'Camera'
        Assert-Equal 'my own private-marker settings' ([IO.File]::ReadAllText($local))
        Assert-NoMatch 'my own' $run.Text
        $refused = $false
        try { $null = Invoke-LvkStep $fake (New-LvkLocalSettingsStep) } catch { $refused = $true }
        Assert-Equal $true $refused
        Assert-Equal 'my own private-marker settings' ([IO.File]::ReadAllText($local))
    }
    Test 'setup: camera options need a camera workflow' {
        Assert-Equal 2 (Invoke-Setup 'Simulation' $venv).Code
    }

    Test 'setup: every spelling of a workflow gets the same plan' {
        Add-Tool 'winget'; Remove-Tool 'cmake'
        foreach ($case in $workflowCases) {
            $path = ''
            $script:python = 'base python'
            if (@('Camera', 'UpperBody') -contains $case.Name) { $path = $venv }
            $expected = (Invoke-Setup $case.Name $path -DryRun).Text
            if ($case.Name -eq 'Simulation') { Assert-NoMatch 'CMake' $expected } else { Assert-Match 'winget install --id Kitware\.CMake' $expected }
            if ($path -ne '') { Assert-Match '-m pip install' $expected; Assert-Match 'Face Landmarker model' $expected }
            if ($case.Name -eq 'UpperBody') { Assert-Match 'Pose Landmarker model' $expected } else { Assert-NoMatch 'Pose Landmarker model' $expected }
            foreach ($spelling in $case.Spellings) { Assert-Equal $expected (Invoke-Setup $spelling $path -DryRun).Text }
        }
        Assert-Equal 2 (Invoke-Setup 'nativedummy' $venv).Code
        Assert-Equal 0 $calls.Count
    }
    Test 'setup: an unknown workflow plans and runs nothing' {
        [IO.Directory]::Delete((Join-LvkPath $fake 'node_modules'), $true)
        $before = Get-Snapshot $fake
        foreach ($name in $unknownWorkflows) {
            foreach ($block in @({ Invoke-Setup $name }, { Get-LvkSetupPlan $fake $name '' '' })) {
                $message = ''
                try { $null = & $block } catch { $message = $_.Exception.Message }
                Assert-Match 'Unknown workflow' $message
            }
        }
        Assert-Equal 0 $calls.Count
        Assert-Equal $before (Get-Snapshot $fake)
    }
    Test 'setup: no environment inside the repository, whatever its state' {
        Write-File (Join-LvkPath $fake 'scripts/windows/env.local.bat') 'mine'
        $script:python = 'base python'
        $inside = [IO.Path]::Combine($fake, 'native', 'python environment')
        $states = [ordered]@{
            'Absent'                  = { }
            'Absent, is empty'        = { $null = [IO.Directory]::CreateDirectory($inside) }
            'Incomplete'              = { Add-Venv $inside -Skip @('numpy', 'mediapipe') }
            'Ready'                   = { Add-Venv $inside }
            'Incompatible, other pin' = { Add-Venv $inside -Other @{ mediapipe = '0.10.35' } }
            'Incompatible, no venv'   = { Write-File ([IO.Path]::Combine($inside, 'notes.txt')) 'mine' }
            'Incompatible, a file'    = { Write-File $inside 'mine' }
        }
        foreach ($state in $states.Keys) {
            if ([IO.Directory]::Exists($inside)) { [IO.Directory]::Delete($inside, $true) }
            & $states[$state]
            Assert-Equal ($state -replace ',.*') (Get-LvkVenvState $inside (Get-LvkRequirements $fake)).Name
            $before = Get-Snapshot $fake
            $existed = [IO.Directory]::Exists($inside)
            foreach ($dryRun in @($true, $false)) {
                # A question would fail the test: no answer is prepared.
                $run = Invoke-Setup 'Camera' $inside -DryRun:$dryRun
                Assert-Equal ([int](-not $dryRun)) $run.Code
                Assert-Match 'Fix by hand first[^\n]*\n  - The folder given with -VenvPath is inside the repository' $run.Text
                Assert-NoMatch 'Planned steps|-m venv|pip install|Python virtual environment:' $run.Text
            }
            Assert-Equal 0 $calls.Count
            Assert-Equal $before (Get-Snapshot $fake)
            Assert-Equal $existed ([IO.Directory]::Exists($inside))
        }
    }
    Test 'setup: the repository boundary is compared by whole folder names' {
        Write-File (Join-LvkPath $fake 'scripts/windows/env.local.bat') 'mine'
        $script:python = 'base python'
        $separator = [string][IO.Path]::DirectorySeparatorChar
        $inside = @($fake, "$fake$separator", "$fake/", "$fake$separator$separator", "$fake/.", "$fake/venv", "$fake/venv/", "$fake/a/b/venv",
            "$fake/native/../venv", "$fake-venv/../check out/venv", $fake.ToUpperInvariant(), "$($fake.ToUpperInvariant())/venv", "$($fake.ToLowerInvariant())/Venv/")
        if (Test-LvkWindows) { $inside += @("$fake\venv\", "$($fake -replace '\\', '/')/venv") }
        $outside = @("$fake-venv", "${fake}2", "$fake venv/", "$($fake.ToUpperInvariant())-VENV", "$fake.venv/check out", "$fake/../venv", $venv, "$venv/")
        foreach ($path in $inside) {
            $run = Invoke-Setup 'Camera' $path -DryRun
            Assert-Match 'is inside the repository' $run.Text
            Assert-NoMatch 'Planned steps' $run.Text
        }
        foreach ($path in $outside) {
            $run = Invoke-Setup 'Camera' $path -DryRun
            Assert-NoMatch 'inside the repository' $run.Text
            Assert-Match '-m venv <VenvPath>' $run.Text
            Assert-Match '-m pip install' $run.Text
        }
        # An environment next to the repository keeps its own state.
        Add-Venv "$fake-venv" -Skip @('numpy')
        Assert-Match '1\. Install the pinned MediaPipe' (Invoke-Setup 'Camera' "$fake-venv" -DryRun).Text
        Add-Venv "$fake-venv"
        Assert-Match 'Python virtual environment: records' (Invoke-Setup 'Camera' "$fake-venv" -DryRun).Text
        Assert-Equal 0 $calls.Count
    }

    # --- Native build -------------------------------------------------------

    Test 'build: the dummy build disables OpenCV and builds the default target' {
        Use-WorkingCMake
        $run = Invoke-Build 'release'
        Assert-Equal 0 $run.Code
        Assert-Equal '-S native/tracker-core -B native/tracker-core/build --no-warn-unused-cli -DCMAKE_BUILD_TYPE=Release -DCMAKE_DISABLE_FIND_PACKAGE_OpenCV=ON' $calls[0].Line
        Assert-Equal '--build native/tracker-core/build --config Release --parallel' $calls[1].Line
        Assert-Equal $fake $calls[0].Directory
        Assert-Match 'LVK Studio starts: +native/tracker-core/build/Release/lvk-tracker-core' $run.Text
        Assert-Match 'Executable:[^\n]+\n  SHA-256: +[0-9a-f]{64}' $run.Text
        Assert-NoMatch 'private-marker' $run.Text
    }
    Test 'build: a stale Debug executable is reported, not hidden or removed' {
        Set-Cache; Add-Tracker 'Debug' 'old build'
        Use-WorkingCMake
        $run = Invoke-Build
        Assert-Equal 3 $run.Code
        Assert-Match 'MISMATCH: LVK Studio would start native/tracker-core/build/Debug/lvk-tracker-core\S*, not native/tracker-core/build/Release/' $run.Text
        Assert-Equal 'old build' ([IO.File]::ReadAllText((New-LvkTracker $fake 'Debug').Path))
        Assert-Equal 'new build' ([IO.File]::ReadAllText((New-LvkTracker $fake 'Release').Path))
        Assert-Equal 2 $calls.Count
        Assert-Equal 3 (Invoke-Build -VerifyOnly).Code
        Assert-Equal 0 (Invoke-Build 'Debug' -VerifyOnly).Code
        Assert-Equal 2 $calls.Count
    }
    Test 'build: OpenCV uses the vcpkg toolchain and the exact runtime check' {
        $toolchain = [IO.Path]::Combine($work, 'vc pkg', 'scripts', 'buildsystems', 'vcpkg.cmake')
        Assert-Equal 2 (Invoke-Build -OpenCV -Toolchain $toolchain).Code
        Write-File $toolchain
        Set-Variable-Process 'VCPKG_ROOT' ([IO.Path]::Combine($work, 'vc pkg'))
        Use-WorkingCMake 'ON' 'OpenCV_DIR:PATH=/somewhere'
        Add-Tool 'node' 'native-dev-runtime-adjacency: PASS'
        $run = Invoke-Build -OpenCV
        Assert-Equal 0 $run.Code
        Assert-Equal $true ($calls[0].Arguments -contains "-DCMAKE_TOOLCHAIN_FILE=$($toolchain -replace '\\', '/')")
        Assert-Match '-DVCPKG_TARGET_TRIPLET=x64-windows -DVCPKG_APPLOCAL_DEPS=ON -DVCPKG_MANIFEST_MODE=OFF' $calls[0].Line
        Assert-NoMatch '--target' $calls[1].Line
        Assert-Match '--config Release' (Get-Log)
        Assert-NoMatch 'private-marker' $run.Text
        Add-Tool 'node' '' -ExitCode 1 -ErrorOutput 'native-dev-runtime-adjacency: FAIL (nonzero-exit)'
        $run = Invoke-Build -OpenCV -VerifyOnly
        Assert-Equal 1 $run.Code
        Assert-Match 'NOT VERIFIED \(nonzero-exit\)' $run.Text
    }
    Test 'build: a configuration that silently lost OpenCV is not built' {
        $toolchain = [IO.Path]::Combine($work, 'vcpkg.cmake'); Write-File $toolchain
        Use-WorkingCMake 'OFF'
        $run = Invoke-Build -OpenCV -Toolchain $toolchain
        Assert-Equal 1 $run.Code
        Assert-Equal 1 $calls.Count
        Assert-Match 'did not find OpenCV' $run.Text
    }
    Test 'build: failing CMake commands fail the script' {
        $script:onRun = { return 1 }
        Assert-Match 'configuration failed' (Invoke-Build).Text
        $script:onRun = { param($Call) if ($Call.Arguments[0] -eq '-S') { $Call.OutputLines.Add('LVK OpenCV camera support: OFF'); return 0 } return 2 }
        $run = Invoke-Build
        Assert-Equal 1 $run.Code
        Assert-Match 'build failed \(exit code 2\)' $run.Text
        Remove-Tool 'cmake'
        Assert-Equal 1 (Invoke-Build).Code
    }
    Test 'build: a missing checksum library or answer is an error' {
        Set-Cache; Add-Tracker 'Release' -WithoutLibrary
        $run = Invoke-Build -VerifyOnly
        Assert-Equal 1 $run.Code
        Assert-Match 'MISSING' $run.Text
        Add-Tracker 'Release'
        $script:capabilities = ''
        Assert-Equal 1 (Invoke-Build -VerifyOnly).Code
    }
    Test 'build: incompatible build trees are refused and left alone' {
        $toolchain = [IO.Path]::Combine($work, 'vcpkg.cmake'); Write-File $toolchain
        $cases = @(
            @{ Reason = 'another checkout'; Source = [IO.Path]::Combine($work, 'elsewhere') }
            @{ Reason = 'not x64'; Extra = @('CMAKE_GENERATOR_PLATFORM:INTERNAL=Win32') }
            @{ Reason = 'one configuration'; Extra = @('CMAKE_CONFIGURATION_TYPES:STRING=', 'CMAKE_BUILD_TYPE:STRING=Debug') }
            @{ Reason = 'replace the camera build'; Extra = @('OpenCV_DIR:PATH=/opencv') }
            @{ Reason = 'without the vcpkg toolchain'; OpenCV = $true }
            @{ Reason = 'another toolchain'; OpenCV = $true; Extra = @('CMAKE_TOOLCHAIN_FILE:FILEPATH=/other.cmake') }
            @{ Reason = 'for the triplet'; OpenCV = $true; Extra = @("CMAKE_TOOLCHAIN_FILE:FILEPATH=$toolchain", 'VCPKG_TARGET_TRIPLET:STRING=x86-windows') }
        )
        foreach ($case in $cases) {
            $cache = @{}
            foreach ($key in @('Extra', 'Source')) { if ($case.ContainsKey($key)) { $cache[$key] = $case[$key] } }
            Set-Cache @cache
            $before = Get-Snapshot (Join-LvkPath $fake 'native')
            if ($case.ContainsKey('OpenCV')) { $run = Invoke-Build -OpenCV -Toolchain $toolchain } else { $run = Invoke-Build }
            Assert-Equal 1 $run.Code
            Assert-Match $case.Reason $run.Text
            Assert-Equal $before (Get-Snapshot (Join-LvkPath $fake 'native'))
        }
        Assert-Equal 0 $calls.Count
    }

    # --- lvk-shell.bat --------------------------------------------------------

    function Invoke-Shell {
        # Commands are typed into the new prompt; then the caller shows its state.
        param([string]$Checkout, [string[]]$Commands)
        $driver = [IO.Path]::Combine($work, 'driver.bat')
        $typed = [IO.Path]::Combine($work, 'typed.txt')
        [IO.File]::WriteAllText($typed, ((($Commands + 'exit') -join "`r`n") + "`r`n"))
        [IO.File]::WriteAllText($driver, ((@('@echo off', 'cd /d "%SystemRoot%"', 'set "LVK_TEST_PARENT=kept"',
                        "call `"$Checkout\scripts\windows\lvk-shell.bat`" <`"$typed`"",
                        'echo parent: local=[%LVK_TEST_LOCAL%] opt=[%LVK_DEV_UPPER_BODY_TRACKING%] kept=[%LVK_TEST_PARENT%] cd=[%CD%] prompt=[%PROMPT%]') -join "`r`n") + "`r`n"))
        return Invoke-LvkCapture ([IO.Path]::Combine([Environment]::SystemDirectory, 'cmd.exe')) @('/d', '/c', $driver)
    }
    $ask = 'echo child: local=[%LVK_TEST_LOCAL%] opt=[%LVK_DEV_UPPER_BODY_TRACKING%] parent=[%LVK_TEST_PARENT%] cd=[%CD%]'

    Test 'shell: starts in the checkout without env.local.bat' -WindowsOnly {
        $run = Invoke-Shell $fake @($ask)
        Assert-Match ([regex]::Escape("cd=[$fake]")) $run.Output
        Assert-Match 'parent=\[kept\]' $run.Output
        Assert-Match 'Settings:\s+none' $run.Output
    }
    Test 'shell: loads env.local.bat for itself only' -WindowsOnly {
        Write-File (Join-LvkPath $fake 'scripts/windows/env.local.bat') "@echo off`r`nset `"LVK_TEST_LOCAL=a b & c`"`r`nset `"LVK_DEV_UPPER_BODY_TRACKING=1`"`r`n"
        $run = Invoke-Shell $fake @('set LVK_', 'cd')
        Assert-Match 'LVK_TEST_LOCAL=a b & c' $run.Output
        Assert-Match 'LVK_DEV_UPPER_BODY_TRACKING=1' $run.Output
        Assert-Match 'parent: local=\[\] opt=\[\] kept=\[kept\]' $run.Output
        Assert-NoMatch 'parent:.*prompt=\[\[LVK\]' $run.Output
        Assert-Match ([regex]::Escape("cd=[$env:SystemRoot]")) $run.Output
    }
    Test 'shell: the unedited template enables nothing' -WindowsOnly {
        Set-Variable-Process $LvkUpperBodyVariable '1' # Inherited from the caller.
        [IO.File]::Copy((Join-LvkPath $fake 'scripts/windows/env.example.bat'), (Join-LvkPath $fake 'scripts/windows/env.local.bat'))
        $run = Invoke-Shell $fake @('set LVK_')
        Assert-Match 'LVK_TEST_PARENT=kept' $run.Output
        Assert-NoMatch 'LVK_(DEV|MEDIAPIPE)\w*=' $run.Output
    }
    Test 'shell: an exit in env.local.bat does not end the caller' -WindowsOnly {
        Write-File (Join-LvkPath $fake 'scripts/windows/env.local.bat') "exit 5`r`n"
        $run = Invoke-Shell $fake @()
        Assert-Match 'Settings:\s+scripts\\windows\\env\.local\.bat' $run.Output
        Assert-Match 'parent: ' $run.Output
    }
    Test 'shell: special characters in the checkout path' -WindowsOnly {
        $odd = [IO.Path]::Combine($work, 'a & b (c) !d! ^e')
        [IO.Directory]::Move($fake, $odd)
        Write-File ([IO.Path]::Combine($odd, 'scripts', 'windows', 'env.local.bat')) "@set LVK_TEST_LOCAL=loaded`r`n"
        # Relative names, because the driver would have to escape this path.
        Write-File ([IO.Path]::Combine($odd, 'typed.txt')) "set LVK_TEST_LOCAL`r`ncd`r`nexit`r`n"
        Write-File ([IO.Path]::Combine($odd, 'driver.bat')) "@call scripts\windows\lvk-shell.bat <typed.txt`r`n"
        $run = Invoke-LvkCapture ([IO.Path]::Combine([Environment]::SystemDirectory, 'cmd.exe')) @('/d', '/c', 'driver.bat') -WorkingDirectory $odd
        Assert-Match 'LVK_TEST_LOCAL=loaded' $run.Output
        Assert-Match ([regex]::Escape($odd)) $run.Output
    }
} finally {
    Set-Variable-Process 'PATH' $originalPath
    if ([IO.Directory]::Exists($work)) { [IO.Directory]::Delete($work, $true) }
}

Write-Host ''
Write-Host "$($counts.Passed) passed, $($counts.Failed) failed, $($counts.NotRun) not run"
if ($counts.Failed -gt 0) { exit 1 }
exit 0
