import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import nodeProcess from 'node:process'
import { createInterface, type Interface as RlInterface } from 'node:readline'
import type { Readable } from 'node:stream'
// E6-QW-B3: type-only. The launcher is injected: by index.ts for the opted-in
// upper-body development route, or by the tests of the contained route.
import type {
  ContainedAdmissionStage,
  ContainedTrackerLauncher,
  ContainedTrackerLaunchPlan,
  ContainedTrackerProcess
} from './containedTrackerSession'
import type {
  LvkRuntimeStatus,
  MotionBridgeStatus,
  NativeRuntimeCapabilities,
  NativePipelineCameraSource,
  NativePipelineFaceDetector,
  NativePipelineRouteReadiness,
  NativePipelineTrackingBackend,
  NativeTrackerStatus
} from '../preload/api'
import {
  startMotionBridgeServer,
  stopMotionBridgeServer,
  publishMotionFrameLine
} from './motionBridgeServer'
import { createTrackerStdoutReader, type TrackerStdoutReader } from './trackerStdoutFramer'
import {
  resolveUpperBodyDevelopmentRoute,
  UPPER_BODY_ADAPTER_ERROR,
  UPPER_BODY_STARTUP_EXIT_HINT
} from './upperBodyDevelopmentRoute'

const PREVIEW_DUMMY_URL = 'http://localhost:5173/?source=dummy'
const PREVIEW_NATIVE_URL = 'http://localhost:5173/?source=native'
const PREVIEW_OBS_NATIVE_URL = 'http://localhost:5173/?mode=obs&source=native'
const PREVIEW_OBS_DUMMY_URL = 'http://localhost:5173/?mode=obs&source=dummy'
const MOTION_ENDPOINT = 'ws://127.0.0.1:45731/motion'
const FORCE_KILL_TIMEOUT_MS = 1_500
const NO_FRAME_STARTUP_TIMEOUT_MS = 8_000
const NO_FRAME_STARTUP_WARNING_MESSAGE =
  'No MotionFrame has been received yet since the native pipeline started. Check the tracker/camera configuration or rebuild the native tracker.'
// P3b-F01: a start is refused while an earlier tracker, run, bridge session,
// or stop is still unresolved. Fixed text; never interpolates private values.
const PREVIOUS_TRACKER_UNRESOLVED_ERROR =
  'The previous native tracker has not confirmed its exit yet. Stop the pipeline if it is still active, wait for the tracker to exit, then start again.'
const TRACKER_EXIT_UNCONFIRMED_MESSAGE =
  'Native MotionFrame pipeline stopped, but the native tracker has not confirmed its exit yet. A new start waits for that exit.'
// E6-QW-B3: fixed texts of the contained tracker route. The
// only interpolated value is a fixed admission stage label.
const CONTAINED_ROUTE_UNAVAILABLE_ERROR =
  'The contained native tracker route is not available in this build.'
const CONTAINED_LAUNCH_REFUSED_ERROR =
  'The contained native tracker launch was refused; nothing was started without containment.'
const CONTAINED_SETUP_CANCELLED_ERROR =
  'The contained native tracker launch was cancelled before it ran; nothing was started without containment.'
const CONTAINED_STARTING_MESSAGE = 'Starting contained native MotionFrame pipeline.'
const CONTAINED_RUNNING_MESSAGE = `Contained native pipeline started. Open ${PREVIEW_NATIVE_URL} to preview native MotionFrames.`
const CONTAINED_TRACKER_EXIT_MESSAGE =
  'Native tracker stopped unexpectedly. Its contained session is released only after its exit and Job drain are confirmed.'
const MAX_STATUS_MESSAGE_LENGTH = 360

// The narrow tracker-session shape this manager drives: a spawn() child
// (legacy routes) or a ContainedTrackerProcess (E6-QW-B3). For a contained
// session, 'exit' and a non-null exitCode/signalCode mean released ownership
// (confirmed tracker exit and confirmed outer Job drain), never the tracker's
// exit alone.
interface TrackerProcessHandle {
  readonly stdout: Readable
  readonly stderr: Readable
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  kill(signal?: NodeJS.Signals | number): boolean
  on(event: 'error', listener: (error: Error) => void): this
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  removeListener(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): this
}
const DEFAULT_CAMERA_FPS = 60
const DEFAULT_CAMERA_WIDTH = 640
const DEFAULT_CAMERA_HEIGHT = 480

// #589 follow-up: Native Core's fixed, privacy-safe [helper-session] lifecycle
// diagnostic labels (see native/tracker-core/src/helper_process_session.cpp
// helperDiagnosticCategoryLabel()/helperChildCleanupDispositionLabel() and
// tracking_backend.cpp). Closed sets only -- recognizing a line requires an
// exact match against one of these fixed labels, never arbitrary text.
const HELPER_SESSION_CATEGORY_LABELS = [
  'none',
  'launch-failure',
  'ready-timeout',
  'malformed-message',
  'result-timeout',
  'child-exit',
  'shutdown-timeout',
  'frame-write-timeout',
  'frame-ack-mismatch'
] as const

const HELPER_SESSION_DISPOSITION_LABELS = [
  'not-applicable',
  'confirmed-release',
  'deferred-registry-transfer',
  'unknown'
] as const

// #616: the closed numeric grammar of the diagnostic-only
// "[helper-session] failure timing (...)" form. U is a saturated decimal
// 0-999999999 with no sign or leading zero; V is U or the literal "na".
const HELPER_SESSION_TIMING_UINT = '(?:0|[1-9][0-9]{0,8})'
const HELPER_SESSION_TIMING_VALUE = `(?:${HELPER_SESSION_TIMING_UINT}|na)`

// The only five fixed Native Core [helper-session] diagnostic forms this
// boundary preserves. Any other stderr line (including the unrelated
// "[helper-session] shutdown incomplete (...)" diagnostic and all periodic
// [pipeline]/[camera] status lines) is treated as ordinary lastMessage text
// and is never added to the bounded helper-session evidence below.
const HELPER_SESSION_LINE_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `^\\[helper-session\\] session failed \\(category=(?:${HELPER_SESSION_CATEGORY_LABELS.join('|')})\\)$`
  ),
  new RegExp(
    `^\\[helper-session\\] recovery gen1-cleanup \\(disposition=(?:${HELPER_SESSION_DISPOSITION_LABELS.join('|')})\\)$`
  ),
  /^\[helper-session\] recovery succeeded$/,
  new RegExp(
    `^\\[helper-session\\] recovery failed \\(category=(?:${HELPER_SESSION_CATEGORY_LABELS.join('|')})\\)$`
  ),
  new RegExp(
    `^\\[helper-session\\] failure timing \\(generation=[12], exchanges=${HELPER_SESSION_TIMING_UINT}, ` +
      `ageMs=${HELPER_SESSION_TIMING_UINT}, writeMs=${HELPER_SESSION_TIMING_UINT}, ` +
      `maxGapMs=${HELPER_SESSION_TIMING_UINT}, overshootMs=${HELPER_SESSION_TIMING_UINT}, ` +
      `lastWaitMs=${HELPER_SESSION_TIMING_VALUE}, maxWaitMs=${HELPER_SESSION_TIMING_VALUE}, ` +
      `slowWaits=${HELPER_SESSION_TIMING_UINT}, lastInferenceMs=${HELPER_SESSION_TIMING_VALUE}, ` +
      `maxInferenceMs=${HELPER_SESSION_TIMING_VALUE}\\)$`
  )
]

