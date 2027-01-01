#include "camera_source.h"
#include "contained_tracker_admission.h"
#include "containment_setup.h"
#include "face_detector.h"
#include "frame_preprocessor.h"
#include "helper_runtime_smoke.h"
#include "mediapipe_helper_route_config.h"
#include "motion_frame_writer.h"
#include "multi_region_coordinator.h"
#include "pose_runtime_diagnostics.h"
#include "tracker.h"
#include "tracking_backend.h"

#if LVK_HAS_OPENCV_FACE_DETECTOR
#include "opencv_face_detector.h"
#endif

#include <chrono>
#include <csignal>
#include <cmath>
#include <cstdlib>
#include <iostream>
#include <memory>
#include <optional>
#include <string>
#include <thread>
#include <vector>

#ifndef LVK_HAS_OPENCV_CAMERA
#define LVK_HAS_OPENCV_CAMERA 0
#endif

#ifndef LVK_HAS_OPENCV_FACE_DETECTOR
#define LVK_HAS_OPENCV_FACE_DETECTOR 0
#endif

// MediaPipe Face Landmarker in-process/native-integration candidate support.
// Always 0: no MediaPipe dependency, task/model file, or runtime download is
// added to lvk-tracker-core itself. This is distinct from the opt-in
// mediapipe-face-landmarker EXTERNAL Python helper route (v0.13.0, #572),
// which is gated on LVK_HAS_OPENCV_CAMERA instead -- see
// createMediaPipeHelperRouteConfig() and
// MediaPipeFaceLandmarkerHelperTrackingBackend. See
// docs/ADR/legacy/TRACKING_BACKEND_V0_6_CANDIDATE_ROUTE_DECISION.md.
#ifndef LVK_HAS_MEDIAPIPE_FACE_LANDMARKER
#define LVK_HAS_MEDIAPIPE_FACE_LANDMARKER 0
#endif

