# Windows development scripts

Check, set up, and build a Local Virtual Kit checkout on Windows 11 x64. The scripts are optional: every command that they run is also documented for manual use, here or in the [root README](../../README.md) and the [LVK Studio README](../../apps/desktop-tauri/README.md).

| File               | What it does                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `doctor.ps1`       | Checks the prerequisites of a workflow. Read-only and offline.                                             |
| `setup.ps1`        | Shows a plan for what is missing, then runs each step only after its own confirmation.                     |
| `build-native.ps1` | Builds Native Core, verifies the result, and shows which executable LVK Studio would start.                |
| `lvk-shell.bat`    | Opens a command prompt in the repository root with your local settings.                                    |
| `env.example.bat`  | Template for those settings. Everything in it is off.                                                      |
| `env.local.bat`    | Your copy of the template. Ignored by Git; no script changes it, and only `setup.ps1` offers to create it. |
| `lib/`             | Code shared by the PowerShell scripts.                                                                     |
| `tests/`           | Tests without a framework, a network, or a camera: `scripts\windows\tests\run-tests.ps1`.                  |

## Workflows

Every script that takes `-Workflow` knows these four. Each one includes the needs of the ones before it, so you can stop at the first that is enough.

| `-Workflow`            | For                                               | Additional needs                                                                                              |
| ---------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `Simulation` (default) | LVK Studio with synthetic motion                  | Node.js, pnpm, Rust, MSVC build tools with a Windows SDK, WebView2 Runtime. Git is recommended.               |
| `NativeDummy`          | Native Core with its synthetic camera             | CMake, a Native Core build                                                                                    |
| `Camera`               | Native Core with a webcam, face only              | A Native Core build with OpenCV, a Python 3.11 environment with the pinned MediaPipe, a Face Landmarker model |
| `UpperBody`            | The same with shoulders and arms, explicit opt-in | A Pose Landmarker model, the opt-in variable, and Windows 11 build 26200 or later                             |

The scripts read the versions from the files that define them: `package.json` (pnpm), the CI workflow (Node.js), `Cargo.toml` (Rust), `CMakeLists.txt` (CMake), and the MediaPipe requirements file. The Node.js version of CI is a recommendation, so another newer one is only a warning. The others are minimums or exact pins. Node.js also has a minimum, now 22.18.0: the higher of what the pinned pnpm and the locked development packages require. It is kept in `lib/prerequisites.ps1`, and an older Node.js fails, even with the major version of CI. Only the major version of CI is supported and tested.

## Running the PowerShell scripts

Windows does not run script files by default. Start them like this from the repository root; the policy applies to that one process and changes no setting:

```bat
powershell -NoProfile -ExecutionPolicy RemoteSigned -File scripts\windows\doctor.ps1
```

The scripts are written for Windows PowerShell 5.1, which is part of Windows, and for PowerShell 7. The text below shortens this command to `doctor.ps1` and so on. `Get-Help scripts\windows\doctor.ps1 -Detailed` lists all parameters and exit codes.

If you downloaded the repository as a ZIP file, Windows marks the scripts as coming from the internet and `RemoteSigned` refuses them. Read them first, then remove the mark with `Unblock-File`.

## Quick start: simulation only

On a new computer:

1. Clone the repository. Do not copy `node_modules`, build directories, `target`, or Python environments from another computer; they contain its paths.
2. `setup.ps1 -DryRun` shows what is missing and changes nothing.
3. `setup.ps1` runs the plan step by step. After it has installed programs, open a new terminal and run it again: a new program is on `PATH` only there.
4. `doctor.ps1` should end without `FAIL`.
5. `pnpm dev:desktop`, then click **Start simulation**.

On a computer that is already set up, start with `doctor.ps1`. `setup.ps1` keeps every tool that it finds. It installs a missing one, but never replaces, upgrades, or removes one that is unsuitable; it lists it for you to fix. While the doctor reports Node.js as `FAIL`, setup offers neither pnpm nor the workspace packages. The scripts do not edit `PATH`, but the installers that you confirm can add their program to it.

### Reading the doctor's output

