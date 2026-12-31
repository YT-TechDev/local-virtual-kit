<#
.SYNOPSIS
Checks the prerequisites for developing LVK on Windows. Read-only and offline.

.DESCRIPTION
Prints one PASS, WARN, FAIL, SKIP, or UNKNOWN line per prerequisite of the
selected workflow. It installs, downloads, and writes nothing, opens no camera,
and prints no local path or environment value. It reads the LVK_* variables of
the current shell only and never runs env.local.bat: start it from lvk-shell.bat
to check that configuration.

Exit codes:
  0  no FAIL and no UNKNOWN
  1  at least one FAIL
  2  the doctor itself could not run
  3  no FAIL, but at least one UNKNOWN

.PARAMETER Workflow
Simulation (default), NativeDummy, Camera (Face), or UpperBody (Face and Upper
Body). Each one includes the checks of the ones before it.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy RemoteSigned -File scripts\windows\doctor.ps1 -Workflow Camera
#>
[CmdletBinding()]
param(
    [ValidateSet('Simulation', 'NativeDummy', 'Camera', 'UpperBody')]
    [string]$Workflow = 'Simulation'
)

$ErrorActionPreference = 'Stop'

function Invoke-LvkDoctor {
    param([string]$RepoRoot, [string]$Workflow)
    Write-Host 'LVK Windows doctor (read-only, offline)'
    Write-Host "Workflow: $Workflow"
    Write-Host ''
    $checks = @(Get-LvkChecks $RepoRoot $Workflow)
    foreach ($check in $checks) { Write-LvkCheck $check }

    $count = @{}
    foreach ($status in @('PASS', 'WARN', 'FAIL', 'UNKNOWN', 'SKIP')) {
        $count[$status] = @($checks | Where-Object { $_.Status -eq $status }).Count
    }
    Write-Host ''
    Write-Host ('{0} PASS, {1} WARN, {2} FAIL, {3} UNKNOWN, {4} SKIP' -f `
            $count['PASS'], $count['WARN'], $count['FAIL'], $count['UNKNOWN'], $count['SKIP'])
    if ($count['FAIL'] -gt 0) {
        Write-Host "Not ready for $Workflow. Fix the FAIL lines, or preview: scripts\windows\setup.ps1 -Workflow $Workflow -DryRun"
        return 1
    }
    if ($count['UNKNOWN'] -gt 0) {
        Write-Host "Nothing is known to be missing for $Workflow, but check the UNKNOWN lines yourself."
        return 3
    }
    Write-Host "The prerequisites for $Workflow are in place. Only running it shows that it works."
    return 0
}

# Dot-sourcing loads the functions only (used by the tests).
if ($MyInvocation.InvocationName -ne '.') {
    try {
        . ([IO.Path]::Combine($PSScriptRoot, 'lib', 'common.ps1'))
        . ([IO.Path]::Combine($PSScriptRoot, 'lib', 'prerequisites.ps1'))
        $code = Invoke-LvkDoctor (Get-LvkRepoRoot) $Workflow
    } catch {
        if (Get-Command -Name Write-LvkUnexpected -ErrorAction SilentlyContinue) { Write-LvkUnexpected $_ }
        $code = 2
    }
    exit $code
}
