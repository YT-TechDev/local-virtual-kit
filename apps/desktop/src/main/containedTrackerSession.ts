// v0.16.0 Phase E / E6-QW-B3 (AL-0): contained tracker sessions owned through
// the Windows external per-session Job adapter
// (apps/desktop/native/windows-job-owner).
//
// A ContainedTrackerProcess is the narrow tracker-session shape that
// NativePipelineManager already drives (stdout, stderr, exitCode/signalCode,
// kill, 'exit'), with one changed meaning: 'exit' and a non-null
// exitCode/signalCode mean that ownership is released. That requires the
// exact tracker's confirmed exit and a successful outer Job accounting query
// with zero active processes. The tracker's exit alone is only reported as
// 'tracker-exit'.
//
// E6-QW-B3-R1: stdout and stderr are pulled from the adapter's bounded
// per-stream buffers only while the Readable wants data (backpressure), and
// retireOutput() hands a retired generation's output back to the adapter to
// drain and discard. A session whose native publication failed is retained
// (session-less) until the adapter confirms its end.
//
// E6-QW-B4: a plan may request the private admission capability
// (privateAdmission). The adapter then creates it, hands the tracker a
// SYNCHRONIZE-only inherited handle and its locator, and signals it inside
// resume() after re-verifying exact membership. The capability, its handle,
// and its locator never reach JavaScript.
//
// Nothing here is reachable from the renderer, the preload, IPC, persisted
// settings, or an environment variable. At AL-0 there is no production
// caller: index.ts never constructs a launcher, so the legacy Face-only route
// and the capabilities probe are unchanged.
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import nodeProcess from 'node:process'
import { Readable } from 'node:stream'

// ---- native binding -----------------------------------------------------------

declare const nativeSessionBrand: unique symbol
/** Opaque native session. It never carries a handle value. */
export type NativeJobOwnerSession = { readonly [nativeSessionBrand]: true }

export type WindowsJobOwnerFlavor = 'production' | 'test-seam'
export type OwnerProfile = 'job-free' | 'nested' | 'unknown'

export interface NativeSessionPlan {
  file: string
  args: string[]
  cwd: string
  env: string[] | null
  /** E6-QW-B4: create the private admission capability for this launch. */
  admission?: boolean
  testSeam?: { allowNestedOwner?: boolean; fault?: string }
}

export interface NativeAdmission {
  prepared: boolean
  stage: string
  childCreated: boolean
  pid: number
  session: NativeJobOwnerSession | null
}

export interface NativeConfirmResult {
  busy: boolean
  trackerExited: boolean
  drained: boolean
  released: boolean
  outerActive: number
  exitCode: number | null
}

export interface NativeSessionFacts {
  phase: 'prepared' | 'running' | 'refused' | 'released' | 'unknown'
  resumeAttempted: boolean
  resumed: boolean
  previousSuspendCount: number
  /** E6-QW-B4: 'none' (not requested), 'unsignaled', or 'signaled'. */
  admission?: 'none' | 'unsignaled' | 'signaled'
  jobHeld: boolean
  limitFlags?: number
  limitFlagsExact?: boolean
  breakawayAllowed?: boolean
  jobHandleInheritable?: boolean
  ownerInOuter?: boolean
  trackerInOuter?: boolean
  outerActive?: number
  outerTotal?: number
  eventReferences?: number
  eventsFinalized?: boolean
  activeObservers?: number
  outputRetired?: boolean
  outputCapacity?: number
  stdoutBuffered?: number
  stderrBuffered?: number
  stdoutPeak?: number
  stderrPeak?: number
}

export interface WindowsJobOwnerBinding {
  readonly flavor: WindowsJobOwnerFlavor
  ownerProfile(): OwnerProfile
  createSession(
    plan: NativeSessionPlan,
    onEvent: (kind: string, payload: unknown) => void
  ): NativeAdmission
  resume(session: NativeJobOwnerSession): {
    resumed: boolean
    stage: string
    previousSuspendCount: number
  }
  terminateTracker(session: NativeJobOwnerSession, exitCode: number): boolean
  terminateJob(session: NativeJobOwnerSession, exitCode: number): boolean
  confirmEnd(
    session: NativeJobOwnerSession,
    trackerWaitMs: number,
    drainWaitMs: number
  ): Promise<NativeConfirmResult>
  /** A Buffer, null at the end (or after retirement), or false: nothing yet. */
  readOutput(session: NativeJobOwnerSession, stream: 0 | 1, maxBytes: number): Buffer | null | false
  retireOutput(session: NativeJobOwnerSession): void
  /** Confirms retained unpublished sessions (non-blocking); returns how many remain. */
  sweepUnpublished(): number
  inspect(session: NativeJobOwnerSession): NativeSessionFacts
}