namespace {

constexpr int kDefaultFrameCount = 120;
constexpr int kMaxFrameCount = 100000;
constexpr int kMaxCameraWidth = 7680;
constexpr int kMaxCameraHeight = 4320;
constexpr int kMaxCameraIndex = 16;
constexpr int kMaxCameraStatusInterval = 100000;
constexpr int kDefaultFaceStatusInterval = 60;
constexpr int kMaxFaceStatusInterval = 100000;
constexpr int kDefaultPipelineStatusInterval = 60;
constexpr int kMaxPipelineStatusInterval = 100000;
constexpr double kMinCameraFps = 1.0;
constexpr double kMaxCameraFps = 240.0;

volatile std::sig_atomic_t gShouldStop = 0;

struct TrackerOptions {
  int frameCount = kDefaultFrameCount;
  bool continuous = false;
  bool realtime = false;
  bool printRuntimeCapabilities = false;
  bool logCameraStatus = false;
  int cameraStatusInterval = 0;
  bool logFaceStatus = false;
  int faceStatusInterval = kDefaultFaceStatusInterval;
  bool logPipelineStatus = false;
  int pipelineStatusInterval = kDefaultPipelineStatusInterval;
  lvk::tracker::CameraSourceOptions camera;
  std::string faceDetectorName = "noop";
  std::string trackingBackendName = "face-pipeline";
  std::string helperExecutablePath;
  std::vector<std::string> helperArgs;
  // v0.13.0 (#572): presence-aware storage for the mediapipe-face-landmarker
  // route's three private CLI values. An unset optional means "omitted"; a
  // set optional holding an empty string means "explicitly supplied empty" --
  // the two are never conflated. See createMediaPipeHelperRouteConfig() for
  // the sole validation boundary; main.cpp only checks presence/completeness.
  std::optional<std::string> mediapipePythonPath;
  std::optional<std::string> mediapipeHelperScriptPath;
  std::optional<std::string> mediapipeModelAssetPath;
  std::string helperRuntimeSmokePath;
  lvk::tracker::HelperRuntimeSmokeCase helperRuntimeSmokeCase =
      lvk::tracker::HelperRuntimeSmokeCase::Normal;
  bool helperRuntimeSmokeCaseSet = false;
  std::string faceCascadePath;
  // v0.16.0 Phase E / E6-D: the development-only multi-region
  // request and its private Pose route values. Recognized only when
  // --dev-multi-region is present on the command line; every other parse is
  // unchanged. Undocumented in --help (flag-off output stays identical).
  bool devMultiRegion = false;
  std::optional<std::string> devPoseHelperScriptPath;
  std::optional<std::string> devPoseModelAssetPath;
};

constexpr const char *kDevMultiRegionFlag = "--dev-multi-region";

// E6-D-R1 (F03): the value-taking options of the parseTrackerOptions grammar.
// Each consumes exactly the next argv element as its value, whatever that
// element is. The two dev options take a value only in the multi-region
// grammar (otherwise they are unknown arguments, rejected either way), so an
// element consumed as their value is a value there too. The qualification
// guard (tools/check-multi-region-activation.mjs MA-S07) keeps this table
// equal to the parser's value-consuming branches, so the two never drift.
constexpr const char *kTrackerValueOptions[] = {
    "--dev-pose-helper-script",
    "--dev-pose-model-asset",
    "--pipeline-status-interval",
    "--face-status-interval",
    "--camera-status-interval",
    "--frames",
    "--camera-source",
    "--camera-index",
    "--camera-width",
    "--camera-height",
    "--camera-fps",
    "--helper-runtime-smoke",
    "--helper-runtime-smoke-case",
    "--face-detector",
    "--face-cascade",
    "--tracking-backend",
    "--helper-executable",
    "--helper-arg",
    "--mediapipe-python",
    "--mediapipe-helper-script",
    "--mediapipe-model-asset",
};

bool trackerOptionTakesValue(const std::string &argument) {
  for (const char *option : kTrackerValueOptions) {
    if (argument == option) {
      return true;
    }
  }
  return false;
}

// E6-D-R1 (F03): true only when --dev-multi-region appears as an option
// token. Walks argv with the parser's value-consumption rule, so the literal
// as the value of a value-taking option (e.g. --helper-arg
// --dev-multi-region, or a path-valued option) is never a request. A value
// is skipped even when it is missing or would later be rejected; no value is
// interpreted here and nothing is printed.
bool requestsDevMultiRegion(int argc, char *argv[]) {
  for (int argIndex = 1; argIndex < argc; ++argIndex) {
    const std::string argument = argv[argIndex];
    if (argument == kDevMultiRegionFlag) {
      return true;
    }
    if (trackerOptionTakesValue(argument)) {
      ++argIndex;  // the option's value: never an option token
    }
  }
  return false;
}

bool parseFrameCount(const std::string &value, int &frameCount) {
  char *end = nullptr;
  const long parsed = std::strtol(value.c_str(), &end, 10);

  if (end == value.c_str() || *end != '\0') {
    return false;
  }

  if (parsed < 0 || parsed > kMaxFrameCount) {
    return false;
  }

  frameCount = static_cast<int>(parsed);
  return true;
}

bool parseNonNegativeIntegerInRange(
    const std::string &value,
    int maxValue,
    int &parsedValue) {
  char *end = nullptr;
  const long parsed = std::strtol(value.c_str(), &end, 10);

  if (end == value.c_str() || *end != '\0') {
    return false;
  }

  if (parsed < 0 || parsed > maxValue) {
    return false;
  }

  parsedValue = static_cast<int>(parsed);
  return true;
}

bool parsePositiveIntegerInRange(
    const std::string &value,
    int maxValue,
    int &parsedValue) {
  char *end = nullptr;
  const long parsed = std::strtol(value.c_str(), &end, 10);

  if (end == value.c_str() || *end != '\0') {
    return false;
  }

  if (parsed < 1 || parsed > maxValue) {
    return false;
  }

  parsedValue = static_cast<int>(parsed);
  return true;
}

bool parseDoubleInRange(
    const std::string &value,
    double minValue,
    double maxValue,
    double &parsedValue) {
  char *end = nullptr;
  const double parsed = std::strtod(value.c_str(), &end);

  if (end == value.c_str() || *end != '\0') {
    return false;
  }

  if (!std::isfinite(parsed) || parsed < minValue || parsed > maxValue) {
    return false;
  }

  parsedValue = parsed;
  return true;
}

void printUsage(std::ostream &output) {
  output << "Usage: lvk-tracker-core [--frames N] [--continuous] [--realtime] "
            "[--print-runtime-capabilities] "
            "[--log-camera-status] [--camera-status-interval N] "
            "[--log-face-status] [--face-status-interval N] "
            "[--log-pipeline-status] [--pipeline-status-interval N] "
            "[--camera-source dummy|opencv] [--camera-index N] [--camera-width N] "
            "[--camera-height N] [--camera-fps N] "
            "[--face-detector noop|opencv] [--face-cascade PATH] "
            "[--tracking-backend face-pipeline|synthetic-helper|synthetic-frame-helper|mediapipe-face-landmarker] "
            "[--helper-executable PATH] "
            "[--mediapipe-python PATH] [--mediapipe-helper-script PATH] [--mediapipe-model-asset PATH] "
            "[--helper-runtime-smoke PATH [--helper-runtime-smoke-case normal|launch-failure|nonzero-exit|timeout|unsafe-diagnostic|helper-lifecycle-handshake|helper-lifecycle-handshake-nonzero-exit|helper-lifecycle-handshake-timeout|helper-lifecycle-handshake-missing-ready|helper-lifecycle-handshake-missing-stopped|helper-lifecycle-handshake-malformed-ready|helper-lifecycle-handshake-ready-timeout|malformed-result-schema|malformed-stopped-schema|malformed-ready-schema|unknown-stdout-line|malformed-stdout-line|bounded-oversized-stdout-line|synthetic-adapter]]\n";
  output << "--frames N must be an integer between 0 and " << kMaxFrameCount
         << ".\n";
  output << "--continuous emits frames until the process is stopped.\n";
  output << "--realtime emits frames at the configured camera nominal FPS.\n";
  output << "--log-camera-status writes local camera diagnostics to stderr.\n";
  output << "--camera-status-interval N writes periodic camera diagnostics every N "
         << "emitted frames when --log-camera-status is set. N must be between 1 "
         << "and " << kMaxCameraStatusInterval << ".\n";
  output << "--log-face-status writes safe face detection diagnostics to stderr.\n";
  output << "--face-status-interval N writes periodic face diagnostics every N "
         << "emitted frames when --log-face-status is set. N must be between 1 "
         << "and " << kMaxFaceStatusInterval << ".\n";
  output << "--log-pipeline-status writes safe pipeline timing diagnostics to stderr.\n";
  output << "--pipeline-status-interval N writes periodic pipeline diagnostics every N "
         << "emitted frames when --log-pipeline-status is set. N must be "
         << "between 1 and " << kMaxPipelineStatusInterval << ".\n";
  output << "--camera-source selects the camera source; supported values are 'dummy' and 'opencv'.\n";
  output << "--camera-index N must be an integer between 0 and "
         << kMaxCameraIndex << ".\n";
  output << "--camera-width N must be an integer between 1 and "
         << kMaxCameraWidth << ".\n";
  output << "--camera-height N must be an integer between 1 and "
         << kMaxCameraHeight << ".\n";
  output << "--camera-fps N must be between " << kMinCameraFps << " and "
         << kMaxCameraFps << ".\n";
  output << "--face-detector selects the face detector; supported values are 'noop' and 'opencv'.\n";
  output << "--face-cascade PATH provides the external OpenCV Haar cascade XML path required by --face-detector opencv.\n";
  output << "--tracking-backend selects the Native Core tracking backend; supported values are 'face-pipeline', 'synthetic-helper', 'synthetic-frame-helper', and 'mediapipe-face-landmarker'. "
            "The synthetic-helper backend is an opt-in, development-only backend that drives the local synthetic helper session and requires --helper-executable PATH; it sends no camera frames to the helper. "
            "The synthetic-frame-helper backend (v0.13.0, #534) additionally sends one bounded BGR24 frame per request over a private frame pipe; it requires --helper-executable PATH and --camera-source opencv, and is only available when this build has OpenCV camera support (see --print-runtime-capabilities). "
            "The mediapipe-face-landmarker backend (v0.13.0, #572) is an opt-in, development-only route that drives the external Python MediaPipe Face Landmarker helper over the same private frame transport; it requires --camera-source opencv, --mediapipe-python PATH, --mediapipe-helper-script PATH, and --mediapipe-model-asset PATH together, and is only available when this build has OpenCV camera support (see --print-runtime-capabilities). The route also requires the lvk-fnv1a32 native checksum library built next to this executable (Windows: lvk-fnv1a32.dll; Linux: liblvk-fnv1a32.so); Native Core derives that location internally and it cannot be overridden.\n";
  output << "--helper-executable PATH provides the local synthetic helper executable used by --tracking-backend synthetic-helper or synthetic-frame-helper; it is only valid with those backends.\n";
  output << "--helper-arg VALUE (repeatable) appends a development-only argument after the helper's '--session' flag; it is only valid with --tracking-backend synthetic-helper or synthetic-frame-helper and is used to exercise deterministic synthetic helper session fault modes in tests.\n";
  output << "--mediapipe-python PATH provides the local Python interpreter used by --tracking-backend mediapipe-face-landmarker; only valid with that backend and required together with --mediapipe-helper-script and --mediapipe-model-asset. The supplied value is never echoed.\n";
  output << "--mediapipe-helper-script PATH provides the local MediaPipe Face Landmarker Python helper script used by --tracking-backend mediapipe-face-landmarker; only valid with that backend and required together with --mediapipe-python and --mediapipe-model-asset. The supplied value is never echoed.\n";
  output << "--mediapipe-model-asset PATH provides the local MediaPipe Face Landmarker model asset used by --tracking-backend mediapipe-face-landmarker; only valid with that backend and required together with --mediapipe-python and --mediapipe-helper-script. The supplied value is never echoed.\n";
  output << "--helper-runtime-smoke PATH runs the explicit synthetic helper runtime integration smoke and keeps default tracking unchanged when omitted.\n";
  output << "--helper-runtime-smoke-case selects a smoke-only helper runtime case and is only valid when --helper-runtime-smoke PATH is provided; supported values are normal, launch-failure, nonzero-exit, timeout, unsafe-diagnostic, helper-lifecycle-handshake, helper-lifecycle-handshake-nonzero-exit, helper-lifecycle-handshake-timeout, helper-lifecycle-handshake-missing-ready, helper-lifecycle-handshake-missing-stopped, helper-lifecycle-handshake-malformed-ready, helper-lifecycle-handshake-ready-timeout, malformed-result-schema, malformed-stopped-schema, malformed-ready-schema, unknown-stdout-line, malformed-stdout-line, bounded-oversized-stdout-line, and synthetic-adapter. Defaults to normal.\n";
  output << "--print-runtime-capabilities prints compile-time and local capability information to stdout and exits without opening a camera or emitting MotionFrame data.\n";
}

void printRuntimeCapabilities(
    std::ostream &output,
    bool mediaPipeFaceLandmarkerHelperRouteConfigured) {
  output << "LVK native runtime capabilities\n";
  output << "opencvCameraSupport=" << (LVK_HAS_OPENCV_CAMERA ? "true" : "false") << "\n";
  output << "opencvFaceDetectorSupport=" << (LVK_HAS_OPENCV_FACE_DETECTOR ? "true" : "false") << "\n";
  output << "mediapipeFaceLandmarkerSupport=" << (LVK_HAS_MEDIAPIPE_FACE_LANDMARKER ? "true" : "false") << "\n";
  // v0.13.0 (#572): distinct from the native-integration meaning above. Route
  // support tracks only whether this build can supply real current frames
  // (OpenCV camera build support); configured tracks only whether this
  // specific invocation supplied and validated all three private route
  // values. Neither ever launches Python, imports a package, reads a model,
  // or opens a camera to compute.
  output << "mediapipeFaceLandmarkerHelperRouteSupport="
         << (LVK_HAS_OPENCV_CAMERA ? "true" : "false") << "\n";
  output << "mediapipeFaceLandmarkerHelperRouteConfigured="
         << (mediaPipeFaceLandmarkerHelperRouteConfigured ? "true" : "false")
         << "\n";

  std::string cameraSources = "dummy";
#if LVK_HAS_OPENCV_CAMERA
  cameraSources += ",opencv";
#endif
  output << "supportedCameraSources=" << cameraSources << "\n";

  std::string faceDetectors = "noop";
#if LVK_HAS_OPENCV_FACE_DETECTOR
  faceDetectors += ",opencv";
#endif
  output << "supportedFaceDetectors=" << faceDetectors << "\n";

  std::string trackingBackends = "face-pipeline,synthetic-helper";
#if LVK_HAS_OPENCV_CAMERA
  // mediapipe-face-landmarker's route support equals OpenCV camera build
  // support (#572); it does not depend on this invocation's configured
  // state, and does not depend on the separate, permanently-false
  // LVK_HAS_MEDIAPIPE_FACE_LANDMARKER native-integration macro above.
  trackingBackends += ",synthetic-frame-helper,mediapipe-face-landmarker";
#endif
  output << "supportedTrackingBackends=" << trackingBackends << "\n";

  // The synthetic helper backend is compiled in and selectable, but this report
  // must not claim a local helper executable exists or launch one.
  output << "syntheticHelperBackendSupport=true\n";
  // v0.13.0 (#534): honestly reports frame-transport availability without
  // launching a helper or opening a camera; true only when this build has
  // OpenCV camera support (the synthetic-frame-helper backend's hard
  // requirement).
  output << "frameTransportBackendSupport="
         << (LVK_HAS_OPENCV_CAMERA ? "true" : "false") << "\n";

  output << "cameraOpened=false\n";
  output << "motionFramesEmitted=false\n";
  output << "helperLaunched=false\n";
  output << "localOnly=true\n";
}

void handleStopSignal(int) {
  gShouldStop = 1;
}

void writeCameraStatus(
    std::ostream &output,
    const std::string &label,
    const lvk::tracker::CameraSourceDiagnostics &diagnostics,
    double effectiveFps = 0.0) {
  output << "[camera] " << label << ": "
         << "sourceName=" << diagnostics.sourceName << ", "
         << "isRunning=" << (diagnostics.isRunning ? "true" : "false")
         << ", "
         << "width=" << diagnostics.width << ", "
         << "height=" << diagnostics.height << ", "
         << "nominalFps=" << diagnostics.nominalFps << ", "
         << "emittedFrameCount=" << diagnostics.emittedFrameCount << ", "
         << "cameraIndex=" << diagnostics.cameraIndex << ", "
         << "backendName=" << diagnostics.backendName << ", "
         << "failedReadCount=" << diagnostics.failedReadCount;

  if (effectiveFps > 0.0) {
    output << ", effectiveFps=" << effectiveFps;
  }

  output << "\n";
}

void writeFaceStatus(
    std::ostream &output,
    const std::string &label,
    const lvk::tracker::FaceDetectionDiagnostics &diagnostics) {
  output << "[face] " << label << ": "
         << "detectorName=" << diagnostics.detectorName << ", "
         << "hasFace=" << (diagnostics.hasFace ? "true" : "false") << ", "
         << "confidence=" << diagnostics.confidence << ", "
         << "bounds={"
         << "x=" << diagnostics.bounds.x << ", "
         << "y=" << diagnostics.bounds.y << ", "
         << "width=" << diagnostics.bounds.width << ", "
         << "height=" << diagnostics.bounds.height << "}, "
         << "detectionDurationMs=" << diagnostics.detectionDurationMs << ", "
         << "usedFallbackTracking="
         << (diagnostics.usedFallbackTracking ? "true" : "false") << ", "
         << "resultSource="
         << lvk::tracker::faceDetectionResultSourceLabel(
                diagnostics.resultSource)
         << "\n";
}

struct PipelineTimingDiagnostics {
  long long emittedFrameCount;
  double captureDurationMs;
  double preprocessDurationMs;
  double trackingDurationMs;
  double writeDurationMs;
  double totalFrameDurationMs;
};

double elapsedMilliseconds(
    const std::chrono::steady_clock::time_point &startedAt,
    const std::chrono::steady_clock::time_point &stoppedAt) {
  return std::chrono::duration<double, std::milli>(stoppedAt - startedAt)
      .count();
}

void writePipelineStatus(
    std::ostream &output,
    const std::string &label,
    const PipelineTimingDiagnostics &diagnostics) {
  output << "[pipeline] " << label << ": "
         << "emittedFrameCount=" << diagnostics.emittedFrameCount << ", "
         << "captureDurationMs=" << diagnostics.captureDurationMs << ", "
         << "preprocessDurationMs=" << diagnostics.preprocessDurationMs << ", "
         << "trackingDurationMs=" << diagnostics.trackingDurationMs << ", "
         << "writeDurationMs=" << diagnostics.writeDurationMs << ", "
         << "totalFrameDurationMs=" << diagnostics.totalFrameDurationMs << "\n";
}

bool parseTrackerOptions(int argc, char *argv[], TrackerOptions &options) {
  const bool devMultiRegionRequested = requestsDevMultiRegion(argc, argv);
  for (int argIndex = 1; argIndex < argc; ++argIndex) {
    const std::string argument = argv[argIndex];

    if (devMultiRegionRequested) {
      if (argument == kDevMultiRegionFlag) {
        options.devMultiRegion = true;
        continue;
      }
      if (argument == "--dev-pose-helper-script" ||
          argument == "--dev-pose-model-asset") {
        if (argIndex + 1 >= argc) {
          std::cerr << "Missing value for " << argument << ".\n";
          return false;
        }
        (argument == "--dev-pose-helper-script"
             ? options.devPoseHelperScriptPath
             : options.devPoseModelAssetPath) =
            std::string(argv[argIndex + 1]);
        ++argIndex;
        continue;
      }
    }

    if (argument == "--realtime") {
      options.realtime = true;
      continue;
    }

    if (argument == "--print-runtime-capabilities") {
      options.printRuntimeCapabilities = true;
      continue;
    }

    if (argument == "--continuous") {
      options.continuous = true;
      continue;
    }

    if (argument == "--log-camera-status") {
      options.logCameraStatus = true;
      continue;
    }

    if (argument == "--log-face-status") {
      options.logFaceStatus = true;
      continue;
    }

    if (argument == "--log-pipeline-status") {
      options.logPipelineStatus = true;
      continue;
    }

    if (argument == "--pipeline-status-interval") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --pipeline-status-interval.\n";
        printUsage(std::cerr);
        return false;
      }

      int pipelineStatusInterval = 0;
      if (!parsePositiveIntegerInRange(
              argv[argIndex + 1],
              kMaxPipelineStatusInterval,
              pipelineStatusInterval)) {
        std::cerr << "Invalid value for --pipeline-status-interval: "
                  << argv[argIndex + 1] << "\n";
        printUsage(std::cerr);
        return false;
      }

      options.pipelineStatusInterval = pipelineStatusInterval;
      ++argIndex;
      continue;
    }

