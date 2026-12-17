#include "motion_frame_writer.h"

#include <algorithm>
#include <cmath>
#include <iomanip>
#include <limits>

namespace lvk::tracker {
namespace {

const char *trackingStatusToString(TrackingStatus status) {
  switch (status) {
  case TrackingStatus::NotStarted:
    return "not_started";
  case TrackingStatus::Tracking:
    return "tracking";
  case TrackingStatus::Lost:
    return "lost";
  }

  return "lost";
}

double clampConfidence(double confidence) {
  if (!std::isfinite(confidence)) {
    return 0.0;
  }

  return std::clamp(confidence, 0.0, 1.0);
}

// The complete frame except its final closing brace, shared by v1 and v2 so the
// Face fields cannot diverge.
void writeFaceFields(std::ostream &output, int schemaVersion,
                     const TrackingSample &sample) {
  const double confidence = clampConfidence(sample.confidence);

  output << std::fixed << std::setprecision(6);
  output << "{"
         << "\"schemaVersion\":" << schemaVersion << ","
         << "\"timestampMs\":" << sample.timestampMs << ","
         << "\"source\":\"native\","
         << "\"tracking\":{\"status\":\""
         << trackingStatusToString(sample.status) << "\",\"confidence\":"
         << confidence << "},"
         << "\"face\":{"
         << "\"position\":{"
         << "\"x\":" << sample.facePosition.x << ","
         << "\"y\":" << sample.facePosition.y << ","
         << "\"z\":" << sample.facePosition.z << "},"
         << "\"rotation\":{"
         << "\"pitch\":" << sample.faceRotation.pitch << ","
         << "\"yaw\":" << sample.faceRotation.yaw << ","
         << "\"roll\":" << sample.faceRotation.roll << "}},"
         << "\"eyes\":{"
         << "\"leftOpen\":" << sample.leftEyeOpen << ","
         << "\"rightOpen\":" << sample.rightEyeOpen << ","
         << "\"gaze\":{"
         << "\"x\":" << sample.gaze.x << ","
         << "\"y\":" << sample.gaze.y << "}},"
         << "\"mouth\":{"
         << "\"open\":" << sample.mouthOpen << ","
         << "\"smile\":" << sample.mouthSmile << "}";
}

const char *upperBodyStateToString(PublicUpperBodyState state) {
  switch (state) {
  case PublicUpperBodyState::Observed:
    return "observed";
  case PublicUpperBodyState::Partial:
    return "partial";
  case PublicUpperBodyState::NoDetection:
    return "no_detection";
  case PublicUpperBodyState::Unobserved:
    return "unobserved";
  case PublicUpperBodyState::Unavailable:
    return "unavailable";
  case PublicUpperBodyState::Failed:
    return "failed";
  }

  return "unavailable";
}

constexpr std::array<const char *, kPublicUpperBodyPartCount>
    kUpperBodyPartNames{"shoulderLine", "leftUpperArm", "leftForearm",
                        "rightUpperArm", "rightForearm"};

} // namespace

void writeMotionFrameJson(std::ostream &output, const TrackingSample &sample) {
  writeFaceFields(output, 1, sample);
  output << "}\n";
}

void writeMotionFrameV2Json(std::ostream &output, const TrackingSample &sample,
                            const PublicUpperBody &upperBody) {
  writeFaceFields(output, 2, sample);
  output << ",\"upperBody\":{\"state\":\""
         << upperBodyStateToString(upperBody.state) << "\"";

  const bool hasParts = upperBody.state == PublicUpperBodyState::Observed ||
                        upperBody.state == PublicUpperBodyState::Partial;
  if (hasParts || upperBody.state == PublicUpperBodyState::NoDetection) {
    output << ",\"observationId\":" << upperBody.observationId
           << ",\"ageMs\":" << upperBody.ageMs;
  }
  if (hasParts) {
    output << std::defaultfloat
           << std::setprecision(std::numeric_limits<double>::max_digits10)
           << ",\"parts\":{";
    const char *separator = "";
    for (std::size_t i = 0; i < kPublicUpperBodyPartCount; ++i) {
      const std::optional<Vector3> &part = upperBody.parts[i];
      if (!part.has_value()) {
        continue;
      }
      output << separator << "\"" << kUpperBodyPartNames[i] << "\":{"
             << "\"x\":" << part->x << ",\"y\":" << part->y
             << ",\"z\":" << part->z << "}";
      separator = ",";
    }
    output << "}";
  }
  output << "}}\n";
}

} // namespace lvk::tracker
