@echo off
rem Opens a command prompt for LVK development in the repository root, with the
rem settings of env.local.bat if that file exists. Type "exit" to leave it.
rem
rem The settings exist only in the new prompt and what is started from it. This
rem file changes nothing in the calling shell, the registry, or PATH, and starts
rem no LVK program. env.local.bat runs as a program: it must be your own.
rem
rem No labels on purpose: cmd.exe can miss them in a file with LF line endings.
setlocal EnableExtensions DisableDelayedExpansion

if not exist "%~dp0..\..\native\tracker-core\CMakeLists.txt" (
  echo error: this file is not inside a Local Virtual Kit checkout.
  exit /b 1
)
rem "ver" resets errorlevel, which a successful pushd leaves as it was.
ver >nul
pushd "%~dp0..\.."
if errorlevel 1 (
  echo error: the repository root is not accessible.
  exit /b 1
)

echo LVK development shell. Type "exit" to leave it.
echo   Simulation:  pnpm dev:desktop
echo   Checks:      powershell -NoProfile -ExecutionPolicy RemoteSigned -File scripts\windows\doctor.ps1
set "PROMPT=[LVK] $P$G"

rem The relative name needs no quoting, whatever the checkout path contains. The
rem new cmd.exe runs the settings itself, so even an "exit" in them cannot end
rem the calling shell. /d ignores AutoRun commands from the registry.
if exist "scripts\windows\env.local.bat" (
  echo   Settings:    scripts\windows\env.local.bat
  "%SystemRoot%\System32\cmd.exe" /d /k scripts\windows\env.local.bat
) else (
  echo   Settings:    none. Only the camera sources need them; to add some, copy
  echo                scripts\windows\env.example.bat to scripts\windows\env.local.bat.
  "%SystemRoot%\System32\cmd.exe" /d /k
)
popd
exit /b 0