const BINDING_FUNCTIONS = [
  'ownerProfile',
  'createSession',
  'resume',
  'terminateTracker',
  'terminateJob',
  'confirmEnd',
  'readOutput',
  'retireOutput',
  'sweepUnpublished',
  'inspect'
] as const

export const WINDOWS_JOB_OWNER_MODULE = 'lvk_windows_job_owner.node'

/** The local development build output (packaged staging is not defined yet). */
export function resolveDevelopmentWindowsJobOwnerPath(repoRoot: string): string {
  return join(
    repoRoot,
    'apps',
    'desktop',
    'native',
    'windows-job-owner',
    'build',
    'Release',
    WINDOWS_JOB_OWNER_MODULE
  )
}

/**
 * Loads the adapter in the current (Electron main) process. Returns null on a
 * non-Windows host, a missing module, a failed load, an incomplete export
 * set, or an unexpected flavor. Never throws and never reports a path.
 */
export function loadWindowsJobOwnerBinding(
  modulePath: string,
  expectedFlavor: WindowsJobOwnerFlavor = 'production'
): WindowsJobOwnerBinding | null {
  if (nodeProcess.platform !== 'win32' || !existsSync(modulePath)) {
    return null
  }
  try {
    const module = { exports: {} as Record<string, unknown> }
    nodeProcess.dlopen(module, modulePath)
    const exports = module.exports
    if (exports.flavor !== expectedFlavor) {
      return null
    }
    for (const name of BINDING_FUNCTIONS) {
      if (typeof exports[name] !== 'function') {
        return null
      }
    }
    return exports as unknown as WindowsJobOwnerBinding
  } catch {
    return null
  }
}

// ---- session policy -----------------------------------------------------------

// Windows has no signals: a Node.js SIGTERM is TerminateProcess(1). The same
// code is used for the exact tracker and for explicit Job termination.
const TERMINATION_EXIT_CODE = 1
// Bounded wait for the exact tracker's exit after a stop request. It never
// exceeds the manager's FORCE_KILL_TIMEOUT_MS escalation.
export const STOP_TRACKER_WAIT_MS = 1_500
// After the tracker exits, the inner Job (KILL_ON_JOB_CLOSE) normally empties
// the outer Job within milliseconds. Survivors after this grace are ended by
// explicit force cleanup.
export const TRACKER_EXIT_DRAIN_GRACE_MS = 250
// Bound for exit and drain confirmation after TerminateJobObject.
export const FORCE_CONFIRM_WAIT_MS = 2_000
// An unresolved end is observed again (zero-wait, never a new launch) at this
// cadence, so a late confirmed end can still release ownership.
export const UNRESOLVED_RECHECK_INTERVAL_MS = 1_000

export const CONTAINED_ADMISSION_STAGES = [
  'prepared',
  'invalid-plan',
  'seam-unavailable',
  'owner-profile-unverified',
  'owner-in-job',
  'job-create-failed',
  'job-limits-failed',
  'job-handle-inheritable',
  'owner-in-outer',
  'pipe-failed',
  'attribute-failed',
  'create-process-failed',
  'membership-query-failed',
  'not-member',
  'membership-inexact',
  'observer-failed',
  'admission-setup-failed',
  'admission-signal-failed',
  'resume-count',
  'publication-failed',
  'unpublished-unresolved',
  'adapter-error'
] as const

export type ContainedAdmissionStage = (typeof CONTAINED_ADMISSION_STAGES)[number]

function toAdmissionStage(stage: string): ContainedAdmissionStage {
  return (CONTAINED_ADMISSION_STAGES as readonly string[]).includes(stage)
    ? (stage as ContainedAdmissionStage)
    : 'adapter-error'
}

// The stages resume() can refuse with (E6-QW-B4: the admission signal and
// the membership re-verification that precedes it).
const RESUME_REFUSAL_STAGES: readonly string[] = [
  'resume-count',
  'admission-signal-failed',
  'membership-query-failed',
  'not-member',
  'membership-inexact'
]

