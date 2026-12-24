#pragma once

#include <T3Voice/HybridT3SpeechDetectorSpec.hpp>

#include "SileroVad.hpp"

namespace margelo::nitro::app::t3voice {

class HybridT3SpeechDetector : public HybridT3SpeechDetectorSpec {
public:
  explicit HybridT3SpeechDetector(const ArrayBuffer& model) : _vad(model.data(), model.size()) {}

  double score(const ArrayBuffer& samples) override {
    if (samples.size() != SileroVad::kFrameSamples * sizeof(float)) {
      throw std::invalid_argument("Speech detection needs 512 samples at a time.");
    }
    return _vad.score(reinterpret_cast<const float*>(samples.data()));
  }

  void reset() override {
    _vad.reset();
  }

private:
  SileroVad _vad;
};

} // namespace margelo::nitro::app::t3voice
