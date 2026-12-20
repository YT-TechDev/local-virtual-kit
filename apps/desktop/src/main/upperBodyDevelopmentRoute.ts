// The experimental Windows upper-body (Face + Pose) development route
// (docs/TRACKING_SPEC.md section 20.12). It is selected only by an explicit
// local opt-in of an unpackaged build, and only for the
// mediapipe-face-landmarker backend; everything else keeps the existing
// Face-only routes. The opt-in chooses a route. It cannot change a Native Core
// safety predicate: Native Core still decides eligibility, the Windows
// prerequisite, the private admission, and containment on its own.
//
// This module never launches anything. Its errors are fixed texts and never
// contain a configured value or a resolved path.
import { existsSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import type { LvkRuntimeStatus } from '../preload/api'

export const UPPER_BODY_OPT_IN_ENV_VAR = 'LVK_DEV_UPPER_BODY_TRACKING'
export const POSE_MODEL_ASSET_ENV_VAR = 'LVK_MEDIAPIPE_POSE_MODEL_ASSET_PATH'

const POSE_HELPER_SCRIPT_RELATIVE_PATH = join(
  'native',
  'tracker-core',
  'helpers',
  'mediapipe_face_landmarker',
  'pose_landmarker_helper_session.py'
)
const NATIVE_CHECKSUM_LIBRARY = 'lvk-fnv1a32.dll'

const PREFIX = 'Upper-body development tracking'
export const UPPER_BODY_ADAPTER_ERROR = `${PREFIX} requires the Windows Job owner adapter. On Windows x64, build it with "pnpm build:electron-windows-job-owner" and restart the desktop app. Nothing was started.`
export const UPPER_BODY_POSE_MODEL_ERROR = `${PREFIX} requires ${POSE_MODEL_ASSET_ENV_VAR} to be the absolute path of an existing local Pose Landmarker model file. Nothing was started.`
export const UPPER_BODY_POSE_HELPER_ERROR = `${PREFIX} requires the repository-owned Pose helper script at native/tracker-core/helpers/mediapipe_face_landmarker/pose_landmarker_helper_session.py. Nothing was started.`
export const UPPER_BODY_NATIVE_LIBRARY_ERROR = `${PREFIX} requires ${NATIVE_CHECKSUM_LIBRARY} next to the native tracker executable. Rebuild native/tracker-core. Nothing was started.`
export const UPPER_BODY_STARTUP_EXIT_HINT =
  'upper-body development tracking did not start. It needs an x64 Windows 11 workstation (build 26200 or later), a native tracker built with OpenCV, a working MediaPipe Python environment, valid Face and Pose models, and an available camera.'

/** True only for the exact opt-in value in an unpackaged build. */
export function isUpperBodyDevelopmentOptIn(env: NodeJS.ProcessEnv, isPackaged: boolean): boolean {
  return !isPackaged && env[UPPER_BODY_OPT_IN_ENV_VAR] === '1'
}

function isExistingFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile()
  } catch {
    return false
  }
}

export type UpperBodyRouteResolution =
  | { ok: true; args: string[] }
  | { ok: false; refusal: Pick<LvkRuntimeStatus, 'pipelineRouteReadiness' | 'lastError'> }

/**
 * Resolves the Pose prerequisites that the existing MediaPipe Face preflight
 * does not cover, and returns the extra tracker arguments of the route.
 */
export function resolveUpperBodyDevelopmentRoute(
  env: NodeJS.ProcessEnv,
  repoRoot: string,
  trackerExecutablePath: string
): UpperBodyRouteResolution {
  const poseModel = env[POSE_MODEL_ASSET_ENV_VAR]?.trim() ?? ''
  if (!isAbsolute(poseModel) || !isExistingFile(poseModel)) {
    return {
      ok: false,
      refusal: {
        pipelineRouteReadiness: 'model-unavailable',
        lastError: UPPER_BODY_POSE_MODEL_ERROR
      }
    }
  }
  const poseHelper = join(repoRoot, POSE_HELPER_SCRIPT_RELATIVE_PATH)
  if (!isExistingFile(poseHelper)) {
    return {
      ok: false,
      refusal: {
        pipelineRouteReadiness: 'helper-unavailable',
        lastError: UPPER_BODY_POSE_HELPER_ERROR
      }
    }
  }
  if (!isExistingFile(join(dirname(trackerExecutablePath), NATIVE_CHECKSUM_LIBRARY))) {
    return {
      ok: false,
      refusal: {
        pipelineRouteReadiness: 'helper-unavailable',
        lastError: UPPER_BODY_NATIVE_LIBRARY_ERROR
      }
    }
  }
  return {
    ok: true,
    args: [
      '--dev-multi-region',
      '--dev-pose-helper-script',
      poseHelper,
      '--dev-pose-model-asset',
      poseModel
    ]
  }
}