type SessionState = 'prepared' | 'running' | 'refused' | 'released'
type ConfirmationMode = 'request' | 'recheck'

// The adapter throws this when an admitted session could not be published;
// its tracker is terminated and retained until the adapter confirms its end.
const PUBLICATION_ERROR_CODE = 'ERR_LVK_JOB_OWNER_PUBLICATION'
// Readable buffering above the adapter's bounded per-stream buffer.
export const CONTAINED_OUTPUT_HIGH_WATER_MARK = 64 * 1024
const OUTPUT_READ_BYTES = 64 * 1024
type OutputStream = 0 | 1

/**
 * One contained tracker session. Created suspended and verified by
 * WindowsContainedTrackerLauncher.prepare(); the caller commits generation
 * ownership and attaches its observers, then calls resume() exactly once.
 */
export class ContainedTrackerProcess extends EventEmitter {
  readonly stdout: Readable
  readonly stderr: Readable
  readonly pid: number
  // Non-null only once ownership is released (see the module comment).
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null

  readonly #binding: WindowsJobOwnerBinding
  // null: an unpublished session, retained until the adapter confirms its end.
  readonly #session: NativeJobOwnerSession | null
  #state: SessionState
  #refusalStage: ContainedAdmissionStage | null = null
  #trackerExitCode: number | null = null
  #requestedSignal: NodeJS.Signals | null = null
  #forceRequested = false
  #confirming = false
  #confirmAgain: ConfirmationMode | null = null
  #recheckTimer: NodeJS.Timeout | null = null
  #unresolved = false
  readonly #outputWanted: [boolean, boolean] = [false, false]
  readonly #outputEnded: [boolean, boolean] = [false, false]
  #outputRetired = false

  /** @internal Use WindowsContainedTrackerLauncher.prepare(). */
  constructor(
    binding: WindowsJobOwnerBinding,
    session: NativeJobOwnerSession | null,
    pid: number,
    state: 'prepared' | 'refused',
    refusalStage: ContainedAdmissionStage | null
  ) {
    super()
    this.#binding = binding
    this.#session = session
    this.pid = pid
    this.#state = state
    this.#refusalStage = refusalStage
    this.stdout = this.#createOutput(0)
    this.stderr = this.#createOutput(1)
    if (session === null) {
      // Nothing of an unpublished session is ever readable.
      this.#outputRetired = true
      this.stdout.push(null)
      this.stderr.push(null)
    }
    if (state === 'refused') {
      // Terminated unresumed by the adapter; the end still needs confirmation.
      this.#scheduleConfirmation('request')
    }
  }

  /** @internal Native event sink bound before the tracker can run. */
  static createEventSink(
    target: () => ContainedTrackerProcess | null,
    early: Array<[string, unknown]>
  ): (kind: string, payload: unknown) => void {
    return (kind, payload) => {
      const session = target()
      if (session === null) {
        early.push([kind, payload])
        return
      }
      session.#handleNativeEvent(kind, payload)
    }
  }

  /** @internal Delivers events queued before the session object existed. */
  replayEarlyEvents(early: Array<[string, unknown]>): void {
    for (const [kind, payload] of early.splice(0)) {
      this.#handleNativeEvent(kind, payload)
    }
  }

  get refusalStage(): ContainedAdmissionStage | null {
    return this.#refusalStage
  }

  /** The exact tracker's exit was observed. Not a release. */
  get trackerExited(): boolean {
    return this.#trackerExitCode !== null
  }

  /** Ownership released: confirmed tracker exit and confirmed drain. */
  get released(): boolean {
    return this.#state === 'released'
  }

  /** An end was requested or observed but could not be confirmed (yet). */
  get unresolved(): boolean {
    return this.#unresolved && this.#state !== 'released'
  }

  inspect(): NativeSessionFacts {
    if (this.#session === null) {
      return {
        phase: this.released ? 'released' : 'refused',
        resumeAttempted: false,
        resumed: false,
        previousSuspendCount: -1,
        jobHeld: !this.released
      }
    }
    return this.#binding.inspect(this.#session)
  }

