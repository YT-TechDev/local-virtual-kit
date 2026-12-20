// English UI strings. This object defines the translation key set; ja.ts must
// provide exactly the same keys (enforced by its type and by tests).
// Protocol identifiers, IPC command names and error codes are never translated.
export const en = {
  // Navigation
  studio: "Studio",
  tracking: "Tracking",
  avatar: "Avatar",
  obs: "OBS Output",
  settings: "Settings",
  workspace: "Workspace",
  preferences: "Preferences",
  menu: "Menu",
  about: "About",

  // Build and runtime
  previewBuild: "Development preview",
  simulation: "Simulation only",
  offline: "No runtime network calls",
  versionTag: "v{{version}}",

  // Simulation controls and status
  start: "Start simulation",
  stop: "Stop simulation",
  idle: "Stopped",
  running: "Simulating",
  live: "SIMULATED",

  // Page headings
  settingsTitle: "Application settings",
  studioDesc: "Control your avatar and simulated tracking session.",
  trackingDesc: "Choose which synthetic movements to simulate.",
  avatarDesc:
    "Explore the built-in procedural model. Model import and rig mapping are not implemented.",
  obsDesc:
    "Configure a proposed output layout. No OBS source, server or stream is created.",
  settingsDesc: "Preferences are stored locally on this device.",
  settingsDescBrowser:
    "Browser preview: preferences are kept in memory and are not saved.",

  // Preview
  preview: "Avatar preview",
  output: "Output preview",
  previewTag: "Preview",
  builtIn: "LVK · Studio dummy",
  dummy: "Synthetic motion",
  front: "Front",
  side: "Three-quarter",
  fit: "Fit",
  resetView: "Reset view",
  mockNotice: "Demo movement only — no real tracking, camera, or Native Core.",
  fallbackLabel: "WebGL unavailable · 2D fallback",
  fallbackAria: "2D dummy avatar",

  // Tracking mode
  mode: "Tracking mode",
  face: "Face",
  faceUpperBody: "Face + Upper Body",
  experimental: "Experimental",
  faceDesc: "Head rotation and facial expressions.",
  upperDesc: "Face, shoulders and arm poses.",
  stopFirst: "Stop simulation to change the tracking mode.",

  // Motion
  motion: "Motion controls",
  smoothing: "Smoothing",
  sensitivity: "Motion amplitude",

  // Model and input
  model: "Avatar model",
  avatarView: "Avatar controls",
  modelImport: "Import model",
  unavailable: "Not implemented",
  input: "Input source",
  noCamera: "No camera or native connection.",
  inspector: "Inspector",

  // Session and signals
  status: "Session",
  active: "Active mode",
  none: "None",
  fps: "Preview FPS",
  signal: "Simulated signals",
  head: "Head",
  expression: "Expression",
  arms: "Arms",
  notActive: "Inactive",

  // Avatar controls
  color: "Avatar color",
  grid: "Floor grid",
  sceneBackground: "Stage background",
  slate: "Slate",
  black: "Black",

  // Output controls
  resolution: "Canvas size",
  background: "Background",
  transparent: "Transparent",
  solid: "Solid",
  noObs:
    "OBS connection is not implemented. These options only change the local output preview.",
  obsStatus: "OBS bridge not connected",

  // Settings categories
  general: "General",
  appearance: "Appearance",
  camera: "Camera",
  calibration: "Calibration",
  performance: "Performance",
  diagnostics: "Diagnostics",

  // General
  language: "Language",
  system: "System",
  english: "English",
  japanese: "日本語",
  local: "Local settings",
  reset: "Reset preferences",
  resetConfirm: "Reset all preferences to their defaults?",
  cancel: "Cancel",
  confirm: "Reset",
  closeFailedTitle: "Settings not saved",
  closeFailedBody:
    "Your latest settings could not be saved. Keep LVK Studio open to try again, or close without saving.",
  keepOpen: "Keep open",
  closeWithoutSaving: "Close without saving",

  // Appearance
  theme: "Theme",
  dark: "Dark",
  light: "Light",

  // Performance
  targetFps: "Target preview FPS",
  fpsOption: "{{value}} FPS",
  fpsDesc: "Rendering only, not tracking throughput.",

  // Not implemented categories
  notImplementedDesc:
    "Not implemented in this build. LVK Studio does not access cameras or other hardware yet.",
  device: "Physical device",
  notConnected: "Not connected",

  // Diagnostics
  diagnosticDesc:
    "This build does not start Native Core or any other process. Values on this screen describe the simulation and local settings only.",
  settingsStorage: "Settings storage",
  storageTauri: "Local file (desktop app)",
  storageBrowser: "Memory only (browser preview)",

  // About
  version: "Version",
  runtime: "Runtime",
  runtimeTauri: "Desktop app (Tauri)",
  runtimeBrowser: "Browser preview",
  privacy: "Privacy",
  privacyDesc:
    "No camera access, remote inference, telemetry or external API calls.",

  // Persistence status
  saved: "Saved on this device",
  saving: "Saving…",
  defaultsInUse: "Default settings",
  memoryOnly: "Not saved (browser preview)",
  saveFailed: "Settings could not be saved",
  saveDisabled: "Settings unavailable — changes are not saved",

  // Persistence errors (by machine-readable code)
  errorConfigDirUnavailable: "The settings folder could not be located.",
  errorInvalidSettings: "The settings were rejected as invalid.",
  errorWriteFailed: "The settings file could not be written.",
  errorIpcFailed: "The desktop backend could not be reached.",
  errorInvalidResponse: "The desktop backend returned an unexpected response.",
  errorRecoveryFailed:
    "The existing settings file could not be opened or moved aside, so it is left unchanged and nothing is saved over it.",

  // Settings file load issues (by machine-readable code)
  loadIssueMalformed:
    "The settings file could not be read. Defaults are in use.",
  loadIssueUnsupportedVersion:
    "The settings file was written by an unsupported version. Defaults are in use.",
  loadIssueInvalid:
    "The settings file contained invalid values. Defaults are in use.",
  loadIssueReadFailed:
    "The settings file could not be opened. Defaults are in use and changes are not saved.",
  loadIssuePreserved: "The previous file was kept as {{file}}.",
  loadIssueNotPreserved:
    "It could not be moved aside, so it was left unchanged and changes are not saved.",
} as const;

export type TranslationKey = keyof typeof en;
