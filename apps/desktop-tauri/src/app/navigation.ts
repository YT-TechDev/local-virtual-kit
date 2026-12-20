import {
  Activity,
  Camera,
  Focus,
  Globe,
  Grid2X2,
  Info,
  Monitor,
  ScanFace,
  Shield,
  SunMoon,
  UserRound,
  type LucideIcon,
} from "lucide-react";

export type WorkspacePage = "studio" | "tracking" | "avatar" | "obs";
export type Page = WorkspacePage | "settings";
export type Category =
  | "general"
  | "appearance"
  | "camera"
  | "tracking"
  | "calibration"
  | "avatar"
  | "obs"
  | "performance"
  | "diagnostics"
  | "about";

export const WORKSPACE_PAGES: readonly (readonly [
  WorkspacePage,
  LucideIcon,
])[] = [
  ["studio", Grid2X2],
  ["tracking", ScanFace],
  ["avatar", UserRound],
  ["obs", Monitor],
];

/** Second-level settings navigation from the prototype. */
export const SETTINGS_CATEGORIES: readonly (readonly [Category, LucideIcon])[] =
  [
    ["general", Globe],
    ["appearance", SunMoon],
    ["camera", Camera],
    ["tracking", ScanFace],
    ["calibration", Focus],
    ["avatar", UserRound],
    ["obs", Monitor],
    ["performance", Activity],
    ["diagnostics", Shield],
    ["about", Info],
  ];

/** Categories shown but not implemented in this build (no hardware access). */
export const UNIMPLEMENTED_CATEGORIES: readonly Category[] = [
  "camera",
  "calibration",
];

export const PAGE_DESCRIPTIONS = {
  studio: "studioDesc",
  tracking: "trackingDesc",
  avatar: "avatarDesc",
  obs: "obsDesc",
  settings: "settingsDesc",
} as const satisfies Record<Page, string>;
