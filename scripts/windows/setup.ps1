<#
.SYNOPSIS
Prepares a Windows checkout for LVK development, one confirmed step at a time.

.DESCRIPTION
Runs the doctor's checks, keeps everything that already fits, and prints a plan
of the missing pieces: the exact command of each step, whether it uses the
network, and whether Windows may ask for administrator approval. Every step then
needs its own "y". Any other answer skips it, and "q" ends the setup.

It never replaces or upgrades an installed tool, changes no execution policy and
no persistent environment variable itself (an installer that you confirm can add
its program to PATH), never overwrites env.local.bat, and never downloads model
files or opens a camera. Run it again at any time: finished steps are not
repeated.

Exit codes:
  0  nothing left that setup can do (with -DryRun: the plan was shown)
  1  a step failed, or something has to be fixed by hand first
  2  the script could not run (not Windows, invalid argument, internal error)
  3  steps were declined, or the setup was cancelled
  4  tools were installed: open a new terminal and run setup again

.PARAMETER Workflow
Simulation (default), NativeDummy, Camera (Face), or UpperBody.

.PARAMETER VenvPath
Camera and UpperBody only: the folder of the Python virtual environment for
MediaPipe, outside the repository. It is created if it does not exist.

.PARAMETER BasePython
Path of a Python 3.11 x64 python.exe to create that environment with. The
default is the registered python.org installation.