// Bounded so a long-running pipeline can never accumulate unbounded evidence.
const MAX_HELPER_SESSION_DIAGNOSTICS = 20

// Returns the trimmed line only when it exactly matches one of the fixed
// [helper-session] lifecycle forms; otherwise null. This is the sole gate
// between raw tracker stderr and the bounded helper-session evidence store.
function matchHelperSessionDiagnosticLine(line: string): string | null {
  const trimmed = line.trim()
  if (!trimmed) {
    return null
  }
  return HELPER_SESSION_LINE_PATTERNS.some((pattern) => pattern.test(trimmed)) ? trimmed : null
}

// #595: the only two approved private environment-variable keys for the
// opt-in mediapipe-face-landmarker development route. Their values are read
// here in Electron main only and must never be persisted, rendered, copied
// into diagnostics, or interpolated into a status/error message.
const MEDIAPIPE_PYTHON_ENV_VAR = 'LVK_MEDIAPIPE_SMOKE_PYTHON'
const MEDIAPIPE_MODEL_ASSET_ENV_VAR = 'LVK_MEDIAPIPE_MODEL_ASSET_PATH'

// Fixed, repository-owned relative path: the helper script location is never
// accepted from IPC, renderer state, persisted settings, or an environment
// variable.
const MEDIAPIPE_HELPER_SCRIPT_RELATIVE_PATH = join(
  'native',
  'tracker-core',
  'helpers',
  'mediapipe_face_landmarker',
  'face_landmarker_helper_session.py'
)

const MEDIAPIPE_INCOMPATIBLE_CAMERA_SOURCE_ERROR =
  "The mediapipe-face-landmarker tracking backend requires cameraSource 'opencv'."
const MEDIAPIPE_PYTHON_CONFIG_ERROR = `The mediapipe-face-landmarker tracking backend requires ${MEDIAPIPE_PYTHON_ENV_VAR} to point to an existing local Python executable file.`
const MEDIAPIPE_MODEL_CONFIG_ERROR = `The mediapipe-face-landmarker tracking backend requires ${MEDIAPIPE_MODEL_ASSET_ENV_VAR} to point to an existing local model asset file.`
const MEDIAPIPE_HELPER_SCRIPT_ERROR =
  'The mediapipe-face-landmarker tracking backend requires the repository-owned MediaPipe helper script at native/tracker-core/helpers/mediapipe_face_landmarker/face_landmarker_helper_session.py to exist.'

function getConfiguredFaceCascadePath(): string | null {
  const cascadePath = nodeProcess.env.LVK_FACE_CASCADE_PATH?.trim()
  return cascadePath ? cascadePath : null
}

function getConfiguredMediapipePythonPath(): string | null {
  const pythonPath = nodeProcess.env[MEDIAPIPE_PYTHON_ENV_VAR]?.trim()
  return pythonPath ? pythonPath : null
}

function getConfiguredMediapipeModelAssetPath(): string | null {
  const modelAssetPath = nodeProcess.env[MEDIAPIPE_MODEL_ASSET_ENV_VAR]?.trim()
  return modelAssetPath ? modelAssetPath : null
}

function resolveMediapipeHelperScriptPath(repoRoot: string): string {
  return join(repoRoot, MEDIAPIPE_HELPER_SCRIPT_RELATIVE_PATH)
}

// Treats missing, empty, whitespace-only, nonexistent, or non-file
// configuration as unavailable. Never throws or surfaces raw fs error text.
function isExistingFile(candidatePath: string | null): boolean {
  if (!candidatePath) {
    return false
  }
  try {
    return existsSync(candidatePath) && statSync(candidatePath).isFile()
  } catch {
    return false
  }
}

function getFaceDetector(
  cameraSource: NativePipelineCameraSource,
  faceDetector?: NativePipelineFaceDetector
): NativePipelineFaceDetector {
  if (faceDetector) {
    return faceDetector
  }

  return cameraSource === 'opencv' && getConfiguredFaceCascadePath() ? 'opencv' : 'noop'
}

function createTrackerArgs(
  cameraSource: NativePipelineCameraSource,
  faceDetector: NativePipelineFaceDetector,
  cameraIndex: number,
  cameraFps: number,
  cameraWidth: number,
  cameraHeight: number
): string[] {
  const baseArgs = [
    '--camera-source',
    cameraSource,
    '--face-detector',
    faceDetector,
    '--continuous',
    '--realtime',
    '--camera-fps',
    String(cameraFps),
    '--camera-width',
    String(cameraWidth),
    '--camera-height',
    String(cameraHeight),
    '--log-pipeline-status',
    '--pipeline-status-interval',
    '60'
  ]

  if (faceDetector === 'opencv') {
    const cascadePath = getConfiguredFaceCascadePath()
    if (cascadePath) {
      baseArgs.push('--face-cascade', cascadePath, '--log-face-status')
    }
  }

  if (cameraSource === 'opencv') {
    baseArgs.push(
      '--camera-index',
      String(cameraIndex),
      '--log-camera-status',
      '--camera-status-interval',
      '60'
    )
  }

  return baseArgs
}

function getCameraSourceLabel(cameraSource: NativePipelineCameraSource): string {
  return cameraSource === 'opencv' ? 'OpenCV camera' : 'dummy'
}

function getFaceDetectorLabel(faceDetector: NativePipelineFaceDetector): string {
  return faceDetector === 'opencv' ? 'OpenCV face detection' : 'noop face detector'
}

// Before any MediaPipe-specific preflight check has run for this start
// attempt (default route, or an unrelated rejection short-circuits start()
// first), the route readiness is either not-applicable (face-pipeline) or
// unchecked (mediapipe-face-landmarker, validation not yet reached).
function getUncheckedOrNotApplicableReadiness(
  trackingBackend: NativePipelineTrackingBackend
): NativePipelineRouteReadiness {
  return trackingBackend === 'mediapipe-face-landmarker' ? 'unchecked' : 'not-applicable'
}

// Once every MediaPipe preflight check has passed, the route is ready even if
// a later unrelated executable/spawn/runtime failure occurs.
function getReadyOrNotApplicableReadiness(
  trackingBackend: NativePipelineTrackingBackend
): NativePipelineRouteReadiness {
  return trackingBackend === 'mediapipe-face-landmarker' ? 'ready' : 'not-applicable'
}

function createInitialStatus(): LvkRuntimeStatus {
  return {
    previewDummyUrl: PREVIEW_DUMMY_URL,
    previewNativeUrl: PREVIEW_NATIVE_URL,
    previewObsNativeUrl: PREVIEW_OBS_NATIVE_URL,
    previewObsDummyUrl: PREVIEW_OBS_DUMMY_URL,
    motionEndpoint: MOTION_ENDPOINT,
    nativeTrackerStatus: 'not_started',
    motionBridgeStatus: 'not_started',
    startupWarning: 'none',
    pipelineTrackingBackend: 'face-pipeline',
    pipelineRouteReadiness: 'not-applicable',
    pipelineCameraSource: 'dummy',
    pipelineFaceDetector: 'noop',
    pipelineCameraIndex: 0,
    pipelineCameraFps: DEFAULT_CAMERA_FPS,
    pipelineCameraWidth: DEFAULT_CAMERA_WIDTH,
    pipelineCameraHeight: DEFAULT_CAMERA_HEIGHT,
    faceCascadePathConfigured: getConfiguredFaceCascadePath() !== null,
    helperSessionDiagnostics: []
  }
}

