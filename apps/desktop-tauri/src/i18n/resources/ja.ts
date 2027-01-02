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
  offline: "LVK による外部通信なし",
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
    "シミュレーションまたはローカルの Native Core セッションでアバターを操作します。",
  trackingDesc: "実行ソース、トラッキングモード、動きを選択します。",
  avatarDesc:
    "内蔵のプロシージャルモデルを確認できます。モデル読込とリグ設定は未実装です。",
  obsDesc:
    "Native Core セッションのモーションを、この PC の OBS で表示する Web Preview へ送ります。",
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

  // Runtime source
  runtimeSource: "実行ソース",
  sourceSimulation: "シミュレーション",
  sourceNativeDummy: "Native Core（ダミー）",
  sourceNativeCamera: "Native Core（カメラ・実験的）",
  sourceNativeCameraUpperBody: "Native Core（カメラ + 上半身・実験的）",
  sourceNativeUnknown: "Native Core（確認中…）",
  sourceSimulationDesc:
    "アプリ内で生成する合成モーション。カメラもプロセスも使いません。",
  sourceNativeDummyDesc:
    "ローカルの Native Core を内蔵ダミーカメラで実行します。実際のカメラトラッキングではありません。",
  sourceNativeCameraDesc:
    "Web カメラとローカルの MediaPipe 環境で顔をトラッキングします。カメラは開始を押したときだけ開きます。",
  sourceNativeCameraUpperBodyDesc:
    "顔に加えて肩と腕もトラッキングします。Pose モデルと対応する Windows 11 が必要です。カメラは開始を押したときだけ開きます。",
  sourceLocked:
    "実行ソースを変更するには、実行中のセッションを停止してください。",
  sourceDesktopOnly: "Native Core はデスクトップアプリからのみ起動できます。",
  sourceCameraWindowsOnly:
    "Native Core のカメラソースは Windows でのみ利用できます。",
  sourceUpperBodyOptIn:
    "上半身トラッキングは開発用機能です。有効にするには LVK_DEV_UPPER_BODY_TRACKING=1 を設定し、LVK Studio を再起動してください。",

  // Native Core session
  nativeStart: "Native Core 開始",
  nativeCameraStart: "カメラトラッキング開始",
  nativeStop: "Native Core 停止",
  nativeIdle: "未起動",
  nativeStarting: "起動中…",
  nativeChecking: "確認中…",
  nativeRunning: "実行中",
  nativeStopping: "停止中…",
  nativeStopped: "停止済み",
  nativeError: "エラー",
  nativeLive: "NATIVE ダミー",
  nativeNotice:
    "Native Core ダミーパイプライン — Native Core が生成する合成テストデータです。カメラは開かず、トラッキングも行いません。",
  nativeCameraNotice:
    "実験的な顔トラッキングです。セッション中は Native Core が Web カメラを読み取り、MediaPipe がこの PC 上で顔をトラッキングします。LVK はカメラ画像を保存も送信もしません。",
  nativeUpperBodyNotice:
    "実験的な顔・上半身トラッキングです。セッション中は Native Core が Web カメラを読み取り、MediaPipe がこの PC 上で顔・肩・腕をトラッキングします。LVK はカメラ画像を保存も送信もしません。",
  nativeUnknownNotice:
    "Native Core セッションが実行中かどうかを確認しています。確認できるまではカメラを使用中の可能性があります。停止で終了できます。",
  nativeInput: "Native Core ダミーカメラ",
  nativeCameraInput: "ローカルの Web カメラ",
  requestedCapture: "カメラへの要求値",
  requestedCaptureValue:
    "カメラ {{index}} · {{width}}×{{height}} · {{fps}} FPS",
  nativeFrames: "MotionFrame",
  nativeReceiving: "受信中",
  nativeWaiting: "最初のフレームを待機中",
  nativeNotReceiving: "現在のフレームなし",
  nativeFramesNoAnswer: "不明（バックエンドが応答していません）",
  nativeFramesNone: "なし（実行中のセッションなし）",
  nativeAccepted: "受理したフレーム",
  nativeRejected: "破棄した行",
  nativeNoFrame:
    "Native Core は起動しましたが、有効な MotionFrame をまだ受信していません。",
  nativeUncertain:
    "Native Core が実行中かどうかを確認できません。確認を続けています。セッションがある場合は停止で終了できます。",
  nativeShuttingDown:
    "LVK Studio を終了中のため、Native Core の新しいセッションは開始できません。",
  nativeCleanupPending:
    "以前の Native Core セッションの終了を確認できていません。新しいセッションを開始する前に、もう一度停止してください。",
  faceTracking: "顔トラッキング",
  faceTracked: "顔を検出中",
  faceNotTracked: "顔を検出していません",
  faceNoFrames: "—",
  faceTrackingHint:
    "顔を検出していない間もフレームは届き、アバターは中立の姿勢になります。検出されない状態が続く場合は、MediaPipe が動作していない可能性があるため、停止してから開始し直してください。",
  nativeExitCode: "終了コード",
  nativeContainment: "プロセスの封じ込め",
  containmentJobObject: "Windows ジョブオブジェクト（アプリと共に終了）",
  containmentChildProcess: "子プロセス",
  nativeFaceOnly: "顔（Native Core v1）",
  nativeFaceAndUpperBody: "顔 + 上半身（Native Core v2）",
  nativeSignals: "Native Core 信号",
  nativeUpperBodyUnavailable: "利用不可（顔データのみ）",
  upperBodyTracking: "上半身トラッキング",
  upperBodyTracked: "上半身を検出中",
  upperBodyPartial: "一部を検出中",
  upperBodyNotDetected: "上半身を検出していません",
  upperBodyNoData: "現在のデータなし",
  upperBodyNotRunning: "トラッキング停止中",
  upperBodyFailed: "トラッキング失敗（セッションを再開始してください）",
  modeSimulationOnly:
    "このモードはシミュレーションにのみ適用されます。Native Core では、トラッキングの対象は実行ソースで決まります。",
  amplitudeSimulationOnly: "動きの振幅はシミュレーションにのみ適用されます。",

  // Native Core errors (by machine-readable code)
  nativeErrorExecutableNotFound:
    "Native Core のビルドが見つかりません。先にこのリポジトリで Native Core をビルドしてください。",
  nativeErrorCameraUnsupported:
    "カメラトラッキングは Windows でのみ利用できるため、何も起動しませんでした。",
  nativeErrorPythonNotConfigured:
    "MediaPipe 用の Python が設定されていません。LVK_MEDIAPIPE_SMOKE_PYTHON にローカルの python.exe を設定し、LVK Studio を再起動してください。何も起動していません。",
  nativeErrorPythonInvalid:
    "LVK_MEDIAPIPE_SMOKE_PYTHON が、ローカルドライブ上の使用可能な Python プログラムを指していません。何も起動していません。",
  nativeErrorModelNotConfigured:
    "顔モデルが設定されていません。LVK_MEDIAPIPE_MODEL_ASSET_PATH にローカルの Face Landmarker モデルファイルを設定し、LVK Studio を再起動してください。何も起動していません。",
  nativeErrorModelInvalid:
    "LVK_MEDIAPIPE_MODEL_ASSET_PATH が、ローカルドライブ上の使用可能なファイルを指していません。何も起動していません。",
  nativeErrorHelperUnavailable:
    "このリポジトリの MediaPipe ヘルパースクリプトが見つからないか、そのパスを使用できません。何も起動していません。",
  nativeErrorMediapipeUnverified:
    "設定された Python が、LVK で検証済みの MediaPipe（0.10.33）を含む Python 3.11 の仮想環境ではないか、PYTHONPATH または PYTHONHOME が設定されています。LVK Studio の README に従って環境を準備してください。何も起動していません。",
  nativeErrorUpperBodyNotEnabled:
    "上半身トラッキングが有効になっていません。LVK_DEV_UPPER_BODY_TRACKING=1 を設定し、LVK Studio を再起動してください。何も起動していません。",
  nativeErrorCameraConfigInvalid:
    "今回の開始に使うカメラ設定が正しくありません。「設定 > カメラ」で確認してください。何も起動していません。",
  nativeErrorPoseModelNotConfigured:
    "Pose モデルが設定されていません。LVK_MEDIAPIPE_POSE_MODEL_ASSET_PATH にローカルの Pose Landmarker モデルファイルを設定し、LVK Studio を再起動してください。何も起動していません。",
  nativeErrorPoseModelInvalid:
    "LVK_MEDIAPIPE_POSE_MODEL_ASSET_PATH が、ローカルドライブ上の使用可能なファイルを指していません。何も起動していません。",
  nativeErrorPoseHelperUnavailable:
    "このリポジトリの MediaPipe Pose ヘルパースクリプトが見つからないか、そのパスを使用できません。何も起動していません。",
  nativeErrorChecksumLibraryUnavailable:
    "Native Core のプログラムと同じ場所に lvk-fnv1a32.dll が見つかりません。Native Core をビルドし直してください。何も起動していません。",
  nativeErrorUpperBodyStartupExit:
    "Native Core が有効な MotionFrame を送信する前に終了しました。上半身トラッキングには、x64 版 Windows 11 ワークステーション（ビルド 26200 以降）、OpenCV 対応でビルドした Native Core、指定の Python パッケージすべて、有効な顔モデルと Pose モデル、他のアプリが使用していないカメラが必要です。",
  nativeErrorCameraStartupExit:
    "Native Core が有効な MotionFrame を送信する前に終了しました。OpenCV 対応でビルドされているか、指定の Python パッケージがすべてインストールされているか、モデルファイルが有効か、他のアプリがカメラを使用していないかを確認してください。",
  nativeErrorContainmentFailed:
    "プロセスの封じ込めを設定できなかったため、Native Core を実行しませんでした。",
  nativeErrorSpawnFailed: "OS が Native Core を起動できませんでした。",
  nativeErrorStartupExit:
    "Native Core が有効な MotionFrame を送信する前に終了しました。",
  nativeErrorUnexpectedExit: "Native Core が予期せず終了しました。",
  nativeErrorTerminationUnconfirmed:
    "Native Core に停止を要求しましたが、終了を確認できませんでした。",
  nativeErrorPreviousSessionUnresolved:
    "以前の Native Core セッションがまだ終了していないため、新しいセッションを開始しませんでした。",
  nativeErrorObsPortInUse:
    "別のプログラムが 127.0.0.1:45731 を使用しているため、OBS 出力を開けませんでした。Native Core もカメラも起動していません。そのプログラム（別の LVK Studio や単体の MotionFrame ブリッジなど）を終了するか、OBS 出力をオフにしてから、もう一度開始してください。",
  nativeErrorObsOutputFailed:
    "OBS 出力を開けませんでした。Native Core もカメラも起動していません。もう一度開始するか、先に OBS 出力をオフにしてください。",
  nativeErrorObsCleanupUnresolved:
    "Native Core は終了しましたが、OBS 出力が閉じたことを確認できませんでした。確認できるまで新しいセッションは開始できません。もう一度停止してください。",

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
  outputPreviewOnly:
    "これらの設定は LVK Studio 内のプレビューにのみ反映され、OBS には送られません。",

  // OBS output
  obsEnable: "次のセッションの OBS 出力",
  obsEnableDesc:
    "既定ではオフで、保存されません。Native Core を開始したときにだけ開きます。",
  obsNeedsNative:
    "シミュレーションには OBS 出力がありません。先にスタジオ画面で Native Core のソースを選んでください。",
  obsLocked: "この設定を変更するには、セッションを停止してください。",
  obsState: "現在の出力",
  obsOff: "オフ",
  obsOpening: "開いています…",
  obsListening: "オン",
  obsClosing: "閉じています…",
  obsFailed: "失敗",
  obsUnconfirmed: "終了を確認できていません",
  obsClients: "接続中のクライアント",
  obsFramesPublished: "送信したフレーム",
  obsEnded:
    "OBS 出力が予期せず終了しました。自動では再開しません。LVK Studio 内のトラッキングは続いています。OBS で再び使うには、セッションを停止してから開始し直してください。",
  obsAcceptFailing:
    "現在、OBS からの新しい接続を受け付けられません。LVK Studio は再試行を続けています。接続済みのものには影響しません。",
  obsSetup: "OBS での使い方",
  obsStepStart:
    "OBS 出力をオンにしてから、画面上部のボタンで Native Core を開始します。",
  obsStepPreview:
    "LVK のリポジトリで Web Preview を起動します。LVK Studio は自動では起動しません。",
  obsStepSetup:
    "アバターを選ぶ場合は、OBS のブラウザソースでこのアドレスを開き、「対話」で操作します。",
  obsStepSource:
    "その後、OBS のブラウザソースの URL にこのアドレスを設定します。",
  obsEndpoint: "モーションデータの固定アドレス",
  copyAddress: "コピー",
  copySetupUrl: "アバター選択用アドレスをコピー",
  copyObsUrl: "OBS ブラウザソース用アドレスをコピー",
  copyMotionEndpoint: "モーションデータのアドレスをコピー",
  openAddress: "ブラウザで開く",
  openSetupUrl: "アバター選択用アドレスを既定のブラウザで開く",
  openObsUrl: "OBS ブラウザソース用アドレスを既定のブラウザで開く",
  openPending: "既定のブラウザを開くようシステムに依頼しています…",
  openRequested:
    "このアドレスを既定のブラウザで開くようシステムに依頼しました。ページが表示されたかどうかは確認しません。",
  openFailed:
    "既定のブラウザを開けませんでした。上のアドレスをコピーして手動で開いてください。",
  openNote:
    "「ブラウザで開く」は、Web Preview の起動中にページが表示されるかを確認するためのものです。Web Preview、Native Core、OBS は起動しません。OBS のブラウザは保存領域が別なので、アバターはここではなく OBS 側で選んでください。",
  openDesktopOnly:
    "既定のブラウザで開く機能は、デスクトップアプリでのみ使えます。アドレスのコピーはできます。",
  obsPrivacy:
    "送るのはモーションデータだけで、カメラ画像は送りません。このアドレスにはこの PC からしか接続できませんが、パスワードはありません。出力が開いている間は、この PC の他のプログラムも接続してモーションデータを読み取れます。",
  obsPreviewNotice:
    "このプレビューは LVK Studio が描画しています。OBS では Web Preview が独自にアバターを描画し、ここで選んだアバター・背景・キャンバスサイズは送られません。",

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
  nativeCleanupTitle: "セッションが終了していません",
  nativeCleanupBody:
    "Native Core の停止と OBS 出力の終了を確認できなかったため、ウィンドウを開いたままにしています。もう一度試すか、LVK Studio を開いたままにしてください。",
  tryAgain: "再試行",

  // Appearance
  theme: "テーマ",
  dark: "ダーク",
  light: "ライト",

  // Performance
  targetFps: "プレビュー目標 FPS",
  fpsOption: "{{value}} FPS",
  fpsDesc: "描画性能のみ。トラッキング性能ではありません。",

  // Camera settings
  cameraDesc:
    "Native Core のカメラソースを開始するときに、この値をカメラに要求します。測定値ではなく要求値のため、実際のサイズやフレームレートは異なることがあります。LVK Studio はカメラを検索せず、この画面の操作でカメラが開くこともありません。",
  cameraIndex: "カメラ番号",
  cameraIndexDesc:
    "通常は 0 が既定の Web カメラです。複数ある場合は 1、2 と順に試してください。",
  cameraWidth: "要求する幅",
  cameraHeight: "要求する高さ",
  cameraPixels: "ピクセル単位です。",
  cameraFps: "要求する撮影 FPS",
  cameraFpsDesc:
    "カメラだけの設定です。プレビューの FPS は「パフォーマンス」で別に設定します。",
  cameraInvalidInteger: "{{min}} から {{max}} までの整数を入力してください。",
  cameraInvalidNumber: "{{min}} から {{max}} までの数値を入力してください。",
  cameraLocked:
    "変更するにはセッションを停止してください。セッション中は開始時の値が使われます。",
  cameraLockedChecking:
    "Native Core セッションの開始・停止・確認中は変更できません。",
  cameraInputBlocksStart:
    "カメラ設定に正しくない値があるため、カメラトラッキングを開始できません。",
  cameraOpenSettings: "カメラ設定を開く",
  cameraSizeAdvisory:
    "{{width}}×{{height}} のフレームは、ローカルの MediaPipe ヘルパーが受け付ける上限 32 MiB（幅 × 高さ × 3 バイト）を超えるため、トラッキングできません。これは要求するサイズで、カメラが実際に出力するサイズは異なることがあります。このまま開始することもできます。",

  // Calibration
  calibrationDesc:
    "頭の位置が変わったときの、LVK Studio 内のアバターの動き方を設定します。頭の回転、表情、上半身、トラッキング自体は変わりません。",
  calibrationScope:
    "Web Preview（OBS で表示する場合も含む）には独自のキャリブレーションがあり、ここでの設定は送られません。",
  neutralPosition: "中立位置",
  neutralDesc:
    "アバターが中央に立つときの頭の位置です。普段の姿勢で座ってからボタンを押してください。保存されるのは結果の位置だけです。",
  neutralCapture: "現在の位置を使う",
  neutralCaptured: "現在の位置を中立位置にしました。",
  neutralUnknown: "Native Core セッションを確認中…",
  neutralNoCameraSession:
    "現在の位置を使うには、先に Native Core のカメラソースを開始してください。シミュレーションとダミーカメラでは利用者の位置を取得しません。",
  neutralNoFrame:
    "カメラセッションから現在のモーションデータが届いていません。",
  neutralNoFace: "現在、顔を検出していません。",
  calibrationSensitivity: "位置の感度",
  calibrationDeadzone: "デッドゾーン",
  calibrationDeadzoneDesc:
    "中立位置からの動きがこの大きさ以下の場合は無視します。",
  axisX: "左右",
  axisY: "上下",
  axisZ: "前後",
  calibrationReset: "キャリブレーションをリセット",
  calibrationResetDesc: "中立位置、感度、デッドゾーンを既定値に戻します。",

  // Status bar
  notConnected: "未接続",

  // Diagnostics
  diagnosticDesc:
    "Native Core は、そのいずれかのソースを選んで開始したときだけ起動し、停止するか LVK Studio を閉じると終了します。カメラを開くのはカメラソースだけです。この画面の情報は現在のセッションとローカル設定のみを示します。",
  settingsStorage: "設定の保存先",
  storageTauri: "ローカルファイル（デスクトップアプリ）",
  storageBrowser: "メモリのみ（ブラウザプレビュー）",
  refreshStatus: "状態を更新",
  refreshStatusDesc:
    "デスクトップバックエンドに現在の状態を 1 回だけ問い合わせます。起動・停止・変更は行いません。",
  refreshPending: "バックエンドの応答を待っています…",
  refreshApplied:
    "{{time}} に更新しました（このウィンドウの時計）。バックエンドが応答したことを示すもので、トラッキングの動作を示すものではありません。",
  refreshSuperseded:
    "{{time}} の更新は反映していません。応答が届く前にセッションが変わりました。",
  refreshBusy:
    "Native Core セッションの開始・停止・後処理の間は利用できません。",
  refreshFailed:
    "{{time}} の更新に失敗しました。デスクトップバックエンドに接続できませんでした。",
  refreshInvalid:
    "{{time}} の更新に失敗しました。デスクトップバックエンドから予期しない応答がありました。",
  diagReport: "報告された状態",
  diagReportCurrent: "現在の状態",
  diagReportOutdated: "古い情報（バックエンドが応答していません）",
  diagReportUnknown: "現在は不明",
  diagLastReported: "最後の報告: {{value}}",
  diagAvailability: "Native Core",
  diagAvailable: "ここから起動可能（ビルドの有無は開始時に確認）",
  diagPhase: "セッションの状態",
  diagRoute: "セッションのソース",
  diagRequestedRoute: "要求したソース（未確認）",
  diagOperation: "進行中の操作",
  diagOperationStart: "開始を要求済み",
  diagOperationStop: "停止を要求済み",
  diagOperationBackend: "バックエンドで処理中",
  diagOperationUnsettled: "結果は不明",
  diagCameraSources: "カメラソース",
  diagOffered: "選択可能（動作は未確認）",
  diagNotOffered: "この環境では選択不可",
  diagUpperBodyOptIn: "上半身トラッキングの有効化",
  diagEnabled: "有効",
  diagDisabled: "無効",
  diagError: "セッションのエラーコード",
  diagIpcError: "問い合わせのエラーコード",
  diagCleanup: "終了の未確認",
  diagClosing: "LVK Studio の終了処理",
  diagYes: "あり",
  diagNo: "なし",
  diagSettingsError: "設定のエラーコード",
  diagLoadIssue: "設定ファイルの問題",
  diagPreview: "診断プレビュー",
  diagPreviewDesc:
    "「診断をコピー」は、このテキストをそのままこの PC のクリップボードにコピーします。内容は決まった語句、数値、エラーコードだけで、画像、トラッキングデータ、ファイルのパスや名前は含みません。LVK は保存も送信もしません。",
  diagCountsNote:
    "この画面のフレーム数は、状態が最後に変化または更新された時点の値です。",

  // Diagnostics: the helper records of a camera session
  helperDiagnostics: "トラッキングヘルパーの記録（実験的）",
  helperNote:
    "このセッションのトラッキングヘルパーについて Native Core が残した記録です。古い順に、最新の 20 件までを表示し、次に開始するまで残ります。証跡にすぎず、顔や上半身を見失った原因を示すものではありません。推論時間の 0 は、ヘルパーが値を報告しなかった場合も含みます。",
  helperReport: "ヘルパーの記録",
  helperReportNone: "未受信",
  helperReportCount: "{{records}} 件を受信",
  helperAttribution: "対象のヘルパー",
  helperAttributionFace: "顔のヘルパー",
  helperAttributionUnknown:
    "不明（顔と Pose のヘルパーが動作しており、記録からはどちらか分かりません）",
  helperRecord: "ヘルパーの記録 {{number}}",
  helperSessionFailed: "ヘルパーのセッションが失敗: {{reason}}",
  helperRecoveryCleanup: "復旧、失敗したヘルパーの終了: {{result}}",
  helperRecoverySucceeded: "復旧に成功: 新しいヘルパーのセッションを開始",
  helperRecoveryFailed: "復旧に失敗: {{reason}}",
  helperFailureTiming:
    "ヘルパーのセッション {{generation}} のタイムアウトまでの時間: 完了した往復 {{exchanges}} 回、準備完了から {{ageMs}} ms、フレーム送信 {{writeMs}} ms、確認の最長間隔 {{maxGapMs}} ms、期限超過 {{overshootMs}} ms。完了した待ち時間: 直近 {{lastWait}}、最大 {{maxWait}}、遅延 {{slowWaits}} 回。推論: 直近 {{lastInference}}、最大 {{maxInference}}",
  helperNotAvailable: "値なし",
  helperFailureNone: "分類の記録なし",
  helperFailureShutdownTimeout: "ヘルパーが時間内に停止しませんでした",
  helperCleanupNotApplicable: "対象外",
  helperCleanupConfirmed: "確認済み",
  helperCleanupDeferred: "未確認（後続のクリーンアップに引き継ぎ）",
  helperCleanupUnknown: "不明",

  // Diagnostics: the Pose report of an upper-body session
  poseDiagnostics: "Pose 処理（実験的）",
  poseNote:
    "Native Core が約 1 秒ごとに報告する値です。件数と時間はセッション全体の集計です。一度も計測していない時間は 0 ではなく「未計測」と表示します。",
  poseReport: "Pose の報告",
  poseReportNone: "未受信",
  poseReportAge: "受信済み（{{ms}} ms 前）",
  poseLane: "Pose の状態",
  poseLaneNotStarted: "未開始",
  poseLaneStarting: "起動中",
  poseLaneAvailable: "動作中",
  poseLaneFailed: "失敗（セッションを再開始するまで停止したまま）",
  poseLaneStopping: "停止処理中",
  poseLaneStopped: "停止",
  poseFailure: "Pose の失敗理由",
  poseFailureLaunch: "ヘルパーを起動できませんでした",
  poseFailureReadyTimeout: "ヘルパーの準備が時間内に完了しませんでした",
  poseFailureResultTimeout: "結果が時間内に届きませんでした",
  poseFailureFrameWriteTimeout:
    "ヘルパーがフレームを時間内に受け取りませんでした",
  poseFailureFrameAckMismatch:
    "ヘルパーが確認したフレームが送信したものと一致しませんでした",
  poseFailureMalformedMessage: "ヘルパーから不正なメッセージが届きました",
  poseFailureChildExit: "ヘルパーが終了しました",
  poseFailureStderrLimit: "ヘルパーの診断出力が上限を超えました",
  poseFailureUnknown: "不明",
  poseResults: "Pose の結果",
  poseResultsValue:
    "検出 {{observed}}、一部検出 {{partial}}、検出なし {{noDetection}}",
  poseExpired: "期限切れ（古すぎて使えないもの）",
  poseExpiredValue:
    "処理前 {{expiredDispatch}}、処理後 {{expiredPublish}}、有効な観測がない出力フレーム {{expiredOutput}}",
  poseTimeliness: "結果の遅延状況",
  poseTimelinessValue: "時間内 {{onTime}}、遅延 {{late}}",
  poseExchanges: "ヘルパーとの処理",
  poseExchangesValue: "送信 {{dispatched}}、完了 {{completed}}",
  poseOffers: "Pose に渡したフレーム",
  poseOffersValue: "受け渡し {{offered}}、新しいフレームに置換 {{superseded}}",
  poseSkipped: "Pose に渡さなかったフレーム",
  poseSkippedValue:
    "Pose が未準備 {{skippedLane}}、受け渡しの競合 {{skippedContention}}、逃した予定 {{missedTicks}}",
  poseContention: "Pose の結果を参照できなかった出力",
  poseOutputFrames: "Native Core が送信した MotionFrame",
  poseFrameInterval: "カメラフレームの間隔",
  poseCaptureSubmit: "撮影から受け渡しまで（主に顔の処理）",
  poseCaptureDispatch: "撮影からヘルパー送信まで",
  poseExchange: "ヘルパーとの往復",
  poseResultWait: "結果の待ち時間",
  poseInference: "推論（ヘルパーの報告値）",
  poseCaptureResult: "撮影から結果まで",
  poseObservationInterval: "観測の間隔",
  poseObservationAge: "出力時の観測の古さ",
  poseTimingValue: "直近 {{last}} / 平均 {{mean}} / 最大 {{max}} ms",
  poseNotMeasured: "未計測",

  // Diagnostics: the Pose recovery of an upper-body session
  poseRecovery: "Pose の復旧（実験的）",
  poseRecoveryNote:
    "結果のタイムアウト後、Native Core は Pose ヘルパーを限られた回数だけ置き換えられます。報告が届くのは最初のタイムアウト以降、変化があったときだけです。そのため、未受信は復旧の成功を意味せず、短い段階は報告されないことがあります。件数はセッション全体の累計です。待ち時間と復旧にかかった時間は報告されません。体が映っていないだけの場合は復旧の対象ではありません。「Pose の結果」を確認してください。",
  poseRecoveryReport: "復旧の報告",
  poseRecoveryReportNone: "未受信",
  poseRecoveryState: "復旧の状態",
  poseRecoveryIdle: "復旧中ではありません（すべての試行回数を使用可能）",
  poseRecoveryBackoff: "復旧中: ヘルパーの置き換え待ち",
  poseRecoveryStarting: "復旧中: 新しいヘルパーを起動済み、結果はまだなし",
  poseRecoveryRecovered: "復旧済み: 新しいヘルパーから結果を受信",
  poseRecoveryExhausted:
    "復旧に失敗: 試行回数の上限に到達（セッションの再開始が必要）",
  poseRecoveryUnrecoverable:
    "この失敗からは復旧できません（セッションの再開始が必要）",
  poseRecoveryAttempts: "使用中の復旧の試行回数",
  poseRecoveryAttemptsValue: "{{attempt}} / {{limit}}",
  poseRecoveryFailure: "Pose の直近の失敗",
  poseRecoveryTrigger: "{{reason}}（直近の復旧のきっかけ）",
  poseRecoveryAfterLastAttempt: "{{reason}}（最後の試行後に再発）",
  poseRecoveryLaterFailure:
    "{{reason}}（直近の復旧のきっかけとなったタイムアウトとは別の、その後の失敗）",
  poseRecoveryRoleNotReported:
    "{{reason}}（直近の復旧のきっかけか、その後のタイムアウトかは報告されていません）",
  poseRecoveryTimeouts: "復旧対象のタイムアウト",
  poseRecoveryReplacements: "置き換えたヘルパー",
  poseRecoveryReplacementsValue: "起動 {{launched}}、結果を受信 {{recovered}}",
  poseRecoveryResets: "試行回数がすべて回復した回数",
  copyDiagnostics: "診断をコピー",
  copyPending: "コピー中…",
  copyDone: "クリップボードにコピーしました。",
  copyFailed:
    "コピーできませんでした。上のテキストを選択して手動でコピーしてください。",
  copyUnavailable:
    "ここではクリップボードを利用できません。上のテキストを選択して手動でコピーしてください。",

  // About
  version: "バージョン",
  runtime: "実行環境",
  runtimeTauri: "デスクトップアプリ（Tauri）",
  runtimeBrowser: "ブラウザプレビュー",
  privacy: "プライバシー",
  privacyDesc:
    "LVK が Web カメラを開くのは、Native Core のカメラソースのセッション中だけです。顔と上半身のトラッキングはこの PC 上で行い、LVK はカメラ画像を保存もアップロードもせず、テレメトリーや外部 API 呼び出しもありません。OBS 出力をオンにした場合は、セッション中だけ、画像を含まないモーションデータをこの PC のプログラムに提供します。MediaPipe は Google の別パッケージで、利用統計の送信機能を含むバージョンがあります。そのため LVK は、通信コードが見つからなかった検証済みの 1 つのバージョンだけを起動し、それ以外は拒否します。LVK は通信の監視は行いません。",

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
