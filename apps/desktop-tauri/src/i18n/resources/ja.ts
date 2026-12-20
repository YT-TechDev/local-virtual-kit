import type { TranslationKey } from "./en";

// Japanese UI strings. The type requires exactly the keys defined in en.ts.
export const ja: Record<TranslationKey, string> = {
  // Navigation
  studio: "スタジオ",
  tracking: "トラッキング",
  avatar: "アバター",
  obs: "OBS 出力",
  settings: "設定",
  workspace: "ワークスペース",
  preferences: "環境設定",
  menu: "メニュー",
  about: "このアプリについて",

  // Build and runtime
  previewBuild: "開発プレビュー",
  simulation: "シミュレーションのみ",
  offline: "実行時の外部通信なし",
  versionTag: "v{{version}}",

  // Simulation controls and status
  start: "シミュレーション開始",
  stop: "シミュレーション停止",
  idle: "停止中",
  running: "シミュレーション中",
  live: "シミュレーション",

  // Page headings
  settingsTitle: "アプリ設定",
  studioDesc:
    "アバターとシミュレーションのトラッキングセッションを操作します。",
  trackingDesc: "シミュレーションする動作を選択します。",
  avatarDesc:
    "内蔵のプロシージャルモデルを確認できます。モデル読込とリグ設定は未実装です。",
  obsDesc:
    "出力レイアウトを設定できます。OBS ソース・サーバー・配信は作成しません。",
  settingsDesc: "設定はこの端末内に保存されます。",
  settingsDescBrowser:
    "ブラウザプレビュー: 設定はメモリ上のみで、保存されません。",

  // Preview
  preview: "アバタープレビュー",
  output: "出力プレビュー",
  previewTag: "プレビュー",
  builtIn: "LVK · ダミーモデル",
  dummy: "合成モーション",
  front: "正面",
  side: "斜め",
  fit: "全体表示",
  resetView: "視点をリセット",
  mockNotice:
    "デモ動作のみ — 実際のトラッキング、カメラ、Native Core は使用しません。",
  fallbackLabel: "WebGL 非対応 · 2D 代替表示",
  fallbackAria: "2D ダミーアバター",

  // Tracking mode
  mode: "トラッキングモード",
  face: "顔",
  faceUpperBody: "顔 + 上半身",
  experimental: "実験的",
  faceDesc: "頭部の回転と表情。",
  upperDesc: "顔・肩・腕のポーズ。",
  stopFirst: "モードを変更するには停止してください。",

  // Motion
  motion: "モーション設定",
  smoothing: "スムージング",
  sensitivity: "動きの振幅",

  // Model and input
  model: "アバターモデル",
  avatarView: "アバター操作",
  modelImport: "モデルを読み込む",
  unavailable: "未実装",
  input: "入力ソース",
  noCamera: "カメラ・ネイティブ接続なし。",
  inspector: "インスペクター",

  // Session and signals
  status: "セッション",
  active: "動作中のモード",
  none: "なし",
  fps: "描画 FPS",
  signal: "シミュレーション信号",
  head: "頭部",
  expression: "表情",
  arms: "腕",
  notActive: "無効",

  // Avatar controls
  color: "アバターの色",
  grid: "床グリッド",
  sceneBackground: "ステージ背景",
  slate: "スレート",
  black: "黒",

  // Output controls
  resolution: "キャンバスサイズ",
  background: "背景",
  transparent: "透明",
  solid: "不透明",
  noObs:
    "OBS 接続は未実装です。これらの設定はローカルの出力プレビューにのみ反映されます。",
  obsStatus: "OBS ブリッジ未接続",

  // Settings categories
  general: "一般",
  appearance: "外観",
  camera: "カメラ",
  calibration: "キャリブレーション",
  performance: "パフォーマンス",
  diagnostics: "診断",

  // General
  language: "言語",
  system: "システム",
  english: "English",
  japanese: "日本語",
  local: "ローカル設定",
  reset: "設定をリセット",
  resetConfirm: "すべての設定を既定値に戻しますか？",
  cancel: "キャンセル",
  confirm: "リセット",
  closeFailedTitle: "設定を保存できませんでした",
  closeFailedBody:
    "最新の設定を保存できませんでした。LVK Studio を開いたままにして再試行するか、保存せずに閉じてください。",
  keepOpen: "開いたままにする",
  closeWithoutSaving: "保存せずに閉じる",

  // Appearance
  theme: "テーマ",
  dark: "ダーク",
  light: "ライト",

  // Performance
  targetFps: "プレビュー目標 FPS",
  fpsOption: "{{value}} FPS",
  fpsDesc: "描画性能のみ。トラッキング性能ではありません。",

  // Not implemented categories
  notImplementedDesc:
    "このビルドでは未実装です。LVK Studio はまだカメラやその他のハードウェアにアクセスしません。",
  device: "物理デバイス",
  notConnected: "未接続",

  // Diagnostics
  diagnosticDesc:
    "このビルドは Native Core などのプロセスを起動しません。この画面の情報はシミュレーションとローカル設定のみを示します。",
  settingsStorage: "設定の保存先",
  storageTauri: "ローカルファイル（デスクトップアプリ）",
  storageBrowser: "メモリのみ（ブラウザプレビュー）",

  // About
  version: "バージョン",
  runtime: "実行環境",
  runtimeTauri: "デスクトップアプリ（Tauri）",
  runtimeBrowser: "ブラウザプレビュー",
  privacy: "プライバシー",
  privacyDesc:
    "カメラアクセス、リモート推論、テレメトリー、外部 API 呼び出しなし。",

  // Persistence status
  saved: "この端末に保存済み",
  saving: "保存中…",
  defaultsInUse: "既定の設定",
  memoryOnly: "保存されません（ブラウザプレビュー）",
  saveFailed: "設定を保存できませんでした",
  saveDisabled: "設定を利用できません — 変更は保存されません",

  // Persistence errors (by machine-readable code)
  errorConfigDirUnavailable: "設定フォルダーが見つかりませんでした。",
  errorInvalidSettings: "設定が無効として拒否されました。",
  errorWriteFailed: "設定ファイルを書き込めませんでした。",
  errorIpcFailed: "デスクトップバックエンドに接続できませんでした。",
  errorInvalidResponse:
    "デスクトップバックエンドから予期しない応答がありました。",
  errorRecoveryFailed:
    "既存の設定ファイルを開けないか退避できなかったため、そのまま残しており、上書き保存はしません。",

  // Settings file load issues (by machine-readable code)
  loadIssueMalformed:
    "設定ファイルを読み取れませんでした。既定の設定を使用しています。",
  loadIssueUnsupportedVersion:
    "設定ファイルは非対応のバージョンで作成されています。既定の設定を使用しています。",
  loadIssueInvalid:
    "設定ファイルに無効な値が含まれていました。既定の設定を使用しています。",
  loadIssueReadFailed:
    "設定ファイルを開けませんでした。既定の設定を使用しており、変更は保存されません。",
  loadIssuePreserved: "以前のファイルは {{file}} として保存されています。",
  loadIssueNotPreserved:
    "ファイルを退避できなかったため、そのまま残しており、変更は保存されません。",
};