function resolvePackagedTrackerExecutable(): string | null {
  const electronProcess = nodeProcess as NodeJS.Process & { resourcesPath?: string }
  const resourcesPath = electronProcess.resourcesPath
  if (!resourcesPath) return null
  const executableName =
    nodeProcess.platform === 'win32' ? 'lvk-tracker-core.exe' : 'lvk-tracker-core'
  const candidatePath = join(resourcesPath, 'native-runtime', 'bin', executableName)
  return existsSync(candidatePath) ? candidatePath : null
}

function buildNativeRuntimeEnv(binDir: string): NodeJS.ProcessEnv {
  const sep = nodeProcess.platform === 'win32' ? ';' : ':'
  const systemBase =
    nodeProcess.platform === 'win32'
      ? `${nodeProcess.env.SystemRoot ?? 'C:\\Windows'}\\System32${sep}${nodeProcess.env.SystemRoot ?? 'C:\\Windows'}`
      : '/usr/bin:/bin'
  return { ...nodeProcess.env, PATH: `${binDir}${sep}${systemBase}` }
}

// Stable, repo-level markers that identify the LVK monorepo root. A nested
// workspace package (for example apps/desktop) also contains a package.json, so
// the presence of package.json alone is not enough: in Electron dev the walk
// would otherwise stop at apps/desktop and resolve native build outputs under
// apps/desktop/native/... instead of the real repository root.
function isLvkRepoRoot(candidatePath: string): boolean {
  const packageJsonPath = join(candidatePath, 'package.json')
  if (!existsSync(packageJsonPath)) {
    return false
  }

  // The monorepo root owns the Native Core source tree; nested workspace
  // packages do not. Require it so apps/desktop is never mistaken for the root.
  if (!existsSync(join(candidatePath, 'native', 'tracker-core'))) {
    return false
  }

  try {
    const parsed = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { name?: unknown }
    return parsed.name === 'local-virtual-kit'
  } catch {
    // A missing/unreadable/malformed package.json cannot confirm the repo root.
    return false
  }
}

export function findRepoRoot(): string {
  let current = resolve(__dirname)

  for (let depth = 0; depth < 8; depth += 1) {
    if (isLvkRepoRoot(current)) {
      return current
    }

    const parent = dirname(current)
    if (parent === current) {
      break
    }
    current = parent
  }

  // Fallback when no LVK monorepo root marker is found within the bounded walk.
  // Derived relative to this module's location so resolution stays deterministic
  // and dependency-free; packaged builds resolve the tracker separately.
  return resolve(__dirname, '../../../..')
}

function describeTrackerSpawnError(error: Error): string {
  const errno = error as NodeJS.ErrnoException
  if (errno.code === 'ENOENT') {
    return (
      `Missing/inaccessible helper binary (ENOENT): rebuild the native tracker helper ` +
      `and verify the built binary exists. Detail: ${error.message}`
    )
  }
  if (errno.code === 'EACCES') {
    return (
      `Permission denied on helper binary (EACCES): check executable permissions on ` +
      `the built binary. Detail: ${error.message}`
    )
  }
  return `Native tracker failed to start: ${error.message}`
}

function truncateStatusMessage(message: string): string {
  const normalized = message.trim().replace(/\s+/g, ' ')
  if (normalized.length <= MAX_STATUS_MESSAGE_LENGTH) {
    return normalized
  }

  return `${normalized.slice(0, MAX_STATUS_MESSAGE_LENGTH - 1)}…`
}

function isActiveStatus(status: NativeTrackerStatus | MotionBridgeStatus): boolean {
  return status === 'starting' || status === 'running' || status === 'stopping'
}

function hasExited(processRef: TrackerProcessHandle): boolean {
  return processRef.exitCode !== null || processRef.signalCode !== null
}

function getTrackerExecutableCandidates(repoRoot: string): string[] {
  const executableName =
    nodeProcess.platform === 'win32' ? 'lvk-tracker-core.exe' : 'lvk-tracker-core'
  const buildDir = join(repoRoot, 'native', 'tracker-core', 'build')
  const configDirs = ['', 'Debug', 'Release', 'RelWithDebInfo', 'MinSizeRel']

  return configDirs.map((configDir) =>
    configDir ? join(buildDir, configDir, executableName) : join(buildDir, executableName)
  )
}

function resolveTrackerExecutable(repoRoot: string): string | null {
  return (
    getTrackerExecutableCandidates(repoRoot).find((candidatePath) => existsSync(candidatePath)) ??
    null
  )
}

const CAPABILITIES_REQUIRED_KEYS = [
  'opencvCameraSupport',
  'opencvFaceDetectorSupport',
  'supportedCameraSources',
  'supportedFaceDetectors'
] as const

const CAPABILITIES_FAILED_RESULT: NativeRuntimeCapabilities = {
  opencvCameraSupport: null,
  opencvFaceDetectorSupport: null,
  supportedCameraSources: [],
  supportedFaceDetectors: [],
  cameraOpened: false,
  motionFramesEmitted: false,
  localOnly: true,
  error: 'Native runtime capabilities command failed. Rebuild the native tracker and retry.'
}

function parseCapabilitiesOutput(stdout: string): NativeRuntimeCapabilities {
  if (!stdout.includes('LVK native runtime capabilities')) {
    return CAPABILITIES_FAILED_RESULT
  }

  const lines = stdout.split('\n')
  const getValue = (key: string): string | undefined => {
    const line = lines.find((l) => l.startsWith(`${key}=`))
    return line ? line.slice(key.length + 1).trim() : undefined
  }

  for (const key of CAPABILITIES_REQUIRED_KEYS) {
    if (getValue(key) === undefined) {
      return CAPABILITIES_FAILED_RESULT
    }
  }

  const parseBool = (val: string | undefined): boolean | null => {
    if (val === 'true') return true
    if (val === 'false') return false
    return null
  }

  return {
    opencvCameraSupport: parseBool(getValue('opencvCameraSupport')),
    opencvFaceDetectorSupport: parseBool(getValue('opencvFaceDetectorSupport')),
    supportedCameraSources: getValue('supportedCameraSources')?.split(',').filter(Boolean) ?? [],
    supportedFaceDetectors: getValue('supportedFaceDetectors')?.split(',').filter(Boolean) ?? [],
    cameraOpened: false,
    motionFramesEmitted: false,
    localOnly: true
  }
}

const CAPABILITIES_SPAWN_FAILED_RESULT: NativeRuntimeCapabilities = {
  opencvCameraSupport: null,
  opencvFaceDetectorSupport: null,
  supportedCameraSources: [],
  supportedFaceDetectors: [],
  cameraOpened: false,
  motionFramesEmitted: false,
  localOnly: true,
  error: 'Native runtime capabilities command could not start. Build the native tracker and retry.'
}