  /**
   * Retires output consumption (the manager retired this generation): the
   * adapter discards buffered output and keeps draining the pipes until EOF,
   * so a retired consumer never blocks the tracker. Idempotent.
   */
  retireOutput(): void {
    if (this.#outputRetired) {
      return
    }
    this.#outputRetired = true
    if (this.#session !== null) {
      try {
        this.#binding.retireOutput(this.#session)
      } catch {
        // Session finalization retires it as well.
      }
    }
    this.stdout.destroy()
    this.stderr.destroy()
  }

  // Pulled only while the Readable wants more: push() returning false stops
  // the pull until read() is called again, and the adapter's bounded buffer
  // then back-pressures the tracker. Nothing is dropped from an active stream.
  #createOutput(stream: OutputStream): Readable {
    return new Readable({
      highWaterMark: CONTAINED_OUTPUT_HIGH_WATER_MARK,
      read: () => {
        this.#outputWanted[stream] = true
        this.#pullOutput(stream)
      }
    })
  }

  #pullOutput(stream: OutputStream): void {
    const readable = stream === 0 ? this.stdout : this.stderr
    while (
      this.#outputWanted[stream] &&
      !this.#outputEnded[stream] &&
      !this.#outputRetired &&
      this.#session !== null &&
      !readable.destroyed
    ) {
      let chunk: Buffer | null | false
      try {
        chunk = this.#binding.readOutput(this.#session, stream, OUTPUT_READ_BYTES)
      } catch {
        // Never a silent end: an unreadable active stream is an error.
        this.#outputEnded[stream] = true
        readable.destroy(new Error('contained tracker output is unavailable'))
        return
      }
      if (chunk === false) {
        return // the adapter sends a readable wake-up when bytes arrive
      }
      if (chunk === null || !Buffer.isBuffer(chunk)) {
        this.#outputEnded[stream] = true
        readable.push(null)
        return
      }
      this.#outputWanted[stream] = readable.push(chunk)
    }
  }

  /**
   * Resumes the verified tracker exactly once (previous suspend count one).
   * On refusal the tracker was terminated unresumed and the end is confirmed
   * like any other; there is never a retry.
   */
  resume(): boolean {
    if (this.#state !== 'prepared' || this.#session === null) {
      return false
    }
    let resumed = false
    let stage: ContainedAdmissionStage = 'adapter-error'
    try {
      const result = this.#binding.resume(this.#session)
      resumed = result.resumed === true && result.previousSuspendCount === 1
      stage = RESUME_REFUSAL_STAGES.includes(result.stage)
        ? (result.stage as ContainedAdmissionStage)
        : 'adapter-error'
    } catch {
      resumed = false
    }
    if (resumed) {
      this.#state = 'running'
      return true
    }
    this.#state = 'refused'
    this.#refusalStage = stage
    // An adapter error leaves the tracker possibly created: end it exactly.
    this.#tryTerminateTracker()
    this.#scheduleConfirmation('request')
    return false
  }

  /**
   * SIGTERM (default): terminate the exact tracker, then confirm. SIGKILL:
   * explicit force cleanup through the outer Job, then confirm. Survivors
   * after a confirmed tracker exit are always force-cleaned. Returns false
   * once released.
   */
  kill(signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
    if (this.#state === 'released') {
      return false
    }
    if (this.#state === 'prepared') {
      // Stopped before resume: it never runs, and its end is confirmed.
      this.#state = 'refused'
    }
    this.#requestedSignal = typeof signal === 'string' ? signal : 'SIGTERM'
    if (signal === 'SIGKILL') {
      this.#forceRequested = true
      this.#tryTerminateJob()
    } else {
      this.#tryTerminateTracker()
    }
    this.#scheduleConfirmation('request')
    return true
  }

  #handleNativeEvent(kind: string, payload: unknown): void {
    switch (kind) {
      case 'stdout-readable':
        this.#pullOutput(0)
        return
      case 'stderr-readable':
        this.#pullOutput(1)
        return
      case 'tracker-exit': {
        if (this.#trackerExitCode !== null) return
        this.#trackerExitCode = typeof payload === 'number' ? payload : -1
        // Notification only: ownership is still held.
        this.emit('tracker-exit', this.#trackerExitCode)
        this.#scheduleConfirmation('request')
        return
      }
      default:
        return
    }
  }

  #tryTerminateTracker(): void {
    if (this.#session === null) {
      return // the adapter already terminated an unpublished tracker
    }
    try {
      this.#binding.terminateTracker(this.#session, TERMINATION_EXIT_CODE)
    } catch {
      // Confirmation decides; a failed request is never treated as an end.
    }
  }

  #tryTerminateJob(): void {
    if (this.#session === null) {
      return
    }
    try {
      this.#binding.terminateJob(this.#session, TERMINATION_EXIT_CODE)
    } catch {
      // Confirmation decides.
    }
  }

  // One confirmation sequence at a time; a request during one runs once more
  // after it, so a later SIGKILL is never lost.
  #scheduleConfirmation(mode: ConfirmationMode): void {
    if (this.#state === 'released') {
      return
    }
    if (this.#state === 'prepared') {
      return // nothing has been requested of a tracker that never ran
    }
    if (this.#confirming) {
      this.#confirmAgain = this.#confirmAgain === 'request' ? 'request' : mode
      return
    }
    this.#clearRecheck()
    this.#confirming = true
    void this.#confirmLoop(mode)
  }

  async #confirmLoop(first: ConfirmationMode): Promise<void> {
    let mode: ConfirmationMode | null = first
    try {
      while (mode !== null && this.#state !== 'released') {
        this.#confirmAgain = null
        await this.#confirmOnce(mode)
        mode = this.#confirmAgain
      }
    } finally {
      this.#confirming = false
    }
    if (this.#state !== 'released') {
      this.#unresolved = true
      this.#armRecheck()
    }
  }

  async #confirmOnce(mode: ConfirmationMode): Promise<void> {
    const force = this.#forceRequested
    if (force && mode === 'request') {
      this.#tryTerminateJob()
    }
    const trackerWait =
      mode === 'recheck'
        ? 0
        : force
          ? FORCE_CONFIRM_WAIT_MS
          : this.#trackerExitCode !== null
            ? 0
            : STOP_TRACKER_WAIT_MS
    const drainWait =
      mode === 'recheck' ? 0 : force ? FORCE_CONFIRM_WAIT_MS : TRACKER_EXIT_DRAIN_GRACE_MS
    let result = await this.#confirm(trackerWait, drainWait)
    if (result?.released) {
      this.#release(result)
      return
    }
    if (result?.trackerExited && !force) {
      // The exact tracker exited but the outer Job did not drain: explicit
      // force cleanup of the survivors, with the Job retained until confirmed.
      this.#forceRequested = true
      this.#tryTerminateJob()
      result = await this.#confirm(FORCE_CONFIRM_WAIT_MS, FORCE_CONFIRM_WAIT_MS)
      if (result?.released) {
        this.#release(result)
      }
    }
  }

  async #confirm(trackerWaitMs: number, drainWaitMs: number): Promise<NativeConfirmResult | null> {
    if (this.#session === null) {
      return this.#confirmUnpublished()
    }
    try {
      return await this.#binding.confirmEnd(this.#session, trackerWaitMs, drainWaitMs)
    } catch {
      return null
    }
  }

  // An unpublished session is confirmed by the adapter itself (exact exit and
  // zero active outer processes); never by a wait here.
  #confirmUnpublished(): NativeConfirmResult | null {
    let remaining: number
    try {
      remaining = this.#binding.sweepUnpublished()
    } catch {
      return null
    }
    const confirmed = remaining === 0
    return {
      busy: false,
      trackerExited: confirmed,
      drained: confirmed,
      released: confirmed,
      outerActive: confirmed ? 0 : -1,
      exitCode: null
    }
  }

  #release(result: NativeConfirmResult): void {
    if (this.#state === 'released') {
      return
    }
    this.#state = 'released'
    this.#unresolved = false
    this.#clearRecheck()
    if (this.#requestedSignal !== null) {
      this.exitCode = null
      this.signalCode = this.#requestedSignal
    } else {
      this.exitCode = result.exitCode ?? this.#trackerExitCode ?? -1
      this.signalCode = null
    }
    this.emit('exit', this.exitCode, this.signalCode)
  }

  #armRecheck(): void {
    this.#clearRecheck()
    const timer = setTimeout(() => {
      if (this.#recheckTimer === timer) {
        this.#recheckTimer = null
      }
      this.#scheduleConfirmation('recheck')
    }, UNRESOLVED_RECHECK_INTERVAL_MS)
    timer.unref?.()
    this.#recheckTimer = timer
  }

  #clearRecheck(): void {
    if (this.#recheckTimer !== null) {
      clearTimeout(this.#recheckTimer)
      this.#recheckTimer = null
    }
  }
}