    if (argument == "--face-status-interval") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --face-status-interval.\n";
        printUsage(std::cerr);
        return false;
      }

      int faceStatusInterval = 0;
      if (!parsePositiveIntegerInRange(
              argv[argIndex + 1],
              kMaxFaceStatusInterval,
              faceStatusInterval)) {
        std::cerr << "Invalid value for --face-status-interval: "
                  << argv[argIndex + 1] << "\n";
        printUsage(std::cerr);
        return false;
      }

      options.faceStatusInterval = faceStatusInterval;
      ++argIndex;
      continue;
    }

    if (argument == "--camera-status-interval") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --camera-status-interval.\n";
        printUsage(std::cerr);
        return false;
      }

      int cameraStatusInterval = 0;
      if (!parsePositiveIntegerInRange(
              argv[argIndex + 1],
              kMaxCameraStatusInterval,
              cameraStatusInterval)) {
        std::cerr << "Invalid value for --camera-status-interval: "
                  << argv[argIndex + 1] << "\n";
        printUsage(std::cerr);
        return false;
      }

      options.cameraStatusInterval = cameraStatusInterval;
      ++argIndex;
      continue;
    }

    if (argument == "--frames") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --frames.\n";
        printUsage(std::cerr);
        return false;
      }

      int frameCount = 0;
      if (!parseFrameCount(argv[argIndex + 1], frameCount)) {
        std::cerr << "Invalid value for --frames: " << argv[argIndex + 1]
                  << "\n";
        printUsage(std::cerr);
        return false;
      }

      options.frameCount = frameCount;
      ++argIndex;
      continue;
    }

    if (argument == "--camera-source") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --camera-source.\n";
        printUsage(std::cerr);
        return false;
      }

      options.camera.sourceName = argv[argIndex + 1];
      ++argIndex;
      continue;
    }

    if (argument == "--camera-index") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --camera-index.\n";
        printUsage(std::cerr);
        return false;
      }

      int cameraIndex = 0;
      if (!parseNonNegativeIntegerInRange(
              argv[argIndex + 1], kMaxCameraIndex, cameraIndex)) {
        std::cerr << "Invalid value for --camera-index: "
                  << argv[argIndex + 1] << "\n";
        printUsage(std::cerr);
        return false;
      }

      options.camera.cameraIndex = cameraIndex;
      ++argIndex;
      continue;
    }

    if (argument == "--camera-width") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --camera-width.\n";
        printUsage(std::cerr);
        return false;
      }

      int width = 0;
      if (!parsePositiveIntegerInRange(
              argv[argIndex + 1], kMaxCameraWidth, width)) {
        std::cerr << "Invalid value for --camera-width: " << argv[argIndex + 1]
                  << "\n";
        printUsage(std::cerr);
        return false;
      }

      options.camera.width = width;
      ++argIndex;
      continue;
    }

    if (argument == "--camera-height") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --camera-height.\n";
        printUsage(std::cerr);
        return false;
      }

      int height = 0;
      if (!parsePositiveIntegerInRange(
              argv[argIndex + 1], kMaxCameraHeight, height)) {
        std::cerr << "Invalid value for --camera-height: "
                  << argv[argIndex + 1] << "\n";
        printUsage(std::cerr);
        return false;
      }

      options.camera.height = height;
      ++argIndex;
      continue;
    }

    if (argument == "--camera-fps") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --camera-fps.\n";
        printUsage(std::cerr);
        return false;
      }

      double nominalFps = 0.0;
      if (!parseDoubleInRange(
              argv[argIndex + 1], kMinCameraFps, kMaxCameraFps, nominalFps)) {
        std::cerr << "Invalid value for --camera-fps: " << argv[argIndex + 1]
                  << "\n";
        printUsage(std::cerr);
        return false;
      }

      options.camera.nominalFps = nominalFps;
      ++argIndex;
      continue;
    }

    if (argument == "--helper-runtime-smoke") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --helper-runtime-smoke.\n";
        printUsage(std::cerr);
        return false;
      }

      options.helperRuntimeSmokePath = argv[argIndex + 1];
      ++argIndex;
      continue;
    }

    if (argument == "--helper-runtime-smoke-case") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --helper-runtime-smoke-case.\n";
        printUsage(std::cerr);
        return false;
      }

      const std::string smokeCase = argv[argIndex + 1];
      if (smokeCase == "normal") {
        options.helperRuntimeSmokeCase =
            lvk::tracker::HelperRuntimeSmokeCase::Normal;
      } else if (smokeCase == "launch-failure") {
        options.helperRuntimeSmokeCase =
            lvk::tracker::HelperRuntimeSmokeCase::LaunchFailure;
      } else if (smokeCase == "nonzero-exit") {
        options.helperRuntimeSmokeCase =
            lvk::tracker::HelperRuntimeSmokeCase::NonzeroExit;
      } else if (smokeCase == "timeout") {
        options.helperRuntimeSmokeCase =
            lvk::tracker::HelperRuntimeSmokeCase::Timeout;
      } else if (smokeCase == "unsafe-diagnostic") {
        options.helperRuntimeSmokeCase =
            lvk::tracker::HelperRuntimeSmokeCase::UnsafeDiagnostic;
      } else if (smokeCase == "helper-lifecycle-handshake") {
        options.helperRuntimeSmokeCase =
            lvk::tracker::HelperRuntimeSmokeCase::HelperLifecycleHandshake;
      } else if (smokeCase == "helper-lifecycle-handshake-nonzero-exit") {
        options.helperRuntimeSmokeCase = lvk::tracker::HelperRuntimeSmokeCase::
            HelperLifecycleHandshakeNonzeroExit;
      } else if (smokeCase == "helper-lifecycle-handshake-timeout") {
        options.helperRuntimeSmokeCase =
            lvk::tracker::HelperRuntimeSmokeCase::HelperLifecycleHandshakeTimeout;
      } else if (smokeCase == "helper-lifecycle-handshake-missing-ready") {
        options.helperRuntimeSmokeCase = lvk::tracker::HelperRuntimeSmokeCase::
            HelperLifecycleHandshakeMissingReady;
      } else if (smokeCase == "helper-lifecycle-handshake-missing-stopped") {
        options.helperRuntimeSmokeCase = lvk::tracker::HelperRuntimeSmokeCase::
            HelperLifecycleHandshakeMissingStopped;
      } else if (smokeCase == "helper-lifecycle-handshake-malformed-ready") {
        options.helperRuntimeSmokeCase = lvk::tracker::HelperRuntimeSmokeCase::
            HelperLifecycleHandshakeMalformedReady;
      } else if (smokeCase == "helper-lifecycle-handshake-ready-timeout") {
        options.helperRuntimeSmokeCase = lvk::tracker::HelperRuntimeSmokeCase::
            HelperLifecycleHandshakeReadyTimeout;
      } else if (smokeCase == "malformed-result-schema") {
        options.helperRuntimeSmokeCase =
            lvk::tracker::HelperRuntimeSmokeCase::MalformedResultSchema;
      } else if (smokeCase == "malformed-stopped-schema") {
        options.helperRuntimeSmokeCase =
            lvk::tracker::HelperRuntimeSmokeCase::MalformedStoppedSchema;
      } else if (smokeCase == "malformed-ready-schema") {
        options.helperRuntimeSmokeCase =
            lvk::tracker::HelperRuntimeSmokeCase::MalformedReadySchema;
      } else if (smokeCase == "unknown-stdout-line") {
        options.helperRuntimeSmokeCase =
            lvk::tracker::HelperRuntimeSmokeCase::UnknownStdoutLine;
      } else if (smokeCase == "malformed-stdout-line") {
        options.helperRuntimeSmokeCase =
            lvk::tracker::HelperRuntimeSmokeCase::MalformedStdoutLine;
      } else if (smokeCase == "bounded-oversized-stdout-line") {
        options.helperRuntimeSmokeCase =
            lvk::tracker::HelperRuntimeSmokeCase::BoundedOversizedStdoutLine;
      } else if (smokeCase == "synthetic-adapter") {
        options.helperRuntimeSmokeCase =
            lvk::tracker::HelperRuntimeSmokeCase::SyntheticAdapter;
      } else {
        std::cerr << "Unsupported --helper-runtime-smoke-case: " << smokeCase
                  << ". Supported values are normal, launch-failure, "
                  << "nonzero-exit, timeout, unsafe-diagnostic, "
                  << "helper-lifecycle-handshake, "
                  << "helper-lifecycle-handshake-nonzero-exit, "
                  << "helper-lifecycle-handshake-timeout, "
                  << "helper-lifecycle-handshake-missing-ready, "
                  << "helper-lifecycle-handshake-missing-stopped, "
                  << "helper-lifecycle-handshake-malformed-ready, "
                  << "helper-lifecycle-handshake-ready-timeout, "
                  << "malformed-result-schema, "
                  << "malformed-stopped-schema, "
                  << "malformed-ready-schema, "
                  << "unknown-stdout-line, "
                  << "malformed-stdout-line, "
                  << "bounded-oversized-stdout-line, and "
                  << "synthetic-adapter.\n";
        printUsage(std::cerr);
        return false;
      }

      options.helperRuntimeSmokeCaseSet = true;
      ++argIndex;
      continue;
    }

    if (argument == "--face-detector") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --face-detector.\n";
        printUsage(std::cerr);
        return false;
      }

      const std::string faceDetectorName = argv[argIndex + 1];
      if (faceDetectorName != "noop" && faceDetectorName != "opencv") {
        std::cerr << "Unsupported face detector: " << faceDetectorName
                  << ". Supported values are 'noop' and 'opencv'.\n";
        printUsage(std::cerr);
        return false;
      }

      options.faceDetectorName = faceDetectorName;
      ++argIndex;
      continue;
    }

    if (argument == "--face-cascade") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --face-cascade.\n";
        printUsage(std::cerr);
        return false;
      }

      options.faceCascadePath = argv[argIndex + 1];
      ++argIndex;
      continue;
    }

    if (argument == "--tracking-backend") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --tracking-backend.\n";
        printUsage(std::cerr);
        return false;
      }

      const std::string trackingBackendName = argv[argIndex + 1];
      if (trackingBackendName != "face-pipeline" &&
          trackingBackendName != "synthetic-helper" &&
          trackingBackendName != "synthetic-frame-helper" &&
          trackingBackendName != "mediapipe-face-landmarker") {
        std::cerr << "Unsupported tracking backend: " << trackingBackendName
                  << ". Supported values are 'face-pipeline', "
                     "'synthetic-helper', 'synthetic-frame-helper', and "
                     "'mediapipe-face-landmarker'.\n";
        printUsage(std::cerr);
        return false;
      }

      options.trackingBackendName = trackingBackendName;
      ++argIndex;
      continue;
    }

    if (argument == "--helper-executable") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --helper-executable.\n";
        printUsage(std::cerr);
        return false;
      }

      options.helperExecutablePath = argv[argIndex + 1];
      ++argIndex;
      continue;
    }

    if (argument == "--helper-arg") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --helper-arg.\n";
        printUsage(std::cerr);
        return false;
      }

      options.helperArgs.push_back(argv[argIndex + 1]);
      ++argIndex;
      continue;
    }

    if (argument == "--mediapipe-python") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --mediapipe-python.\n";
        printUsage(std::cerr);
        return false;
      }

      // Presence-aware: an explicitly supplied empty value is stored (and
      // later rejected by createMediaPipeHelperRouteConfig()), never treated
      // as "omitted".
      options.mediapipePythonPath = std::string(argv[argIndex + 1]);
      ++argIndex;
      continue;
    }

    if (argument == "--mediapipe-helper-script") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --mediapipe-helper-script.\n";
        printUsage(std::cerr);
        return false;
      }

      options.mediapipeHelperScriptPath = std::string(argv[argIndex + 1]);
      ++argIndex;
      continue;
    }

    if (argument == "--mediapipe-model-asset") {
      if (argIndex + 1 >= argc) {
        std::cerr << "Missing value for --mediapipe-model-asset.\n";
        printUsage(std::cerr);
        return false;
      }

      options.mediapipeModelAssetPath = std::string(argv[argIndex + 1]);
      ++argIndex;
      continue;
    }

    std::cerr << "Unknown argument: " << argument << "\n";
    printUsage(std::cerr);
    return false;
  }

  // A helper runtime smoke case only has meaning when the explicit synthetic
  // helper runtime smoke is actually invoked via --helper-runtime-smoke PATH.
  // Selecting a case without the path used to be parsed and then silently
  // ignored as the run fell through to the default camera runtime. Make that
  // checker-only assumption explicit and fail closed instead of silently
  // discarding the requested helper runtime state.
  if (options.helperRuntimeSmokeCaseSet &&
      options.helperRuntimeSmokePath.empty()) {
    std::cerr << "--helper-runtime-smoke-case requires --helper-runtime-smoke "
                 "PATH.\n";
    printUsage(std::cerr);
    return false;
  }

  // v0.13.0 synthetic helper backend configuration rules (#533), extended for
  // the opt-in synthetic-frame-helper backend (#534). These fail closed at
  // parse time, before any camera or helper is created.
  const bool syntheticHelperBackend =
      options.trackingBackendName == "synthetic-helper";
  const bool syntheticFrameHelperBackend =
      options.trackingBackendName == "synthetic-frame-helper";
  const bool helperBackendRequiringExecutable =
      syntheticHelperBackend || syntheticFrameHelperBackend;

  if (!options.helperExecutablePath.empty() &&
      !helperBackendRequiringExecutable) {
    std::cerr << "--helper-executable requires --tracking-backend "
                 "synthetic-helper or synthetic-frame-helper.\n";
    printUsage(std::cerr);
    return false;
  }
  if (!options.helperArgs.empty() && !helperBackendRequiringExecutable) {
    std::cerr << "--helper-arg requires --tracking-backend synthetic-helper "
                 "or synthetic-frame-helper.\n";
    printUsage(std::cerr);
    return false;
  }
  if (helperBackendRequiringExecutable &&
      options.helperExecutablePath.empty()) {
    std::cerr << "--tracking-backend " << options.trackingBackendName
              << " requires --helper-executable PATH.\n";
    printUsage(std::cerr);
    return false;
  }
  if (helperBackendRequiringExecutable &&
      !options.helperRuntimeSmokePath.empty()) {
    std::cerr << "--helper-runtime-smoke cannot be combined with "
                 "--tracking-backend "
              << options.trackingBackendName << "; choose one mode.\n";
    printUsage(std::cerr);
    return false;
  }
  // The frame-transport backend additionally requires a real OpenCV camera
  // source: it has nothing to normalize/send otherwise. Checked here, at
  // parse time, so it fails before any helper or camera is created.
  if (syntheticFrameHelperBackend && options.camera.sourceName != "opencv") {
    std::cerr << "--tracking-backend synthetic-frame-helper requires "
                 "--camera-source opencv.\n";
    printUsage(std::cerr);
    return false;
  }

  // v0.13.0 (#572) mediapipe-face-landmarker route: presence/scoping/
  // camera-source rules only. Absolute-path validation, byte bounds,
  // control-byte validation, and HelperSessionConfig construction are the
  // sole responsibility of createMediaPipeHelperRouteConfig() and are never
  // duplicated here.
  const bool mediaPipeHelperRouteBackend =
      options.trackingBackendName == "mediapipe-face-landmarker";
  const int mediaPipeHelperRouteFlagCount =
      (options.mediapipePythonPath.has_value() ? 1 : 0) +
      (options.mediapipeHelperScriptPath.has_value() ? 1 : 0) +
      (options.mediapipeModelAssetPath.has_value() ? 1 : 0);

  if (mediaPipeHelperRouteFlagCount > 0 && !mediaPipeHelperRouteBackend) {
    std::cerr << "--mediapipe-python, --mediapipe-helper-script, and "
                 "--mediapipe-model-asset require --tracking-backend "
                 "mediapipe-face-landmarker.\n";
    printUsage(std::cerr);
    return false;
  }

  if (mediaPipeHelperRouteBackend && mediaPipeHelperRouteFlagCount > 0 &&
      mediaPipeHelperRouteFlagCount < 3) {
    std::cerr << "--tracking-backend mediapipe-face-landmarker requires "
                 "--mediapipe-python, --mediapipe-helper-script, and "
                 "--mediapipe-model-asset together.\n";
    printUsage(std::cerr);
    return false;
  }

  if (mediaPipeHelperRouteBackend && options.camera.sourceName != "opencv") {
    std::cerr << "--tracking-backend mediapipe-face-landmarker requires "
                 "--camera-source opencv.\n";
    printUsage(std::cerr);
    return false;
  }

  // v0.13.0 (#572 review fix): --helper-runtime-smoke is a separate,
  // synthetic-only execution mode (see the helperBackendRequiringExecutable
  // conflict check above). mediapipe-face-landmarker is intentionally never
  // added to helperBackendRequiringExecutable -- it must not require
  // --helper-executable -- so it needs its own independent mutual-exclusion
  // check here: an explicit MediaPipe route selection must never be
  // silently replaced by helper runtime smoke execution.
  if (mediaPipeHelperRouteBackend && !options.helperRuntimeSmokePath.empty()) {
    std::cerr << "--helper-runtime-smoke cannot be combined with "
                 "--tracking-backend mediapipe-face-landmarker; choose one "
                 "mode.\n";
    printUsage(std::cerr);
    return false;
  }

  return true;
}