export async function queryNativeRuntimeCapabilities(): Promise<NativeRuntimeCapabilities> {
  const packagedPath = resolvePackagedTrackerExecutable()
  const repoRoot = findRepoRoot()
  const executablePath = packagedPath ?? resolveTrackerExecutable(repoRoot)

  if (!executablePath) {
    return {
      opencvCameraSupport: null,
      opencvFaceDetectorSupport: null,
      supportedCameraSources: [],
      supportedFaceDetectors: [],
      cameraOpened: false,
      motionFramesEmitted: false,
      localOnly: true,
      skipped: true,
      error: 'Native tracker binary not found. Build the native tracker first.'
    }
  }

  const spawnEnv = packagedPath ? buildNativeRuntimeEnv(dirname(packagedPath)) : undefined

  return new Promise((resolve) => {
    let stdout = ''
    const child = spawn(executablePath, ['--print-runtime-capabilities'], {
      env: spawnEnv
    })

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })

    child.on('close', (code: number | null) => {
      if (code !== 0) {
        resolve(CAPABILITIES_FAILED_RESULT)
        return
      }
      resolve(parseCapabilitiesOutput(stdout))
    })

    child.on('error', () => {
      resolve(CAPABILITIES_SPAWN_FAILED_RESULT)
    })
  })
}

export class NativePipelineManager {
  private status = createInitialStatus()
  private trackerProcess: TrackerProcessHandle | null = null
  // P3b-F01: trackers retired by a stop or quit without a confirmed exit (the
  // force-kill timeout only requests SIGKILL). Each stays owned until its own
  // 'exit', and no new start may begin before then, so this holds at most one.
  private readonly unresolvedTrackerProcesses = new Set<TrackerProcessHandle>()
  // P3b-R1-F01: the one termination sequence of each tracker (SIGTERM, then
  // SIGKILL after FORCE_KILL_TIMEOUT_MS). A later stop of the same tracker,
  // for example after a bridge failure, joins it; a sequence that already
  // escalated is never restarted. Weakly held, so nothing is retained after
  // the tracker itself is released.
  private readonly trackerTerminations = new WeakMap<TrackerProcessHandle, Promise<void>>()
  private trackerStdoutReader: TrackerStdoutReader | null = null
  private trackerStderrReader: RlInterface | null = null
  private isStopping = false
  private noFrameStartupTimer: NodeJS.Timeout | null = null
  private hasReceivedMotionFrameSinceStart = false
  // P3b-F01: each start that reaches bridge startup opens a new run. Its
  // asynchronous callbacks act only while that run is current, and only the
  // run that started a bridge session may stop it.
  private lastRunGeneration = 0
  private currentRunGeneration: number | null = null
  private bridgeSessionGeneration: number | null = null
  // One stop owns cleanup at a time; a repeated stop joins it.
  private pendingStop: Promise<LvkRuntimeStatus> | null = null
  // Bounded, in-memory-only [helper-session] lifecycle evidence for the
  // current pipeline lifetime. Reset on every new pipeline start; never
  // persisted, never containing raw stderr outside the fixed matched forms.
  private helperSessionDiagnostics: string[] = []
  // E6-QW-B3: the launcher of the contained tracker route. index.ts passes
  // one only for the opted-in upper-body development route.
  private readonly containedTrackerLauncher: ContainedTrackerLauncher | null
  // Explicit local development opt-in (upperBodyDevelopmentRoute.ts): the
  // mediapipe-face-landmarker backend then runs Face + Pose through the
  // contained route only, never through spawn().
  private readonly upperBodyDevelopmentRoute: boolean
  // E6-QW-B3-R1: retires the current contained run's output with the run, so
  // its bounded adapter buffers drain and discard instead of holding the
  // tracker's writes.
  private retireContainedOutput: (() => void) | null = null

  constructor(
    options: {
      containedTrackerLauncher?: ContainedTrackerLauncher | null
      upperBodyDevelopmentRoute?: boolean
    } = {}
  ) {
    this.containedTrackerLauncher = options.containedTrackerLauncher ?? null
    this.upperBodyDevelopmentRoute = options.upperBodyDevelopmentRoute === true
  }

  getStatus(): LvkRuntimeStatus {
    return { ...this.status }
  }