// ---- launcher ---------------------------------------------------------------------

export interface ContainedTrackerLaunchPlan {
  executablePath: string
  args: readonly string[]
  cwd: string
  /** Omitted: the tracker inherits the owner's environment, as spawn() does. */
  env?: NodeJS.ProcessEnv
  /**
   * E6-QW-B4: request the private admission capability (the contained
   * multi-region route). Omitted: none is created and argv is unchanged.
   */
  privateAdmission?: boolean
}

export type ContainedTrackerPreparation =
  | { kind: 'prepared'; process: ContainedTrackerProcess }
  | {
      kind: 'refused'
      stage: ContainedAdmissionStage
      // Present when a tracker was created: it is terminated unresumed and
      // stays owned until its confirmed end.
      process: ContainedTrackerProcess | null
    }

export interface ContainedTrackerLauncher {
  prepare(plan: ContainedTrackerLaunchPlan): ContainedTrackerPreparation
}

function toEnvironmentEntries(env: NodeJS.ProcessEnv | undefined): string[] | null {
  if (env === undefined) {
    return null
  }
  const entries: string[] = []
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      entries.push(`${key}=${value}`)
    }
  }
  return entries
}

export class WindowsContainedTrackerLauncher implements ContainedTrackerLauncher {
  readonly #binding: WindowsJobOwnerBinding
  readonly #testSeam: NativeSessionPlan['testSeam']

