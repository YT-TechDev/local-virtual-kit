@echo off
rem Template for the local settings of scripts\windows\lvk-shell.bat.
rem
rem Copy it once to env.local.bat in this directory and edit the copy:
rem     copy scripts\windows\env.example.bat scripts\windows\env.local.bat
rem Git ignores env.local.bat. lvk-shell.bat runs it as a program, so put only
rem commands into it that you trust, and no passwords or tokens.
rem
rem Simulation and the Native Core dummy source need nothing from this file.
rem To use a setting, remove "rem " in front of it and replace the example path.
rem Paths must be absolute, on a local drive. Keep the quotes where they are;
rem a path with spaces needs no others.

rem --- Building Native Core with OpenCV (build-native.ps1 -OpenCV) ----------
rem Not read by LVK itself. VCPKG_ROOT is vcpkg's own variable: a vcpkg that has
rem opencv4 installed for x64-windows.
rem set "VCPKG_ROOT=C:\path\to\vcpkg"

rem --- LVK Studio: Native Core (Camera, experimental) -----------------------
rem The python.exe of the virtual environment with the pinned MediaPipe, and a
rem Face Landmarker model (.task) that you provide yourself.
rem set "LVK_MEDIAPIPE_SMOKE_PYTHON=C:\path\to\mediapipe-venv\Scripts\python.exe"
rem set "LVK_MEDIAPIPE_MODEL_ASSET_PATH=C:\path\to\models\face_landmarker.task"
rem Studio refuses the camera sources while one of these has a value.
set "PYTHONPATH="
set "PYTHONHOME="

rem --- LVK Studio: Native Core (Camera + Upper Body, experimental) ----------
rem Also needs a Pose Landmarker model (.task) that you provide yourself.
rem set "LVK_MEDIAPIPE_POSE_MODEL_ASSET_PATH=C:\path\to\models\pose_landmarker.task"
rem Off by default. Exactly 1 makes the source selectable; it starts nothing.
set "LVK_DEV_UPPER_BODY_TRACKING="