  start({
    cameraSource = 'dummy',
    faceDetector: requestedFaceDetector,
    cameraIndex = 0,
    cameraFps = DEFAULT_CAMERA_FPS,
    cameraWidth = DEFAULT_CAMERA_WIDTH,
    cameraHeight = DEFAULT_CAMERA_HEIGHT,
    trackingBackend = 'face-pipeline'
  }: {
    cameraSource?: NativePipelineCameraSource
    faceDetector?: NativePipelineFaceDetector
    cameraIndex?: number
    cameraFps?: number
    cameraWidth?: number
    cameraHeight?: number
    trackingBackend?: NativePipelineTrackingBackend
  } = {}): LvkRuntimeStatus {
    if (
      isActiveStatus(this.status.nativeTrackerStatus) ||
      isActiveStatus(this.status.motionBridgeStatus)
    ) {
      return this.getStatus()
    }

    // P3b-F01: status values are no proof that the previous tracker is gone.
    if (this.ownsUnresolvedResources()) {
      this.status = { ...this.status, lastError: PREVIOUS_TRACKER_UNRESOLVED_ERROR }
      return this.getStatus()
    }

    const faceDetector = getFaceDetector(cameraSource, requestedFaceDetector)
    const cameraSourceLabel = getCameraSourceLabel(cameraSource)
    const faceDetectorLabel = getFaceDetectorLabel(faceDetector)
    const repoRoot = findRepoRoot()
    const faceCascadePath = getConfiguredFaceCascadePath()
    const trackerExecutableCandidates = getTrackerExecutableCandidates(repoRoot)
    const packagedTrackerPath = resolvePackagedTrackerExecutable()
    const trackerExecutablePath = packagedTrackerPath ?? resolveTrackerExecutable(repoRoot)
    const trackerEnv = packagedTrackerPath
      ? buildNativeRuntimeEnv(dirname(packagedTrackerPath))
      : undefined

    if (requestedFaceDetector === 'opencv' && !faceCascadePath) {
      this.status = {
        ...this.status,
        nativeTrackerStatus: 'error',
        motionBridgeStatus: 'not_started',
        startupWarning: 'none',
        pipelineTrackingBackend: trackingBackend,
        pipelineRouteReadiness: getUncheckedOrNotApplicableReadiness(trackingBackend),
        pipelineCameraSource: cameraSource,
        pipelineFaceDetector: faceDetector,
        pipelineCameraIndex: cameraIndex,
        pipelineCameraFps: cameraFps,
        pipelineCameraWidth: cameraWidth,
        pipelineCameraHeight: cameraHeight,
        lastError:
          'OpenCV face detection requires LVK_FACE_CASCADE_PATH to point to a Haar cascade XML file before starting the native pipeline.'
      }
      return this.getStatus()
    }

    let mediapipePythonPath: string | null = null
    let mediapipeModelAssetPath: string | null = null
    let mediapipeHelperScriptPath: string | null = null

    if (trackingBackend === 'mediapipe-face-landmarker') {
      if (cameraSource !== 'opencv') {
        this.status = {
          ...this.status,
          nativeTrackerStatus: 'error',
          motionBridgeStatus: 'not_started',
          startupWarning: 'none',
          pipelineTrackingBackend: 'mediapipe-face-landmarker',
          pipelineRouteReadiness: 'incompatible-camera-source',
          pipelineCameraSource: cameraSource,
          pipelineFaceDetector: faceDetector,
          pipelineCameraIndex: cameraIndex,
          pipelineCameraFps: cameraFps,
          pipelineCameraWidth: cameraWidth,
          pipelineCameraHeight: cameraHeight,
          lastError: MEDIAPIPE_INCOMPATIBLE_CAMERA_SOURCE_ERROR
        }
        return this.getStatus()
      }

      mediapipePythonPath = getConfiguredMediapipePythonPath()
      if (!isExistingFile(mediapipePythonPath)) {
        this.status = {
          ...this.status,
          nativeTrackerStatus: 'error',
          motionBridgeStatus: 'not_started',
          startupWarning: 'none',
          pipelineTrackingBackend: 'mediapipe-face-landmarker',
          pipelineRouteReadiness: 'python-unavailable',
          pipelineCameraSource: cameraSource,
          pipelineFaceDetector: faceDetector,
          pipelineCameraIndex: cameraIndex,
          pipelineCameraFps: cameraFps,
          pipelineCameraWidth: cameraWidth,
          pipelineCameraHeight: cameraHeight,
          lastError: MEDIAPIPE_PYTHON_CONFIG_ERROR
        }
        return this.getStatus()
      }

      mediapipeModelAssetPath = getConfiguredMediapipeModelAssetPath()
      if (!isExistingFile(mediapipeModelAssetPath)) {
        this.status = {
          ...this.status,
          nativeTrackerStatus: 'error',
          motionBridgeStatus: 'not_started',
          startupWarning: 'none',
          pipelineTrackingBackend: 'mediapipe-face-landmarker',
          pipelineRouteReadiness: 'model-unavailable',
          pipelineCameraSource: cameraSource,
          pipelineFaceDetector: faceDetector,
          pipelineCameraIndex: cameraIndex,
          pipelineCameraFps: cameraFps,
          pipelineCameraWidth: cameraWidth,
          pipelineCameraHeight: cameraHeight,
          lastError: MEDIAPIPE_MODEL_CONFIG_ERROR
        }
        return this.getStatus()
      }

      mediapipeHelperScriptPath = resolveMediapipeHelperScriptPath(repoRoot)
      if (!isExistingFile(mediapipeHelperScriptPath)) {
        this.status = {
          ...this.status,
          nativeTrackerStatus: 'error',
          motionBridgeStatus: 'not_started',
          startupWarning: 'none',
          pipelineTrackingBackend: 'mediapipe-face-landmarker',
          pipelineRouteReadiness: 'helper-unavailable',
          pipelineCameraSource: cameraSource,
          pipelineFaceDetector: faceDetector,
          pipelineCameraIndex: cameraIndex,
          pipelineCameraFps: cameraFps,
          pipelineCameraWidth: cameraWidth,
          pipelineCameraHeight: cameraHeight,
          lastError: MEDIAPIPE_HELPER_SCRIPT_ERROR
        }
        return this.getStatus()
      }
    }

    const trackerArgs = createTrackerArgs(
      cameraSource,
      faceDetector,
      cameraIndex,
      cameraFps,
      cameraWidth,
      cameraHeight
    )

    if (
      trackingBackend === 'mediapipe-face-landmarker' &&
      mediapipePythonPath &&
      mediapipeHelperScriptPath &&
      mediapipeModelAssetPath
    ) {
      trackerArgs.push(
        '--tracking-backend',
        'mediapipe-face-landmarker',
        '--mediapipe-python',
        mediapipePythonPath,
        '--mediapipe-helper-script',
        mediapipeHelperScriptPath,
        '--mediapipe-model-asset',
        mediapipeModelAssetPath
      )
    }

    if (trackerExecutablePath === null) {
      this.status = {
        ...this.status,
        nativeTrackerStatus: 'error',
        motionBridgeStatus: 'not_started',
        startupWarning: 'none',
        pipelineTrackingBackend: trackingBackend,
        pipelineRouteReadiness: getReadyOrNotApplicableReadiness(trackingBackend),
        pipelineCameraSource: cameraSource,
        pipelineFaceDetector: faceDetector,
        pipelineCameraIndex: cameraIndex,
        pipelineCameraFps: cameraFps,
        pipelineCameraWidth: cameraWidth,
        pipelineCameraHeight: cameraHeight,
        lastError: `Native tracker executable was not found. Build it first with: cmake -S native/tracker-core -B native/tracker-core/build && cmake --build native/tracker-core/build. Candidate locations checked: ${trackerExecutableCandidates.join(', ')}`
      }
      return this.getStatus()
    }

    if (this.upperBodyDevelopmentRoute && trackingBackend === 'mediapipe-face-landmarker') {
      const route = resolveUpperBodyDevelopmentRoute(
        nodeProcess.env,
        repoRoot,
        trackerExecutablePath
      )
      const routeStatus: Partial<LvkRuntimeStatus> = {
        pipelineTrackingBackend: trackingBackend,
        pipelineRouteReadiness: 'ready',
        pipelineCameraSource: cameraSource,
        pipelineFaceDetector: faceDetector,
        pipelineCameraIndex: cameraIndex,
        pipelineCameraFps: cameraFps,
        pipelineCameraWidth: cameraWidth,
        pipelineCameraHeight: cameraHeight
      }
      if (!route.ok || this.containedTrackerLauncher === null) {
        this.status = {
          ...this.status,
          ...routeStatus,
          nativeTrackerStatus: 'error',
          motionBridgeStatus: 'not_started',
          startupWarning: 'none',
          ...(route.ok ? { lastError: UPPER_BODY_ADAPTER_ERROR } : route.refusal)
        }
        return this.getStatus()
      }
      return this.startContainedTracker(
        {
          executablePath: trackerExecutablePath,
          args: [...trackerArgs, ...route.args],
          cwd: packagedTrackerPath ? dirname(packagedTrackerPath) : repoRoot,
          ...(trackerEnv ? { env: trackerEnv } : {}),
          privateAdmission: true
        },
        routeStatus,
        UPPER_BODY_STARTUP_EXIT_HINT
      )
    }

    const generation = this.beginRun()
    this.isStopping = false
    this.helperSessionDiagnostics = []
    this.status = {
      ...createInitialStatus(),
      nativeTrackerStatus: 'starting',
      motionBridgeStatus: 'starting',
      pipelineTrackingBackend: trackingBackend,
      pipelineRouteReadiness: getReadyOrNotApplicableReadiness(trackingBackend),
      pipelineCameraSource: cameraSource,
      pipelineFaceDetector: faceDetector,
      pipelineCameraIndex: cameraIndex,
      pipelineCameraFps: cameraFps,
      pipelineCameraWidth: cameraWidth,
      pipelineCameraHeight: cameraHeight,
      lastMessage: `Starting native MotionFrame pipeline with ${cameraSourceLabel} source and ${faceDetectorLabel}.`
    }

    try {
      startMotionBridgeServer((error) => {
        if (!this.isStopping && this.currentRunGeneration === generation) {
          this.clearNoFrameStartupTimer()
          this.status = {
            ...this.status,
            motionBridgeStatus: 'error',
            startupWarning: 'none',
            lastError: `Motion bridge server error: ${truncateStatusMessage(error.message)}`
          }
          // The producer session ends with its bridge session.
          this.trackerStdoutReader?.close()
          this.trackerStdoutReader = null
          void this.terminateProcess(this.trackerProcess)
          this.stopBridgeSession(generation)
        }
      })

      this.trackerProcess = spawn(trackerExecutablePath, trackerArgs, {
        cwd: packagedTrackerPath ? dirname(packagedTrackerPath) : repoRoot,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(trackerEnv ? { env: trackerEnv } : {})
      })
      this.attachProcessHandlers('tracker', this.trackerProcess, generation)

      this.trackerStderrReader = createInterface({
        input: this.trackerProcess.stderr,
        crlfDelay: Infinity,
        terminal: false
      })
      this.trackerStderrReader.on('line', (line: string) => {
        if (this.currentRunGeneration === generation) {
          this.handleTrackerStderrLine(line)
        }
      })

      // TB-1/TB-2: bounded byte-level framing; one publication per line.
      this.trackerStdoutReader = createTrackerStdoutReader(this.trackerProcess.stdout, (line) => {
        if (publishMotionFrameLine(line)) {
          this.handleValidMotionFrameReceived()
        }
      })

      this.armNoFrameStartupTimer()

      this.status = {
        ...this.status,
        nativeTrackerStatus: 'running',
        motionBridgeStatus: 'running',
        pipelineCameraSource: cameraSource,
        pipelineFaceDetector: faceDetector,
        pipelineCameraIndex: cameraIndex,
        pipelineCameraFps: cameraFps,
        pipelineCameraWidth: cameraWidth,
        pipelineCameraHeight: cameraHeight,
        lastMessage: `Native pipeline started with ${cameraSourceLabel} source and ${faceDetectorLabel}. Open ${PREVIEW_NATIVE_URL} to preview native MotionFrames.`
      }
    } catch (error) {
      this.clearNoFrameStartupTimer()
      this.status = {
        ...this.status,
        nativeTrackerStatus: 'error',
        motionBridgeStatus: 'error',
        startupWarning: 'none',
        lastError: error instanceof Error ? error.message : 'Failed to start native pipeline.'
      }
      // P3b-F02: retire this run and the bridge session it started directly.
      // No status value is used to find them, and no tracker may exist yet.
      this.retireCurrentRun()
      this.stopBridgeSession(generation)
      void this.stop()
    }

    return this.getStatus()
  }