  /**
   * `testSeam` exists for the test-seam adapter build only; the production
   * adapter refuses any plan that carries it ('seam-unavailable').
   */
  constructor(
    binding: WindowsJobOwnerBinding,
    options: { testSeam?: NativeSessionPlan['testSeam'] } = {}
  ) {
    this.#binding = binding
    this.#testSeam = options.testSeam
  }

  ownerProfile(): OwnerProfile {
    try {
      return this.#binding.ownerProfile()
    } catch {
      return 'unknown'
    }
  }

  prepare(plan: ContainedTrackerLaunchPlan): ContainedTrackerPreparation {
    const early: Array<[string, unknown]> = []
    let session: ContainedTrackerProcess | null = null
    const sink = ContainedTrackerProcess.createEventSink(() => session, early)
    let admission: NativeAdmission
    try {
      admission = this.#binding.createSession(
        {
          file: plan.executablePath,
          args: [...plan.args],
          cwd: plan.cwd,
          env: toEnvironmentEntries(plan.env),
          ...(plan.privateAdmission === true ? { admission: true } : {}),
          ...(this.#testSeam ? { testSeam: this.#testSeam } : {})
        },
        sink
      )
    } catch (error) {
      // A thrown createSession may have created a tracker whose session could
      // not be published (the adapter retains it). Either way the adapter
      // confirms the end before any later admission; until then this
      // session-less handle is the owner's record of it.
      const stage: ContainedAdmissionStage =
        (error as { code?: unknown } | null)?.code === PUBLICATION_ERROR_CODE
          ? 'publication-failed'
          : 'adapter-error'
      session = new ContainedTrackerProcess(this.#binding, null, 0, 'refused', stage)
      return { kind: 'refused', stage, process: session }
    }
    if (typeof admission !== 'object' || admission === null) {
      session = new ContainedTrackerProcess(this.#binding, null, 0, 'refused', 'adapter-error')
      return { kind: 'refused', stage: 'adapter-error', process: session }
    }
    const stage = toAdmissionStage(admission.stage)
    if (admission.prepared && admission.session !== null && stage === 'prepared') {
      session = new ContainedTrackerProcess(
        this.#binding,
        admission.session,
        admission.pid,
        'prepared',
        null
      )
      session.replayEarlyEvents(early)
      return { kind: 'prepared', process: session }
    }
    if (admission.childCreated && admission.session !== null) {
      session = new ContainedTrackerProcess(
        this.#binding,
        admission.session,
        admission.pid,
        'refused',
        stage === 'prepared' ? 'adapter-error' : stage
      )
      session.replayEarlyEvents(early)
      return { kind: 'refused', stage: session.refusalStage ?? stage, process: session }
    }
    return { kind: 'refused', stage: stage === 'prepared' ? 'adapter-error' : stage, process: null }
  }
}