void paceNextFrame(std::chrono::steady_clock::time_point &nextFrameTime,
                   const lvk::tracker::CameraFrame &cameraFrame) {
  if (cameraFrame.nominalFps <= 0.0) {
    return;
  }

  nextFrameTime +=
      std::chrono::duration_cast<std::chrono::steady_clock::duration>(
          std::chrono::duration<double>(1.0 / cameraFrame.nominalFps));
  std::this_thread::sleep_until(nextFrameTime);
}

// v0.16.0 Phase E / E6-D: contained multi-region execution. Reached only
// with a Contained decision: an eligible host (Windows, experimental
// development) that meets the prerequisite and was admitted by its external
// Job owner. Every requirement is checked before any helper or camera starts.
int runDevMultiRegion(int argc, char *argv[],
                      const lvk::tracker::ContainmentDecision &decision) {
  TrackerOptions options;
  if (!parseTrackerOptions(argc, argv, options)) {
    return 1;
  }
#if LVK_HAS_OPENCV_CAMERA
  const bool routeSupplied =
      options.trackingBackendName == "mediapipe-face-landmarker" &&
      options.camera.sourceName == "opencv" &&
      options.mediapipePythonPath.has_value() &&
      options.mediapipeHelperScriptPath.has_value() &&
      options.mediapipeModelAssetPath.has_value() &&
      options.devPoseHelperScriptPath.has_value() &&
      options.devPoseModelAssetPath.has_value() &&
      !options.printRuntimeCapabilities &&
      options.helperRuntimeSmokePath.empty();
  std::optional<std::string> nativeFnvLibraryPath =
      lvk::tracker::resolveMediaPipeHelperNativeFnvLibraryPath();
  std::optional<lvk::tracker::HelperSessionConfig> faceConfig;
  std::optional<lvk::tracker::HelperSessionConfig> poseConfig;
  if (routeSupplied && nativeFnvLibraryPath.has_value()) {
    lvk::tracker::MediaPipeHelperRouteConfigInput faceInput;
    faceInput.nativeFnvLibraryPath = *nativeFnvLibraryPath;
    faceInput.pythonInterpreterPath = *options.mediapipePythonPath;
    faceInput.helperScriptPath = *options.mediapipeHelperScriptPath;
    faceInput.modelAssetPath = *options.mediapipeModelAssetPath;
    if (auto face =
            lvk::tracker::createMediaPipeHelperRouteConfig(faceInput)) {
      faceConfig = decision.authorizeLaunch(std::move(*face));
    }
    lvk::tracker::MediaPipeHelperRouteConfigInput poseInput;
    poseInput.nativeFnvLibraryPath = *nativeFnvLibraryPath;
    poseInput.pythonInterpreterPath = *options.mediapipePythonPath;
    poseInput.helperScriptPath = *options.devPoseHelperScriptPath;
    poseInput.modelAssetPath = *options.devPoseModelAssetPath;
    poseConfig = lvk::tracker::createMediaPipePoseHelperRouteConfig(poseInput);
  }
  auto cameraSource = routeSupplied
                          ? lvk::tracker::createCameraSource(options.camera)
                          : nullptr;
  if (!faceConfig.has_value() || !poseConfig.has_value() || !cameraSource) {
    std::cerr << "--dev-multi-region requires --tracking-backend "
                 "mediapipe-face-landmarker, --camera-source opencv, valid "
                 "MediaPipe route values, --dev-pose-helper-script, and "
                 "--dev-pose-model-asset.\n";
    return 1;
  }
  lvk::tracker::MediaPipeFaceLandmarkerHelperTrackingBackend face(
      std::move(*faceConfig));
  const std::unique_ptr<lvk::tracker::CoordinatorCaptureSource> capture =
      lvk::tracker::createPreparedCoordinatorCapture(*cameraSource);
  lvk::tracker::MultiRegionCoordinatorInputs inputs;
  inputs.decision = &decision;
  inputs.capture = capture.get();
  inputs.face = &face;
  inputs.faceBackendLabel = options.trackingBackendName;
  inputs.cameraSourceLabel = options.camera.sourceName;
  inputs.poseRouteConfig = std::move(*poseConfig);
  inputs.out = &std::cout;
  inputs.err = &std::cerr;
  lvk::tracker::StderrPoseDiagnosticsSink poseDiagnostics;
  inputs.poseDiagnostics = &poseDiagnostics;
  lvk::tracker::MultiRegionCoordinatorOptions run;
  run.frameCount = options.frameCount;
  run.continuous = options.continuous;
  run.realtime = options.realtime;
  run.stopFlag = &gShouldStop;
  // This route emits MotionFrame v2 for its whole producer session.
  run.outputVersion = lvk::tracker::MotionFrameOutputVersion::V2;
  return lvk::tracker::runMultiRegionCoordinator(inputs, run);
#else
  static_cast<void>(argc);
  static_cast<void>(argv);
  static_cast<void>(decision);
  std::cerr << "--dev-multi-region requires OpenCV camera support, which is "
               "not enabled in this build.\n";
  return 1;
#endif
}

} // namespace