  async stop(): Promise<LvkRuntimeStatus> {
    // P3b-F01: one cleanup owner at a time; a repeated stop joins it.
    if (this.pendingStop !== null) {
      return this.pendingStop
    }

    if (
      !this.trackerProcess &&
      this.currentRunGeneration === null &&
      this.bridgeSessionGeneration === null &&
      !isActiveStatus(this.status.nativeTrackerStatus) &&
      !isActiveStatus(this.status.motionBridgeStatus)
    ) {
      return this.getStatus()
    }

    const pendingStop: Promise<LvkRuntimeStatus> = this.stopOwnedPipeline().finally(() => {
      if (this.pendingStop === pendingStop) {
        this.pendingStop = null
      }
    })
    this.pendingStop = pendingStop
    return pendingStop
  }

  cleanupOnQuit(): void {
    this.isStopping = true
    this.clearNoFrameStartupTimer()
    const bridgeGeneration = this.bridgeSessionGeneration

    this.retireCurrentRun()

    this.killProcess(this.trackerProcess)
    this.retainIfUnresolved(this.trackerProcess)
    this.trackerProcess = null

    this.stopBridgeSession(bridgeGeneration)
  }

  // E6-QW-B3: the contained tracker route. Its only production caller is
  // start() for the opted-in upper-body development route; it has no IPC,
  // renderer, preload, or settings entry of its own, and without an injected
  // launcher it always refuses. A refused contained launch never falls back
  // to spawn(). Stop, quit, bounded stdout framing, stderr diagnostics, and
  // bridge retirement are the legacy ones. `routeStatus` describes the
  // selected route; `startupExitHint` is the fixed explanation of an exit
  // before the first MotionFrame.
  startContainedTracker(
    plan: ContainedTrackerLaunchPlan,
    routeStatus: Partial<LvkRuntimeStatus> = {},
    startupExitHint: string | null = null
  ): LvkRuntimeStatus {
    if (
      isActiveStatus(this.status.nativeTrackerStatus) ||
      isActiveStatus(this.status.motionBridgeStatus)
    ) {
      return this.getStatus()
    }

    if (this.ownsUnresolvedResources()) {
      this.status = { ...this.status, lastError: PREVIOUS_TRACKER_UNRESOLVED_ERROR }
      return this.getStatus()
    }

    const launcher = this.containedTrackerLauncher
    if (launcher === null) {
      this.status = {
        ...this.status,
        nativeTrackerStatus: 'error',
        motionBridgeStatus: 'not_started',
        startupWarning: 'none',
        lastError: CONTAINED_ROUTE_UNAVAILABLE_ERROR
      }
      return this.getStatus()
    }

    // Created suspended, exact membership verified, not yet running.
    const preparation = launcher.prepare(plan)
    if (preparation.kind === 'refused') {
      if (preparation.process !== null) {
        this.retainContainedUntilReleased(preparation.process)
      }
      this.status = {
        ...this.status,
        ...routeStatus,
        nativeTrackerStatus: 'error',
        motionBridgeStatus: 'not_started',
        startupWarning: 'none',
        lastError: this.containedRefusalError(preparation.stage)
      }
      return this.getStatus()
    }

    const trackerProcess = preparation.process
    const generation = this.beginRun()
    this.isStopping = false
    this.helperSessionDiagnostics = []
    this.status = {
      ...createInitialStatus(),
      ...routeStatus,
      nativeTrackerStatus: 'starting',
      motionBridgeStatus: 'starting',
      lastMessage: CONTAINED_STARTING_MESSAGE
    }

    try {
      startMotionBridgeServer((error) => {
        if (!this.isStopping && this.currentRunGeneration === generation) {
          this.clearNoFrameStartupTimer()
          this.status = {
            ...this.status,
            motionBridgeStatus: 'error',
            startupWarning: 'none',
            lastError: `Motion bridge server error: ${truncateStatusMessage(error.message)}`
          }
          this.trackerStdoutReader?.close()
          this.trackerStdoutReader = null
          void this.terminateProcess(this.trackerProcess)
          this.stopBridgeSession(generation)
        }
      })

      // Generation ownership and every observer are committed before the
      // tracker runs; resume() is the only call that lets it run.
      this.trackerProcess = trackerProcess
      this.retireContainedOutput = () => trackerProcess.retireOutput()
      this.attachProcessHandlers('tracker', trackerProcess, generation)
      this.attachContainedTrackerHandlers(trackerProcess, startupExitHint)

      this.trackerStderrReader = createInterface({
        input: trackerProcess.stderr,
        crlfDelay: Infinity,
        terminal: false
      })
      this.trackerStderrReader.on('line', (line: string) => {
        if (this.currentRunGeneration === generation) {
          this.handleTrackerStderrLine(line)
        }
      })

      this.trackerStdoutReader = createTrackerStdoutReader(trackerProcess.stdout, (line) => {
        if (publishMotionFrameLine(line)) {
          this.handleValidMotionFrameReceived()
        }
      })

      // E6-QW-B5: resume is authorized only for the run that is still current
      // and still owns its bridge session. A synchronous bridge failure, a
      // stop, or any retirement during setup ends the tracker unresumed and
      // keeps it until its confirmed end.
      if (
        !this.ownsCurrentTracker(generation, trackerProcess) ||
        this.bridgeSessionGeneration !== generation ||
        this.isStopping
      ) {
        if (this.trackerProcess === trackerProcess) {
          this.trackerProcess = null
        }
        trackerProcess.retireOutput()
        trackerProcess.kill('SIGTERM')
        this.retainContainedUntilReleased(trackerProcess)
        if (this.currentRunGeneration === generation) {
          this.retireCurrentRun()
        }
        this.stopBridgeSession(generation)
        this.status = {
          ...this.status,
          nativeTrackerStatus: 'error',
          motionBridgeStatus: this.status.motionBridgeStatus === 'error' ? 'error' : 'exited',
          startupWarning: 'none',
          lastError: this.status.lastError ?? CONTAINED_SETUP_CANCELLED_ERROR
        }
        return this.getStatus()
      }

      if (!trackerProcess.resume()) {
        // Terminated unresumed by the adapter; owned until its confirmed end.
        this.trackerProcess = null
        this.retainContainedUntilReleased(trackerProcess)
        this.retireCurrentRun()
        this.stopBridgeSession(generation)
        this.status = {
          ...this.status,
          nativeTrackerStatus: 'error',
          motionBridgeStatus: 'exited',
          startupWarning: 'none',
          lastError: this.containedRefusalError(trackerProcess.refusalStage ?? 'adapter-error')
        }
        return this.getStatus()
      }

      this.armNoFrameStartupTimer()
      this.status = {
        ...this.status,
        nativeTrackerStatus: 'running',
        motionBridgeStatus: 'running',
        lastMessage: CONTAINED_RUNNING_MESSAGE
      }
    } catch (error) {
      this.clearNoFrameStartupTimer()
      this.status = {
        ...this.status,
        nativeTrackerStatus: 'error',
        motionBridgeStatus: 'error',
        startupWarning: 'none',
        lastError: error instanceof Error ? error.message : 'Failed to start native pipeline.'
      }
      if (this.trackerProcess !== trackerProcess) {
        // Never committed: stop it unresumed and keep it until its end.
        trackerProcess.retireOutput()
        trackerProcess.kill('SIGTERM')
        this.retainContainedUntilReleased(trackerProcess)
      }
      this.retireCurrentRun()
      this.stopBridgeSession(generation)
      void this.stop()
    }

    return this.getStatus()
  }

