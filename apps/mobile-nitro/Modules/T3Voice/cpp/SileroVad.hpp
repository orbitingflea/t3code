#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <vector>

namespace margelo::nitro::app::t3voice {

/**
 * Runs Silero VAD v5 at 16 kHz, with the weights read from its ONNX file. The network is small
 * enough that a general ONNX runtime would add far more to the app than it saves here.
 */
class SileroVad final {
public:
  static constexpr size_t kFrameSamples = 512;

  /** Throws std::runtime_error when `model` is not a Silero VAD this code can run. */
  SileroVad(const uint8_t* model, size_t size);

  /** Speech probability of the next `kFrameSamples` samples. */
  float score(const float* samples);
  /** Forgets the audio heard so far. */
  void reset();

private:
  static constexpr size_t kContextSamples = 64;
  static constexpr size_t kHidden = 128;

  struct Conv {
    std::vector<float> weight;
    std::vector<float> bias;
    size_t inputs;
    size_t outputs;
    size_t stride;
  };

  static std::vector<float> convolve(const Conv& conv, const std::vector<float>& input);

  std::vector<float> _stftBasis;
  std::array<Conv, 4> _encoder;
  std::vector<float> _lstmInputWeight;
  std::vector<float> _lstmStateWeight;
  std::vector<float> _lstmBias;
  std::vector<float> _outputWeight;
  float _outputBias = 0;

  std::array<float, kContextSamples> _context{};
  std::array<float, kHidden> _hidden{};
  std::array<float, kHidden> _cell{};
};

} // namespace margelo::nitro::app::t3voice