int main(int argc, char *argv[]) {
  std::signal(SIGINT, handleStopSignal);
  std::signal(SIGTERM, handleStopSignal);

  // v0.16.0 Phase E / E6-D activation gate (Phase D-R2 section 3.2, OD-17(b)):
  // a multi-region request is decided before anything else, from the compiled
  // eligibility sets and the OS prerequisite only (no environment, file, or
  // remote input). A refused request writes the single fixed diagnostic and
  // exits 1 here: no option is interpreted further, and no helper, camera, or
  // MotionFrame exists. Without the flag this block is skipped and the
  // existing startup below is unchanged.
  // E6-QW-B4: for an eligible host only, the private admission capability of
  // the external owner is a third mandatory condition, consumed (and its
  // locator removed) before E0d prepares the inner Job
  // (contained_tracker_admission.h).
  if (requestsDevMultiRegion(argc, argv)) {
    std::vector<char *> arguments(argv, argv + argc);
    const lvk::tracker::MultiRegionStartupGate gate =
        lvk::tracker::establishAdmittedMultiRegionDecision(
            lvk::tracker::multiRegionQualificationForHost(), arguments);
    if (!gate.decision.has_value()) {
      std::cerr << lvk::tracker::kContainmentStartupAbortDiagnostic << "\n";
      return lvk::tracker::kContainmentStartupAbortExitCode;
    }
    return runDevMultiRegion(static_cast<int>(arguments.size()),
                             arguments.data(), *gate.decision);
  }

  if (argc == 2 &&
      (std::string(argv[1]) == "--help" || std::string(argv[1]) == "-h")) {
    printUsage(std::cout);
    return 0;
  }

  TrackerOptions options;
  if (!parseTrackerOptions(argc, argv, options)) {
    return 1;
  }

  // v0.13.0 (#572) runtime ordering step 2: create and validate the
  // mediapipe-face-landmarker route's HelperSessionConfig once, through the
  // sole #570 factory, BEFORE the capability-query early return -- so a
  // configured capability query reports configured=true only after this
  // factory actually succeeds, and still never launches Python, imports a
  // package, reads a model, or opens a camera. Only attempted once all three
  // values are present; partial presence was already rejected at parse time.
  const bool mediaPipeHelperRouteBackend =
      options.trackingBackendName == "mediapipe-face-landmarker";
  const bool mediaPipeHelperRouteFlagsFullySupplied =
      options.mediapipePythonPath.has_value() &&
      options.mediapipeHelperScriptPath.has_value() &&
      options.mediapipeModelAssetPath.has_value();
  std::optional<lvk::tracker::HelperSessionConfig> mediaPipeHelperRouteConfig;
  if (mediaPipeHelperRouteBackend && mediaPipeHelperRouteFlagsFullySupplied) {
    // P2-C: the helper's native FNV-1a32 library path is derived by Native
    // Core alone, from its own running executable location (never argv[0],
    // the working directory, PATH, an environment variable, or any CLI/
    // Electron value). This is a path derivation only: the library is not
    // loaded or existence-checked here, so a configured capability query
    // stays side-effect free. An unsupported platform or an underivable
    // location fails the route closed, with a fixed path-free diagnostic,
    // without affecting any other backend.
    std::optional<std::string> nativeFnvLibraryPath =
        lvk::tracker::resolveMediaPipeHelperNativeFnvLibraryPath();
    if (!nativeFnvLibraryPath.has_value()) {
      std::cerr << "--tracking-backend mediapipe-face-landmarker could not "
                   "derive its native checksum library location next to the "
                   "running Native Core executable on this platform.\n";
      return 1;
    }

    lvk::tracker::MediaPipeHelperRouteConfigInput mediaPipeRouteInput;
    mediaPipeRouteInput.nativeFnvLibraryPath =
        std::move(*nativeFnvLibraryPath);
    mediaPipeRouteInput.pythonInterpreterPath =
        std::move(*options.mediapipePythonPath);
    mediaPipeRouteInput.helperScriptPath =
        std::move(*options.mediapipeHelperScriptPath);
    mediaPipeRouteInput.modelAssetPath =
        std::move(*options.mediapipeModelAssetPath);
    mediaPipeHelperRouteConfig =
        lvk::tracker::createMediaPipeHelperRouteConfig(mediaPipeRouteInput);
  }

  // v0.13.0 (#572 review fix): a route selection requires the earlier
  // factory call to have actually succeeded, and this must be enforced
  // BEFORE the capability-query early return below -- otherwise an invalid
  // route-selected capability query (all three flags omitted, or supplied
  // but rejected by the factory) could bypass rejection, print capabilities,
  // and exit 0. This rejects both "all three flags omitted" (never
  // attempted above) and "all three flags supplied but invalid" (attempted
  // and failed) uniformly, with no path echo --
  // createMediaPipeHelperRouteConfig() already never prints the rejected
  // values. Partial presence was already rejected at parse time. A bare
  // capability query (no route selection) is unaffected: this check only
  // fires when mediaPipeHelperRouteBackend is true.
  if (mediaPipeHelperRouteBackend && !mediaPipeHelperRouteConfig.has_value()) {
    std::cerr << "--tracking-backend mediapipe-face-landmarker requires "
                 "valid --mediapipe-python, --mediapipe-helper-script, and "
                 "--mediapipe-model-asset values.\n";
    return 1;
  }

  if (options.printRuntimeCapabilities) {
    printRuntimeCapabilities(
        std::cout, mediaPipeHelperRouteConfig.has_value());
    return 0;
  }

  if (!options.helperRuntimeSmokePath.empty()) {
    return lvk::tracker::runHelperRuntimeSmoke(
        lvk::tracker::HelperRuntimeSmokeOptions{
            options.helperRuntimeSmokePath,
            options.frameCount,
            options.helperRuntimeSmokeCase,
        },
        std::cout,
        std::cerr);
  }

  // v0.13.0 (#572): the mediapipe-face-landmarker route requires OpenCV
  // camera build support (the same requirement as synthetic-frame-helper
  // below), checked only after the capability-query early return above so a
  // configured capability query still succeeds even when this build lacks
  // OpenCV camera support.
  if (mediaPipeHelperRouteBackend && !LVK_HAS_OPENCV_CAMERA) {
    std::cerr << "The mediapipe-face-landmarker backend requires OpenCV "
                 "camera support, which is not enabled in this build. "
                 "Install OpenCV development packages (core + videoio) and "
                 "reconfigure, or use --tracking-backend face-pipeline "
                 "(default) or synthetic-helper instead.\n";
    return 1;
  }

  // v0.13.0 (#534): the frame-transport backend requires OpenCV camera
  // support at compile time. Checked here, before any helper or camera is
  // created, so an unavailable/misconfigured selection fails closed.
  if (options.trackingBackendName == "synthetic-frame-helper" &&
      !LVK_HAS_OPENCV_CAMERA) {
    std::cerr << "The synthetic-frame-helper backend requires OpenCV camera "
                 "support, which is not enabled in this build. Install "
                 "OpenCV development packages (core + videoio) and "
                 "reconfigure, or use --tracking-backend face-pipeline "
                 "(default) or synthetic-helper instead.\n";
    return 1;
  }

  auto cameraSource = lvk::tracker::createCameraSource(options.camera);
  if (!cameraSource) {
    if (options.camera.sourceName == "opencv" && !LVK_HAS_OPENCV_CAMERA) {
      std::cerr << "OpenCV camera source is not enabled in this build. "
                   "Install OpenCV development packages and reconfigure.\n";
    } else {
      std::cerr << "Unsupported camera source: " << options.camera.sourceName
                << ". Supported values are 'dummy' and 'opencv'.\n";
    }
    return 1;
  }

  std::unique_ptr<lvk::tracker::FaceDetector> faceDetector;
  if (options.faceDetectorName == "noop") {
    faceDetector = std::make_unique<lvk::tracker::NoopFaceDetector>();
  } else if (options.faceDetectorName == "opencv") {
#if LVK_HAS_OPENCV_FACE_DETECTOR
    if (options.faceCascadePath.empty()) {
      std::cerr << "--face-detector opencv requires --face-cascade PATH.\n";
      return 1;
    }

    auto openCvFaceDetector =
        std::make_unique<lvk::tracker::OpenCvFaceDetector>(
            options.faceCascadePath);
    if (!openCvFaceDetector->isReady()) {
      std::cerr << "Failed to load OpenCV face cascade: "
                << options.faceCascadePath << "\n";
      return 1;
    }

    faceDetector = std::move(openCvFaceDetector);
#else
    std::cerr << "OpenCV face detector is not enabled in this build. "
                 "Install OpenCV development packages with imgproc/objdetect "
                 "support and reconfigure.\n";
    return 1;
#endif
  }

  lvk::tracker::NoopFramePreprocessor framePreprocessor;
#if LVK_HAS_OPENCV_CAMERA
  // v0.16.0 Phase E / E1: the frame-helper routes take the capture-owned
  // immutable BGR24 preparation path instead of the legacy shallow-alias
  // preprocessor. Selected only by the existing --tracking-backend value;
  // every other route keeps NoopFramePreprocessor unchanged.
  const bool frameHelperRoute =
      options.trackingBackendName == "synthetic-frame-helper" ||
      options.trackingBackendName == "mediapipe-face-landmarker";
  lvk::tracker::CapturedFramePreparer capturedFramePreparer;
#endif
  lvk::tracker::DummyMotionTracker motionTracker;
  std::unique_ptr<lvk::tracker::TrackingBackend> trackingBackend;
  if (options.trackingBackendName == "synthetic-helper") {
    lvk::tracker::HelperSessionConfig helperConfig;
    helperConfig.executablePath = options.helperExecutablePath;
    helperConfig.extraArgs = options.helperArgs;
    trackingBackend =
        std::make_unique<lvk::tracker::SyntheticHelperTrackingBackend>(
            std::move(helperConfig));
  } else if (options.trackingBackendName == "synthetic-frame-helper") {
#if LVK_HAS_OPENCV_CAMERA
    lvk::tracker::HelperSessionConfig helperConfig;
    helperConfig.executablePath = options.helperExecutablePath;
    helperConfig.extraArgs = options.helperArgs;
    helperConfig.enableFrameTransport = true;
    trackingBackend =
        std::make_unique<lvk::tracker::SyntheticFrameHelperTrackingBackend>(
            std::move(helperConfig));
#else
    // Unreachable: the earlier availability check above returns 1 before
    // this point whenever LVK_HAS_OPENCV_CAMERA is 0.
    trackingBackend =
        std::make_unique<lvk::tracker::FaceTrackingPipelineBackend>(
            *faceDetector, motionTracker, options.faceDetectorName);
#endif
  } else if (options.trackingBackendName == "mediapipe-face-landmarker") {
#if LVK_HAS_OPENCV_CAMERA
    trackingBackend =
        std::make_unique<lvk::tracker::MediaPipeFaceLandmarkerHelperTrackingBackend>(
            std::move(*mediaPipeHelperRouteConfig));
#else
    // Unreachable: the earlier availability check above returns 1 before
    // this point whenever LVK_HAS_OPENCV_CAMERA is 0.
    trackingBackend =
        std::make_unique<lvk::tracker::FaceTrackingPipelineBackend>(
            *faceDetector, motionTracker, options.faceDetectorName);
#endif
  } else {
    trackingBackend =
        std::make_unique<lvk::tracker::FaceTrackingPipelineBackend>(
            *faceDetector, motionTracker, options.faceDetectorName);
  }

  // Start the backend BEFORE opening the camera so a fallible helper launch or
  // ready-handshake failure fails closed before any camera is opened and before
  // any MotionFrame is emitted. The default face-pipeline backend start() is
  // trivial. Only a generic, path-free diagnostic is surfaced.
  if (!trackingBackend->start()) {
    std::cerr << "Failed to start tracking backend: "
              << options.trackingBackendName << ".\n";
    return 1;
  }

  if (!cameraSource->start()) {
    std::cerr << "Failed to start local camera source: "
              << options.camera.sourceName << ".\n";
    trackingBackend->stop();
    return 1;
  }

  if (options.logCameraStatus) {
    writeCameraStatus(std::cerr, "startup", cameraSource->diagnostics());
  }

  if (options.logFaceStatus) {
    writeFaceStatus(
        std::cerr, "startup", trackingBackend->lastDetectionDiagnostics());
  }

  auto nextFrameTime = std::chrono::steady_clock::now();
  const auto startedAt = std::chrono::steady_clock::now();

  for (long long frameIndex = 0;
       gShouldStop == 0 &&
       (options.continuous || frameIndex < options.frameCount);
       ++frameIndex) {
    lvk::tracker::CameraFrame cameraFrame{};
    const auto captureStartedAt = std::chrono::steady_clock::now();
    if (!cameraSource->nextFrame(cameraFrame)) {
      std::cerr << "Local camera source stopped before all frames were "
                   "emitted.\n";
      if (options.logCameraStatus) {
        writeCameraStatus(
            std::cerr, "capture-failure", cameraSource->diagnostics());
      }
      cameraSource->stop();
      trackingBackend->stop();
      return 1;
    }
    // Also the private capture-read completion time of this frame (E1).
    const auto captureStoppedAt = std::chrono::steady_clock::now();

    const auto preprocessStartedAt = std::chrono::steady_clock::now();
#if LVK_HAS_OPENCV_CAMERA
    // E1: on the frame-helper routes, prepare() issues this read's capture
    // identity, normalizes once into an immutable frame, and releases
    // cameraFrame.image before publication. preprocessedFrame (and its
    // FrameRef) is local to this iteration, so it is released before the
    // next nextFrame() and on every exit path.
    const auto preprocessedFrame =
        frameHelperRoute
            ? capturedFramePreparer.prepare(cameraFrame, captureStoppedAt)
            : framePreprocessor.process(cameraFrame);
#else
    const auto preprocessedFrame = framePreprocessor.process(cameraFrame);
#endif
    const auto preprocessStoppedAt = std::chrono::steady_clock::now();

    const auto trackingStartedAt = std::chrono::steady_clock::now();
    const auto trackingSample = trackingBackend->track(preprocessedFrame);
    const auto trackingStoppedAt = std::chrono::steady_clock::now();

    const auto writeStartedAt = std::chrono::steady_clock::now();
    lvk::tracker::writeMotionFrameJson(std::cout, trackingSample);
    // Every complete MotionFrame line must reach a pipe consumer promptly on
    // its own, independent of --realtime: --realtime only governs frame
    // pacing (paceNextFrame below), not stdout visibility. Without an
    // unconditional flush here, stdout is left to ordinary block buffering
    // when redirected to a pipe, so a full MotionFrame line can sit unseen
    // for many frames until the buffer fills or the process exits (#584).
    std::cout.flush();
    const auto writeStoppedAt = std::chrono::steady_clock::now();

    const auto frameStoppedAt = writeStoppedAt;
    const auto cameraDiagnostics = cameraSource->diagnostics();
    const PipelineTimingDiagnostics pipelineDiagnostics{
        cameraDiagnostics.emittedFrameCount,
        elapsedMilliseconds(captureStartedAt, captureStoppedAt),
        elapsedMilliseconds(preprocessStartedAt, preprocessStoppedAt),
        elapsedMilliseconds(trackingStartedAt, trackingStoppedAt),
        elapsedMilliseconds(writeStartedAt, writeStoppedAt),
        elapsedMilliseconds(captureStartedAt, frameStoppedAt)};

    if (options.logPipelineStatus &&
        pipelineDiagnostics.emittedFrameCount %
                options.pipelineStatusInterval ==
            0) {
      writePipelineStatus(std::cerr, "periodic", pipelineDiagnostics);
    }

    if (options.logFaceStatus &&
        cameraDiagnostics.emittedFrameCount % options.faceStatusInterval == 0) {
      writeFaceStatus(
          std::cerr, "periodic",
          trackingBackend->lastDetectionDiagnostics());
    }

    if (options.logCameraStatus && options.cameraStatusInterval > 0 &&
        cameraDiagnostics.emittedFrameCount % options.cameraStatusInterval ==
            0) {
      writeCameraStatus(
          std::cerr, "periodic", cameraDiagnostics);
    }

    if (options.realtime) {
      if (options.continuous || frameIndex + 1 < options.frameCount) {
        paceNextFrame(nextFrameTime, cameraFrame);
      }
    }
  }

  const auto stoppedAt = std::chrono::steady_clock::now();
  cameraSource->stop();
  trackingBackend->stop();

  if (options.logCameraStatus) {
    const auto diagnostics = cameraSource->diagnostics();
    const double elapsedSeconds =
        std::chrono::duration<double>(stoppedAt - startedAt).count();
    const double effectiveFps = elapsedSeconds > 0.0
                                    ? static_cast<double>(
                                          diagnostics.emittedFrameCount) /
                                          elapsedSeconds
                                    : 0.0;
    writeCameraStatus(std::cerr, "shutdown", diagnostics, effectiveFps);
  }

  return 0;
}