  private containedRefusalError(stage: ContainedAdmissionStage): string {
    return `${CONTAINED_LAUNCH_REFUSED_ERROR} (stage=${stage})`
  }

  // A contained session that is not (or no longer) the current tracker stays
  // owned until its confirmed release ('exit'), which alone ends retention.
  private retainContainedUntilReleased(trackerProcess: ContainedTrackerProcess): void {
    if (trackerProcess.released) {
      return
    }
    this.unresolvedTrackerProcesses.add(trackerProcess)
    trackerProcess.once('exit', () => {
      this.unresolvedTrackerProcesses.delete(trackerProcess)
    })
  }

  // The exact tracker's exit is reported before release. It retires the run
  // and its bridge like an unexpected legacy exit, but ownership moves to the
  // unresolved set until the session's confirmed release.
  private attachContainedTrackerHandlers(
    trackerProcess: ContainedTrackerProcess,
    startupExitHint: string | null
  ): void {
    trackerProcess.on('tracker-exit', (code: number) => {
      if (this.trackerProcess !== trackerProcess) {
        return
      }
      this.trackerProcess = null
      this.unresolvedTrackerProcesses.add(trackerProcess)
      this.clearNoFrameStartupTimer()
      if (!this.isStopping) {
        const hint =
          startupExitHint !== null && !this.hasReceivedMotionFrameSinceStart
            ? startupExitHint
            : 'check stderr output or rebuild and retry.'
        this.status = {
          ...this.status,
          nativeTrackerStatus: code === 0 ? 'exited' : 'error',
          startupWarning: 'none',
          lastError: `Native tracker stopped unexpectedly (code ${code}): ${hint}`
        }
        this.terminateBridgeAfterTrackerExit()
        this.status = { ...this.status, lastMessage: CONTAINED_TRACKER_EXIT_MESSAGE }
      }
    })
  }

  // The body of the single owning stop. It owns exactly the tracker and the
  // bridge session it captures here; it never clears or stops anything that
  // replaced them.
  private async stopOwnedPipeline(): Promise<LvkRuntimeStatus> {
    this.isStopping = true
    this.clearNoFrameStartupTimer()
    const trackerProcess = this.trackerProcess
    const bridgeGeneration = this.bridgeSessionGeneration
    try {
      this.status = {
        ...this.status,
        nativeTrackerStatus: this.trackerProcess ? 'stopping' : this.status.nativeTrackerStatus,
        motionBridgeStatus: 'stopping',
        lastMessage: 'Stopping native MotionFrame pipeline.'
      }

      // Readers, timer, and callbacks of the run stop before any signal.
      this.retireCurrentRun()

      await this.terminateProcess(trackerProcess)
      this.stopBridgeSession(bridgeGeneration)

      if (this.trackerProcess === trackerProcess) {
        this.trackerProcess = null
      }
      this.status = {
        ...this.status,
        nativeTrackerStatus: 'exited',
        motionBridgeStatus: 'exited',
        startupWarning: 'none',
        lastMessage: 'Native MotionFrame pipeline stopped.'
      }
      if (this.retainIfUnresolved(trackerProcess)) {
        this.status = { ...this.status, lastMessage: TRACKER_EXIT_UNCONFIRMED_MESSAGE }
      }
    } finally {
      this.isStopping = false
    }

    return this.getStatus()
  }

  // P3b-F01: opens a new run. Callbacks of every earlier run are stale from
  // here on, and this run owns the bridge session it is about to start, even
  // before the start call returns (P3b-F02). Only called when nothing is
  // unresolved, so an earlier tracker reference is one that already exited
  // (an asynchronous spawn failure emits 'error' but no 'exit').
  private beginRun(): number {
    this.trackerProcess = null
    this.lastRunGeneration += 1
    this.currentRunGeneration = this.lastRunGeneration
    this.bridgeSessionGeneration = this.lastRunGeneration
    return this.lastRunGeneration
  }

  // Retires the current run: its stdout consumer is detached and its framing
  // state reset, its stderr reader is closed, its startup timer is cleared,
  // and its callbacks become stale. Idempotent.
  private retireCurrentRun(): void {
    this.currentRunGeneration = null
    this.clearNoFrameStartupTimer()
    this.trackerStdoutReader?.close()
    this.trackerStdoutReader = null
    this.trackerStderrReader?.close()
    this.trackerStderrReader = null
    const retireContainedOutput = this.retireContainedOutput
    this.retireContainedOutput = null
    retireContainedOutput?.()
  }

  // Stops the bridge session started by `generation`, and only that one.
  // Idempotent; an old cleanup can never stop a newer session.
  private stopBridgeSession(generation: number | null): void {
    if (generation === null || this.bridgeSessionGeneration !== generation) {
      return
    }

    this.bridgeSessionGeneration = null
    stopMotionBridgeServer()
  }