.PARAMETER DryRun
Shows the plan and changes nothing.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy RemoteSigned -File scripts\windows\setup.ps1 -DryRun
#>
[CmdletBinding()]
param(
    [ValidateSet('Simulation', 'NativeDummy', 'Camera', 'UpperBody')]
    [string]$Workflow = 'Simulation',
    [string]$VenvPath = '',
    [string]$BasePython = '',
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

# Python reads these from the shell and could then load other packages, so its
# steps run without them.
$script:LvkPythonEnvironment = @{ PYTHONPATH = $null; PYTHONHOME = $null }

# --- Steps --------------------------------------------------------------------

# Command is what the plan shows; it uses placeholders instead of local paths.
# Run describes the program to start: File, Arguments, Directory, Environment.
# Without it the step copies the template of env.local.bat.
function New-LvkStep {
    param([string]$Id, [string]$Title, [string]$Command, [string]$Network, [string]$Elevation, [hashtable]$Run)
    return [pscustomobject]@{ Id = $Id; Title = $Title; Command = $Command; Network = $Network; Elevation = $Elevation; Run = $Run }
}

# Windows Package Manager packages, offered only for a tool that is absent.
function Get-LvkPackages {
    param($Requirements)
    $installer = 'yes, Windows asks when the installer needs it'
    return @{
        'git'      = @{ Id = 'Git.Git'; Elevation = $installer; Extra = @() }
        'node'     = @{ Id = "OpenJS.NodeJS.$($Requirements.NodeCiMajor)"; Elevation = $installer; Extra = @() }
        'rust'     = @{ Id = 'Rustlang.Rustup'; Elevation = 'no'; Extra = @() }
        'cmake'    = @{ Id = 'Kitware.CMake'; Elevation = $installer; Extra = @() }
        'webview2' = @{ Id = 'Microsoft.EdgeWebView2Runtime'; Elevation = $installer; Extra = @() }
        'msvc'     = @{ Id = 'Microsoft.VisualStudio.2022.BuildTools'; Elevation = $installer
            Extra = @('--override', '--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended')
        }
        'python'   = @{ Id = "Python.Python.$($script:LvkPythonSeries)"; Elevation = 'no'; Extra = @() }
    }
}

function New-LvkPackageStep {
    param([string]$RepoRoot, $Check, [hashtable]$Package, [string]$Winget)
    # --no-upgrade: if winget knows an installed version after all, keep it.
    # Agreements are not accepted here; winget asks for them itself.
    $arguments = @('install', '--id', $Package.Id, '--exact', '--source', 'winget', '--no-upgrade') + $Package.Extra
    $display = 'winget ' + (@($arguments | ForEach-Object { ConvertTo-LvkArgument $_ }) -join ' ')
    return New-LvkStep $Check.Id "Install $($Check.Name)" $display 'yes, winget and the publisher''s servers' $Package.Elevation `
        @{ File = $Winget; Arguments = $arguments; Directory = $RepoRoot; Environment = $null }
}

function New-LvkPnpmStep {
    param($Requirements, [string]$Npm)
    $arguments = @('install', '--global', "pnpm@$($Requirements.Pnpm)")
    return New-LvkStep 'pnpm' "Install pnpm $($Requirements.Pnpm)" "npm $($arguments -join ' ')" 'yes, the npm registry' 'no' `
        @{ File = $Npm; Arguments = $arguments; Directory = (Get-LvkNeutralDirectory); Environment = $null }
}

function New-LvkWorkspaceStep {
    param([string]$RepoRoot, [string]$Pnpm)
    return New-LvkStep 'workspace' 'Install the workspace packages' 'pnpm install --frozen-lockfile' `
        'yes, the npm registry' 'no' `
        @{ File = $Pnpm; Arguments = @('install', '--frozen-lockfile'); Directory = $RepoRoot; Environment = $null }
}

function New-LvkVenvStep {
    param([string]$BasePython, [string]$VenvPath)
    return New-LvkStep 'venv' 'Create the Python virtual environment' 'python -m venv <VenvPath>' 'no' 'no' `
        @{ File = $BasePython; Arguments = @('-m', 'venv', $VenvPath); Directory = (Get-LvkNeutralDirectory); Environment = $script:LvkPythonEnvironment }
}

function New-LvkPipStep {
    param([string]$RepoRoot, [string]$VenvPath, $Requirements)
    $arguments = @('-m', 'pip', 'install', '--require-hashes', '--only-binary', ':all:', '-r', $Requirements.Requirements)
    return New-LvkStep 'mediapipe' "Install the pinned MediaPipe $($Requirements.Pins['mediapipe']) packages" `
        "<VenvPath>\Scripts\python.exe $($arguments -join ' ')" 'yes, PyPI' 'no' `
        @{ File = [IO.Path]::Combine($VenvPath, 'Scripts', 'python.exe'); Arguments = $arguments; Directory = $RepoRoot; Environment = $script:LvkPythonEnvironment }
}

function New-LvkLocalSettingsStep {
    return New-LvkStep 'env-local' 'Create env.local.bat from the template (every setting stays off)' `
        'copy scripts\windows\env.example.bat scripts\windows\env.local.bat' 'no' 'no' $null
}

function Invoke-LvkStep {
    param([string]$RepoRoot, $Step)
    if ($null -ne $Step.Run) {
        return Invoke-LvkVisible $Step.Run.File $Step.Run.Arguments $Step.Run.Directory $Step.Run.Environment
    }
    # Never overwrites: this fails if the file has appeared in the meantime.
    [IO.File]::Copy((Join-LvkPath $RepoRoot 'scripts/windows/env.example.bat'), (Join-LvkPath $RepoRoot 'scripts/windows/env.local.bat'), $false)
    return 0
}

# --- Plan ---------------------------------------------------------------------

# The version and platform of an interpreter that the user or the registry
# named. False for an alias of the Microsoft Store, which must not be started.
function Test-LvkBasePython {
    param([string]$Path)
    if (-not (Test-LvkFile $Path) -or $Path -match '[\\/]WindowsApps[\\/]') { return $false }
    $code = 'import sys,sysconfig;print(sys.implementation.name,sys.version_info[0],sys.version_info[1],sysconfig.get_platform())'
    $run = Invoke-LvkCapture $Path @('-I', '-c', $code)
    $expected = "cpython $($script:LvkPythonSeries -replace '\.', ' ') win-amd64"
    return $run.ExitCode -eq 0 -and $run.Output.Trim() -eq $expected
}

# Whether a path is the repository root or below it. Compares whole folder
# names, so that a folder next to it with a similar name stays outside.
function Test-LvkInsideRepository {
    param([string]$RepoRoot, [string]$Path)
    $separator = [IO.Path]::DirectorySeparatorChar
    $root, $folder = @($RepoRoot, $Path) | ForEach-Object { [IO.Path]::GetFullPath($_).TrimEnd('\', '/') + $separator }
    return $folder.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)
}

# Adds the Python part of a camera workflow to the plan. A problem goes to
# Manual, because setup never repairs an environment that has other contents.
function Add-LvkPythonPlan {
    param($Plan, [string]$RepoRoot, $Requirements, $Check, [string]$VenvPath, [string]$BasePython, [string]$Winget)
    if ($VenvPath -eq '') {
        if ($Check.Status -ne 'PASS') {
            $Plan.Later.Add('Python for MediaPipe: choose a new folder outside the repository and run setup again with -VenvPath <folder>.')
        }
        return
    }
    # Before its state: this holds for a finished environment as well.
    if (Test-LvkInsideRepository $RepoRoot $VenvPath) {
        $Plan.Manual.Add('The folder given with -VenvPath is inside the repository. It is left as it is; choose a folder outside.')
        return
    }
    $venv = Get-LvkVenvState $VenvPath $Requirements
    if ($venv.Name -eq 'Ready') {
        $Plan.Kept.Add("Python virtual environment: $($venv.Detail)")
        return
    }
    if ($venv.Name -eq 'Incompatible') {
        $Plan.Manual.Add("The folder given with -VenvPath: $($venv.Detail). It is left as it is; choose a new folder.")
        return
    }
    if ($venv.Name -eq 'Absent') {
        if ($BasePython -eq '') {
            $BasePython = [string](Get-LvkBasePython)
            if ($BasePython -eq '') {
                $python = New-LvkCheck 'python' "Python $($script:LvkPythonSeries)" 'FAIL' 'not found' -Missing
                $package = (Get-LvkPackages $Requirements)['python']
                if ($Winget -ne '') { $Plan.Tools.Add((New-LvkPackageStep $RepoRoot $python $package $Winget)) }
                else { $Plan.Manual.Add("Install Python $($script:LvkPythonSeries) (64-bit): https://www.python.org/downloads/windows/") }
                return
            }
        }
        if (-not (Test-LvkBasePython $BasePython)) {
            $Plan.Manual.Add("The base interpreter is not a working CPython $($script:LvkPythonSeries) x64. Pass another one with -BasePython.")
            return
        }
        $Plan.Steps.Add((New-LvkVenvStep $BasePython $VenvPath))
    }
    $Plan.Steps.Add((New-LvkPipStep $RepoRoot $VenvPath $Requirements))
}

# Tools: missing programs. A new one is on PATH only in a new terminal, so what
# needs it is planned by the next run. Steps: the repository's own setup, as far
# as its programs exist already. Manual: has to be fixed by hand. Later: what
# setup does not cover.
function Get-LvkSetupPlan {
    param([string]$RepoRoot, [string]$Workflow, [string]$VenvPath, [string]$BasePython)
    $plan = [pscustomobject]@{
        Kept   = New-Object 'Collections.Generic.List[string]'
        Tools  = New-Object 'Collections.Generic.List[object]'
        Steps  = New-Object 'Collections.Generic.List[object]'
        Manual = New-Object 'Collections.Generic.List[string]'
        Later  = New-Object 'Collections.Generic.List[string]'
    }
    $requirements = Get-LvkRequirements $RepoRoot
    $packages = Get-LvkPackages $requirements
    $winget = [string](Find-LvkTool 'winget')
    $checks = @(Get-LvkChecks $RepoRoot $Workflow)
    # What runs on a tool that is missing or unsuitable waits for a later run.
    $failed = @($checks | Where-Object { $_.Status -eq 'FAIL' } | ForEach-Object { $_.Id })
    foreach ($check in $checks) {
        if ($check.Status -eq 'SKIP') { continue }
        if ($check.Status -eq 'PASS') { $plan.Kept.Add("$($check.Name): $($check.Detail)"); continue }
        if ($check.Id -eq 'python') { continue } # Below, with -VenvPath.
        if ($check.Id -eq 'workspace') {
            $pnpm = [string](Find-LvkTool 'pnpm')
            if ($pnpm -ne '' -and $failed -notcontains 'node' -and $failed -notcontains 'pnpm') {
                $plan.Steps.Add((New-LvkWorkspaceStep $RepoRoot $pnpm))
            } else {
                $plan.Later.Add('Workspace packages: run setup again when Node.js and pnpm are in place.')
            }
            continue
        }
        $text = "$($check.Name): $($check.Detail). $($check.Fix)"
        if ($check.Stage -ne 'Tool') { $plan.Later.Add($text); continue }
        if ($check.Missing -and $check.Id -eq 'pnpm') {
            $npm = [string](Find-LvkTool 'npm')
            if ($npm -ne '' -and $failed -notcontains 'node') { $plan.Tools.Add((New-LvkPnpmStep $requirements $npm)) }
            else { $plan.Later.Add('pnpm: run setup again when a suitable Node.js is in place.') }
        } elseif ($check.Missing -and $winget -ne '' -and $packages.ContainsKey($check.Id)) {
            $plan.Tools.Add((New-LvkPackageStep $RepoRoot $check $packages[$check.Id] $winget))
        } elseif ($check.Id -eq 'windows-sdk' -and @($plan.Tools | Where-Object { $_.Id -eq 'msvc' }).Count -gt 0) {
            $plan.Later.Add('Windows SDK: comes with the MSVC build tools above.')
        } elseif ($check.Status -eq 'FAIL') {
            $plan.Manual.Add($text)
        } else {
            $plan.Later.Add($text)
        }
    }
    if (@('Camera', 'UpperBody') -contains $Workflow) {
        $python = @($checks | Where-Object { $_.Id -eq 'python' })[0]
        Add-LvkPythonPlan $plan $RepoRoot $requirements $python $VenvPath $BasePython $winget
        if (Test-LvkFile (Join-LvkPath $RepoRoot 'scripts/windows/env.local.bat')) {
            $plan.Kept.Add('env.local.bat: exists, never read or changed by setup')
        } else {
            $plan.Steps.Add((New-LvkLocalSettingsStep))
        }
    }
    return $plan
}

function Write-LvkList {
    param([string]$Title, $Items)
    if ($Items.Count -eq 0) { return }
    Write-Host ''
    Write-Host $Title
    foreach ($item in $Items) { Write-Host "  - $item" }
}

# --- Execution ----------------------------------------------------------------

# "y", "q", or "" for everything else, including the end of the input and a
# shell that cannot ask. Only an explicit "y" is consent.
function Read-LvkAnswer {
    param([string]$Question)
    # In a string, because the end of the input gives no value at all.
    try { $answer = "$(Read-Host $Question)".Trim().ToLowerInvariant() } catch { return 'q' }
    if (@('y', 'yes') -contains $answer) { return 'y' }
    if (@('q', 'quit') -contains $answer) { return 'q' }
    return ''
}

function Test-LvkElevated {
    if (-not (Test-LvkWindows)) { return $false }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    return ([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Invoke-LvkSetup {
    param([string]$RepoRoot, [string]$Workflow, [string]$VenvPath, [string]$BasePython, [bool]$DryRun)
    $Workflow = Resolve-LvkWorkflow $Workflow
    Write-Host 'LVK Windows setup'
    Write-Host "Workflow: $Workflow"
    if (@('Camera', 'UpperBody') -notcontains $Workflow -and "$VenvPath$BasePython" -ne '') {
        Write-Host 'error: -VenvPath and -BasePython belong to -Workflow Camera or UpperBody.'
        return 2
    }
    $plan = Get-LvkSetupPlan $RepoRoot $Workflow $VenvPath $BasePython
    # ToArray: @() around a generic list of objects throws in PowerShell.
    $steps = $plan.Tools.ToArray() + $plan.Steps.ToArray()

    Write-LvkList 'Kept as it is:' $plan.Kept
    Write-LvkList 'Fix by hand first (setup does not replace what is installed):' $plan.Manual
    if ($steps.Count -gt 0) {
        Write-Host ''
        Write-Host 'Planned steps, each only after your confirmation:'
        $number = 0
        foreach ($step in $steps) {
            $number++
            Write-Host "  $number. $($step.Title)"
            Write-Host "     Command:       $($step.Command)"
            Write-Host "     Network:       $($step.Network)"
            Write-Host "     Administrator: $($step.Elevation)"
        }
    }
    Write-LvkList 'Not done by setup:' $plan.Later
    Write-Host ''
    if ($DryRun) {
        Write-Host 'Dry run: nothing was changed.'
        return 0
    }
    if ($steps.Count -eq 0) {
        if ($plan.Manual.Count -gt 0) {
            Write-Host 'Nothing was changed. Fix the items above by hand, then run setup again.'
            return 1
        }
        Write-Host 'Nothing to do: every step of this workflow that setup covers is finished.'
        return 0
    }
    if (Test-LvkElevated) {
        Write-Host 'Note: this shell runs as administrator. No step needs that, and package scripts would run with it.'
        Write-Host 'Consider quitting now and using a normal shell.'
    }

    $done = @()
    $declined = @()
    $failed = $false
    $toolInstalled = $false
    for ($index = 0; $index -lt $steps.Count; $index++) {
        $step = $steps[$index]
        # Its packages have no place to go if the environment was declined.
        if ($step.Id -eq 'mediapipe' -and $declined -contains 'venv') { $declined += $step.Id; continue }
        $answer = Read-LvkAnswer "Run step $($index + 1) of $($steps.Count), `"$($step.Title)`"? [y/N/q]"
        if ($answer -eq 'q') {
            $declined += @($steps[$index..($steps.Count - 1)] | ForEach-Object { $_.Id })
            break
        }
        if ($answer -ne 'y') { $declined += $step.Id; continue }
        $result = Invoke-LvkStep $RepoRoot $step
        if ($result -ne 0) {
            Write-Host "error: step $($index + 1) failed (exit code $result). Later steps were not run."
            if ($index -lt $plan.Tools.Count) { Write-Host 'If it says that the program is already installed, open a new terminal and run setup again.' }
            if ($step.Id -eq 'workspace') {
                Write-Host 'Only for download timeouts or connection resets, retry from the repository root:'
                Write-Host '  pnpm.cmd install --frozen-lockfile --network-concurrency=4 --fetch-timeout=600000 --fetch-retries=5'
            }
            $failed = $true
            break
        }
        $done += $step.Id
        if ($index -lt $plan.Tools.Count) { $toolInstalled = $true }
    }

    Write-LvkList 'Finished now:' @($steps | Where-Object { $done -contains $_.Id } | ForEach-Object { $_.Title })
    Write-LvkList 'Declined:' @($steps | Where-Object { $declined -contains $_.Id } | ForEach-Object { $_.Title })
    Write-Host ''
    if ($failed) {
        Write-Host 'Fix the reported problem and run setup again: finished steps are not repeated.'
        return 1
    }
    if ($toolInstalled) {
        Write-Host 'Open a new terminal, so that the new programs are on PATH, and run setup again.'
        return 4
    }
    if ($declined.Count -gt 0) {
        Write-Host 'Setup is not complete. Run it again at any time: finished steps are not repeated.'
        return 3
    }
    if ($plan.Manual.Count -gt 0) {
        Write-Host 'The steps are finished, but the items to fix by hand remain.'
        return 1
    }
    Write-Host "Setup is finished. Check with: scripts\windows\doctor.ps1 -Workflow $Workflow"
    return 0
}

# Dot-sourcing loads the functions only (used by the tests).
if ($MyInvocation.InvocationName -ne '.') {
    try {
        . ([IO.Path]::Combine($PSScriptRoot, 'lib', 'common.ps1'))
        . ([IO.Path]::Combine($PSScriptRoot, 'lib', 'prerequisites.ps1'))
        if (Test-LvkWindows) {
            # Relative to the caller's location, which .NET does not track.
            if ($VenvPath -ne '') { $VenvPath = $PSCmdlet.GetUnresolvedProviderPathFromPSPath($VenvPath) }
            if ($BasePython -ne '') { $BasePython = $PSCmdlet.GetUnresolvedProviderPathFromPSPath($BasePython) }
            $code = Invoke-LvkSetup (Get-LvkRepoRoot) $Workflow $VenvPath $BasePython $DryRun.IsPresent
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