| Result    | Meaning                                                                         |
| --------- | ------------------------------------------------------------------------------- |
| `PASS`    | Found and suitable, as far as that can be seen without using it                 |
| `WARN`    | Works or may work, but differs from the recommendation                          |
| `FAIL`    | The selected workflow needs it, and it is missing or unsuitable                 |
| `UNKNOWN` | Cannot be decided safely, for example because asking the tool could download it |
| `SKIP`    | Not needed for the selected workflow                                            |

It exits with 1 if there is a `FAIL`, with 3 if there is only an `UNKNOWN`, with 2 if it could not run, and otherwise with 0. A `PASS` is no proof of function. In particular, a model or a Python environment is only found and compared with the pins; LVK Studio checks the MediaPipe binary itself before each camera start, and whether tracking works shows only when it runs.

The doctor sees the variables of the shell that it runs in, so check camera workflows from [`lvk-shell.bat`](#local-settings).

## Native Core

### Dummy build

```bat
powershell -NoProfile -ExecutionPolicy RemoteSigned -File scripts\windows\build-native.ps1
```

This builds the `Release` configuration without OpenCV into `native/tracker-core/build`, where LVK Studio looks for it. `-Configuration` selects `Debug`, `RelWithDebInfo`, or `MinSizeRel` instead. `-VerifyOnly` builds nothing and reports on an existing build.

### OpenCV build for the camera

This needs [vcpkg](https://github.com/microsoft/vcpkg) with OpenCV. The scripts do not install it, because it is a long download and build. In a folder of your choice outside the repository:

```bat
git clone https://github.com/microsoft/vcpkg
cd vcpkg
bootstrap-vcpkg.bat -disableMetrics
vcpkg install opencv4:x64-windows
```

CI uses the vcpkg commit named by `LVK_VCPKG_COMMIT` in [`native-ci.yml`](../../.github/workflows/native-ci.yml). Check it out before the bootstrap step if you want the same versions. Then build:

```bat
powershell -NoProfile -ExecutionPolicy RemoteSigned -File scripts\windows\build-native.ps1 -OpenCV -ToolchainFile "<vcpkg-root>\scripts\buildsystems\vcpkg.cmake"
```

With `VCPKG_ROOT` set, `-ToolchainFile` is not needed. The build stops before compiling if CMake does not find OpenCV, so it never turns into a dummy build unnoticed.

### Runtime DLLs

vcpkg copies the OpenCV DLLs next to `lvk-tracker-core.exe`, and the build puts `lvk-fnv1a32.dll` there. The script uses the default build ("Route A"), which starts the new executable with only the Windows directories on `PATH` and fails if a DLL is missing. It then repeats this check for exactly the built configuration. Neither opens the camera. The full contract is in the [local runtime checklist](../../docs/LOCAL_RUNTIME_CHECKLIST.md#6-opencv-camera-pipeline-when-available).

### Which executable LVK Studio starts

LVK Studio starts the first existing file in this order, no matter which one is newest:

1. `native/tracker-core/build/lvk-tracker-core.exe`
2. `native/tracker-core/build/Debug/lvk-tracker-core.exe`
3. `native/tracker-core/build/Release/lvk-tracker-core.exe`
4. `native/tracker-core/build/RelWithDebInfo/lvk-tracker-core.exe`
5. `native/tracker-core/build/MinSizeRel/lvk-tracker-core.exe`

An old `Debug` build therefore hides a new `Release` build. `build-native.ps1` then reports `MISMATCH` with both locations and SHA-256 digests, and exits with 3. It removes nothing: rename or delete the obsolete file yourself, and confirm with `-VerifyOnly`.

The report also names the source commit and says whether the working tree has changes. That describes the checkout at that moment. It does not prove what an executable that already existed was built from.

## Camera: Face and Upper Body

Both sources are experimental. Read their [prerequisites](../../apps/desktop-tauri/README.md#native-core-camera-experimental-prerequisites) first.

1. Build Native Core with OpenCV, as above.
2. Create the Python environment in a new folder outside the repository. `setup.ps1` finds a Python 3.11 (64-bit) installation from python.org, or takes one with `-BasePython <python.exe>`:

   ```bat
   powershell -NoProfile -ExecutionPolicy RemoteSigned -File scripts\windows\setup.ps1 -Workflow Camera -VenvPath "<new-folder>"
   ```

   It installs the packages of [`requirements-windows-py311.txt`](../../apps/desktop-tauri/mediapipe/requirements-windows-py311.txt) with their exact versions and hashes, using the interpreter of that folder. An environment with other versions is left alone; choose a new folder.

3. Get a Face Landmarker model, and for Upper Body also a Pose Landmarker model (`.task`), yourself. No script downloads or recommends one.
4. Enter the paths in [`env.local.bat`](#local-settings). For Upper Body also set `LVK_DEV_UPPER_BODY_TRACKING` to `1`; it only makes the source selectable.
5. Open `lvk-shell.bat`, run `doctor.ps1 -Workflow Camera` or `-Workflow UpperBody` there, and start `pnpm dev:desktop` from the same prompt.

## Local settings

`setup.ps1` offers to create `env.local.bat` for the camera workflows. By hand, from the repository root:

```bat
if not exist scripts\windows\env.local.bat copy scripts\windows\env.example.bat scripts\windows\env.local.bat
```

Edit the copy, then double-click `lvk-shell.bat` or start it from an existing prompt. Without `env.local.bat` it opens the same prompt without extra settings, which is enough for simulation and the dummy source.

The settings exist only in the new prompt and the programs started from it. The calling shell, your user and system variables, and the permanent `PATH` stay as they are. Variables that the calling shell already has are inherited; the template clears `PYTHONPATH`, `PYTHONHOME`, and the Upper Body opt-in. Type `exit` to leave the prompt.

| Variable                              | Read by                                | Purpose                                            |
| ------------------------------------- | -------------------------------------- | -------------------------------------------------- |
| `VCPKG_ROOT`                          | `build-native.ps1 -OpenCV`, the doctor | Build tool setting: the vcpkg that has `opencv4`   |
| `LVK_MEDIAPIPE_SMOKE_PYTHON`          | LVK Studio, the doctor                 | `Scripts\python.exe` of the Python environment     |
| `LVK_MEDIAPIPE_MODEL_ASSET_PATH`      | LVK Studio, the doctor                 | Face Landmarker model                              |
| `LVK_MEDIAPIPE_POSE_MODEL_ASSET_PATH` | LVK Studio, the doctor                 | Pose Landmarker model                              |
| `LVK_DEV_UPPER_BODY_TRACKING`         | LVK Studio, the doctor                 | Exactly `1` makes the Upper Body source selectable |

### Moving from a personal batch file

Keep your existing file; no script looks for it, runs it, or changes it. Copy only the values of the variables above into `env.local.bat` and adjust the paths for this computer. Leave out `setx`, changes to the permanent `PATH`, passwords, and commands that start tracking. When `lvk-shell.bat` gives you what you need, retire the old file yourself.

## Privacy and trust

- No script opens or lists a camera, starts tracking, downloads a model, or sends data about you or the computer. The doctor and `build-native.ps1` run Native Core only with `--print-runtime-capabilities`.
- The doctor uses no network. `setup.ps1` marks each step that does. These steps contact winget and the publishers' servers, the npm registry, or PyPI, and those programs follow their own privacy settings.
- The scripts' own messages contain no absolute paths and no values of variables. The output of CMake, pnpm, pip, and winget does contain local paths; check it before you post it.
- `env.local.bat` is a program. `lvk-shell.bat` runs everything in it with your rights, so put only your own commands into it. The PowerShell scripts never run or read it.
- `lvk-shell.bat` starts `cmd.exe` with `/d`, so AutoRun commands from the registry do not run in the new prompt.
- PowerShell 7 itself, unlike Windows PowerShell 5.1, sends usage telemetry to Microsoft when it starts. A script cannot prevent that. To turn it off, set `POWERSHELL_TELEMETRY_OPTOUT` to `1` before you start it.

## Manual installation

`setup.ps1` uses [winget](https://learn.microsoft.com/windows/package-manager/winget/), which is part of Windows 11. Without it, or if you prefer to do it yourself:

| Tool             | Source                                                                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Git              | <https://git-scm.com/download/win>                                                                                                                               |
| Node.js          | <https://nodejs.org/en/download>, the latest release of the major version that CI uses                                                                           |
| pnpm             | `npm install --global pnpm@<version>`, with the version of `packageManager` in `package.json`                                                                    |
| Rust             | <https://rustup.rs>                                                                                                                                              |
| MSVC and SDK     | [Build Tools for Visual Studio](https://visualstudio.microsoft.com/visual-cpp-build-tools/) with "Desktop development with C++"                                  |
| WebView2 Runtime | <https://developer.microsoft.com/microsoft-edge/webview2/> (usually part of Windows 11)                                                                          |
| CMake            | <https://cmake.org/download/>                                                                                                                                    |
| Python 3.11 x64  | <https://www.python.org/downloads/windows/>; the packages: [LVK Studio README](../../apps/desktop-tauri/README.md#native-core-camera-experimental-prerequisites) |

Then run `pnpm install --frozen-lockfile` in the repository root.

## Troubleshooting

- **A step was declined, cancelled, or failed.** Finished steps stay, and `setup.ps1` lists them. Run it again: it plans only what is still missing. A partly filled Python environment is completed; one without `Scripts\python.exe` has to be deleted by you, or choose a new folder.
- **Rust or CMake is on the saved PATH but unavailable in this shell.** Close all terminal windows and launch a fresh terminal from Start. If needed, sign out and back in. Run `rustc --version`, `cargo --version`, `cmake --version` and the doctor again. Setup skips reinstalling these tools when it finds the missing executables on the saved user or machine PATH on a local fixed drive. It does not change PATH or launch those files.
- **Rustup warns about missing MSVC prerequisites.** Setup offers MSVC before Rust when both are missing. If the warning persists, check the C++ workload and Windows SDK in Visual Studio Installer.
- **Workspace downloads time out or connections reset.** For a network timeout, `UND_ERR_SOCKET` or `ECONNRESET`, retry from the repository root with `pnpm.cmd install --frozen-lockfile --network-concurrency=4 --fetch-timeout=600000 --fetch-retries=5`. This uses the network. The options apply to this invocation only. After success, run setup again.
- **Cargo reports OS error 4551.** Windows application control can block a generated `build_script_build.exe` even when the doctor finds Rust. Check the matching event 3077 in Event Viewer under Applications and Services Logs > Microsoft > Windows > CodeIntegrity > Operational. Compare the policy ID with [Microsoft's built-in policies](https://learn.microsoft.com/windows/security/application-security/application-control/app-control-for-business/operations/inbox-wdac-policies) before attributing it to Smart App Control. Keep protection enabled and use an approved build environment. Signing the final app does not sign Cargo's intermediate executables.
- **pnpm shows as `WARN` or `UNKNOWN`.** A pnpm of another version, and Corepack, download the version of `package.json` when they first run in this repository. That is harmless, but uses the network. The doctor does not run them there for this reason.
- **"The build tree does not fit this request."** The CMake cache comes from another checkout, computer, toolchain, or configuration. Rename `native/tracker-core/build` to `native/tracker-core/build-previous` and build again. To go back, rename it again.
- **`nonzero-exit` in the OpenCV check.** The executable did not start, usually because a DLL next to it is missing (`0xC0000135`). Build again with `-OpenCV`. A tree that was first configured without vcpkg cannot be repaired; start a new one.
- **The linker cannot write `lvk-tracker-core.exe`.** Stop the Native Core session in LVK Studio first.
- **LVK Studio does not offer or start a camera source.** Start it from `lvk-shell.bat`, because it reads the variables only at its start.

## Cleaning up

Nothing is installed into Windows except the programs that you confirmed; remove those in Settings > Apps, and pnpm with `npm uninstall --global pnpm`. Everything else you can delete yourself: `node_modules`, `native/tracker-core/build`, `apps/desktop-tauri/src-tauri/target`, your vcpkg folder, your Python environment, and `env.local.bat`. The scripts themselves delete nothing.

## Known limitations

- Windows 11 x64 is the only target. The scripts warn on other Windows versions and do not support ARM64.
- The doctor finds Visual Studio through its installer, and a base Python through its registration. It does not see unusual installations of either.
- Node.js or Rust from Volta, mise, proto, asdf, or vfox is reported as `UNKNOWN`, because their launchers can download a version when they run.
- `build-native.ps1` supports OpenCV through a vcpkg toolchain only.
- The path rules for the Python and model files are a simplified copy of LVK Studio's, which has the last word.