  // Keeps ownership of a retired tracker whose exit is not confirmed. Returns
  // true when it is retained.
  private retainIfUnresolved(childProcess: TrackerProcessHandle | null): boolean {
    if (!childProcess || hasExited(childProcess)) {
      return false
    }

    this.unresolvedTrackerProcesses.add(childProcess)
    return true
  }

  // True only for the tracker spawned by the current run and still owned by
  // this manager: identity, not status, decides.
  private ownsCurrentTracker(generation: number, childProcess: TrackerProcessHandle): boolean {
    return this.currentRunGeneration === generation && this.trackerProcess === childProcess
  }

  private ownsUnresolvedResources(): boolean {
    return (
      this.pendingStop !== null ||
      this.currentRunGeneration !== null ||
      this.bridgeSessionGeneration !== null ||
      (this.trackerProcess !== null && !hasExited(this.trackerProcess)) ||
      this.unresolvedTrackerProcesses.size > 0
    )
  }

  private attachProcessHandlers(
    kind: 'tracker',
    childProcess: TrackerProcessHandle,
    generation: number
  ): void {
    // tracker stdout is consumed by the bounded TB-1 reader created in start()
    // tracker stderr is consumed by the readline interface created in start()

    // Persistent, not once(): a later 'error' (for example from a failed
    // kill()) must never become an unhandled EventEmitter error, whichever
    // tracker emitted it. Only the current run's own tracker changes state.
    childProcess.on('error', (error) => {
      if (kind === 'tracker' && this.ownsCurrentTracker(generation, childProcess)) {
        this.clearNoFrameStartupTimer()
        this.status = {
          ...this.status,
          nativeTrackerStatus: 'error',
          startupWarning: 'none',
          lastError: truncateStatusMessage(describeTrackerSpawnError(error))
        }
        this.terminateBridgeAfterTrackerExit()
      }
    })

    childProcess.once('exit', (code, signal) => {
      // A confirmed exit releases a retired tracker's retained ownership.
      this.unresolvedTrackerProcesses.delete(childProcess)
      if (kind === 'tracker' && this.trackerProcess === childProcess) {
        this.trackerProcess = null
        this.clearNoFrameStartupTimer()
        if (!this.isStopping) {
          const trackerExitMessage = `Native tracker stopped unexpectedly (code ${code ?? 'null'}, signal ${signal ?? 'none'}): check stderr output or rebuild and retry.`
          this.status = {
            ...this.status,
            nativeTrackerStatus: code === 0 ? 'exited' : 'error',
            startupWarning: 'none',
            lastMessage: 'Native tracker stopped unexpectedly. Stopping the MotionFrame bridge.',
            lastError: trackerExitMessage
          }
          this.terminateBridgeAfterTrackerExit()
        }
      }
    })
  }

  private armNoFrameStartupTimer(): void {
    this.clearNoFrameStartupTimer()
    this.hasReceivedMotionFrameSinceStart = false
    const generation = this.currentRunGeneration
    const timer = setTimeout(() => {
      if (this.noFrameStartupTimer === timer) {
        this.noFrameStartupTimer = null
      }
      if (this.currentRunGeneration !== generation) {
        return
      }
      if (this.hasReceivedMotionFrameSinceStart || this.isStopping) {
        return
      }
      if (!isActiveStatus(this.status.nativeTrackerStatus)) {
        return
      }
      this.status = {
        ...this.status,
        startupWarning: 'no_frame_timeout',
        lastMessage: NO_FRAME_STARTUP_WARNING_MESSAGE
      }
    }, NO_FRAME_STARTUP_TIMEOUT_MS)
    this.noFrameStartupTimer = timer
  }

  private clearNoFrameStartupTimer(): void {
    if (this.noFrameStartupTimer !== null) {
      clearTimeout(this.noFrameStartupTimer)
      this.noFrameStartupTimer = null
    }
  }

  // Boundary between raw tracker stderr and status: a fixed-form
  // [helper-session] lifecycle line is preserved separately (and survives
  // later periodic [pipeline]/[camera] status lines); every other line is
  // ordinary, truncated lastMessage text as before.
  private handleTrackerStderrLine(line: string): void {
    const helperSessionLine = matchHelperSessionDiagnosticLine(line)
    if (helperSessionLine) {
      this.appendHelperSessionDiagnostic(helperSessionLine)
      return
    }

    const message = truncateStatusMessage(line)
    if (!message) {
      return
    }

    this.status = {
      ...this.status,
      lastMessage: `Native tracker: ${message}`
    }
  }

  private appendHelperSessionDiagnostic(line: string): void {
    const next = [...this.helperSessionDiagnostics, line]
    if (next.length > MAX_HELPER_SESSION_DIAGNOSTICS) {
      next.splice(0, next.length - MAX_HELPER_SESSION_DIAGNOSTICS)
    }
    this.helperSessionDiagnostics = next
    this.status = {
      ...this.status,
      helperSessionDiagnostics: next
    }
  }

  private handleValidMotionFrameReceived(): void {
    if (this.hasReceivedMotionFrameSinceStart) {
      return
    }
    this.hasReceivedMotionFrameSinceStart = true
    this.clearNoFrameStartupTimer()
    if (this.status.startupWarning !== 'none') {
      this.status = { ...this.status, startupWarning: 'none' }
    }
  }

  // Callers have verified that the event came from the tracker this manager
  // currently owns, so the current run (if still open) is that tracker's run.
  private terminateBridgeAfterTrackerExit(): void {
    if (this.isStopping) {
      return
    }

    const generation = this.currentRunGeneration
    this.retireCurrentRun()

    this.status = {
      ...this.status,
      motionBridgeStatus: 'stopping',
      lastMessage: 'Native tracker stopped unexpectedly. Stopping the MotionFrame bridge.'
    }

    this.stopBridgeSession(generation)

    if (!this.isStopping) {
      this.status = {
        ...this.status,
        motionBridgeStatus: 'exited'
      }
    }
  }

  private async terminateProcess(childProcess: TrackerProcessHandle | null): Promise<void> {
    if (!childProcess || hasExited(childProcess)) {
      return
    }
    const existing = this.trackerTerminations.get(childProcess)
    if (existing) return existing

    const termination = new Promise<void>((resolvePromise) => {
      let settled = false

      const settle = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        childProcess.removeListener('exit', settle)
        resolvePromise()
      }

      // Settling on the timeout is not a confirmed exit; callers keep
      // ownership of a tracker that has not exited (P3b-F01).
      const timeout = setTimeout(() => {
        this.killProcess(childProcess, 'SIGKILL')
        settle()
      }, FORCE_KILL_TIMEOUT_MS)

      childProcess.on('exit', settle)
    })
    // Recorded before the first signal, so a synchronous 'error' from kill()
    // can never start a second sequence for this tracker.
    this.trackerTerminations.set(childProcess, termination)
    this.killProcess(childProcess, 'SIGTERM')
    await termination
  }

  private killProcess(
    childProcess: TrackerProcessHandle | null,
    signal: NodeJS.Signals = 'SIGKILL'
  ): void {
    if (!childProcess || hasExited(childProcess)) {
      return
    }

    childProcess.kill(signal)
  }
}
