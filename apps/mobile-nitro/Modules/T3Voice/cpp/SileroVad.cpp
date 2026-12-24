#include "SileroVad.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <stdexcept>
#include <string>
#include <string_view>
#include <unordered_map>

namespace margelo::nitro::app::t3voice {

namespace {

constexpr size_t kStftWindow = 256;
constexpr size_t kStftHop = 128;
constexpr size_t kStftBins = 129;
constexpr size_t kStftPadding = 64;
constexpr size_t kConvKernel = 3;

[[noreturn]] void unsupportedModel() {
  throw std::runtime_error("This speech detection model is not supported.");
}

/** Reads the protobuf wire format that ONNX files use. */
class ProtoReader final {
public:
  struct Field {
    uint32_t number;
    uint64_t varint;
    std::string_view bytes;
  };

  explicit ProtoReader(std::string_view data) : _data(data) {}

  bool next(Field& field) {
    if (_offset >= _data.size()) return false;
    const uint64_t tag = readVarint();
    field = {static_cast<uint32_t>(tag >> 3), 0, {}};
    switch (tag & 7) {
      case 0:
        field.varint = readVarint();
        return true;
      case 1:
        field.bytes = take(8);
        return true;
      case 2:
        field.bytes = take(readVarint());
        return true;
      case 5:
        field.bytes = take(4);
        return true;
      default:
        unsupportedModel();
    }
  }

private:
  uint64_t readVarint() {
    uint64_t value = 0;
    for (int shift = 0; shift < 64; shift += 7) {
      if (_offset >= _data.size()) unsupportedModel();
      const auto byte = static_cast<uint8_t>(_data[_offset++]);
      value |= static_cast<uint64_t>(byte & 0x7f) << shift;
      if ((byte & 0x80) == 0) return value;
    }
    unsupportedModel();
  }

  std::string_view take(uint64_t length) {
    if (length > _data.size() - _offset) unsupportedModel();
    const auto bytes = _data.substr(_offset, length);
    _offset += length;
    return bytes;
  }

  std::string_view _data;
  size_t _offset = 0;
};

/** The raw float tensors of one ONNX graph and the tensors its LSTM reads. */
struct Graph {
  std::unordered_map<std::string_view, std::string_view> tensors;
  std::vector<std::string_view> lstmInputs;

  std::string_view findSuffix(std::string_view suffix) const {
    for (const auto& [name, data] : tensors) {
      if (name.ends_with(suffix)) return data;
    }
    return {};
  }
};

std::vector<float> floats(std::string_view data, size_t count) {
  if (data.size() != count * sizeof(float)) unsupportedModel();
  std::vector<float> values(count);
  std::memcpy(values.data(), data.data(), data.size());
  return values;
}

void readGraphs(std::string_view data, std::vector<Graph>& graphs) {
  Graph graph;
  ProtoReader reader(data);
  ProtoReader::Field field;
  while (reader.next(field)) {
    if (field.number == 5) { // GraphProto.initializer
      std::string_view name;
      std::string_view raw;
      ProtoReader tensor(field.bytes);
      ProtoReader::Field entry;
      while (tensor.next(entry)) {
        if (entry.number == 8) name = entry.bytes; // TensorProto.name
        if (entry.number == 9) raw = entry.bytes; // TensorProto.raw_data
      }
      if (!raw.empty()) graph.tensors.emplace(name, raw);
    } else if (field.number == 1) { // GraphProto.node
      std::vector<std::string_view> inputs;
      std::string_view operation;
      ProtoReader node(field.bytes);
      ProtoReader::Field entry;
      while (node.next(entry)) {
        if (entry.number == 1) inputs.push_back(entry.bytes); // NodeProto.input
        if (entry.number == 4) operation = entry.bytes; // NodeProto.op_type
        if (entry.number != 5) continue; // NodeProto.attribute
        ProtoReader attribute(entry.bytes);
        ProtoReader::Field value;
        while (attribute.next(value)) {
          if (value.number == 6) readGraphs(value.bytes, graphs); // AttributeProto.g
        }
      }
      if (operation == "LSTM") graph.lstmInputs = std::move(inputs);
    }
  }
  graphs.push_back(std::move(graph));
}

/** Eight running sums let the compiler use vector instructions without reordering float math. */
float dot(const float* a, const float* b, size_t count) {
  std::array<float, 8> sums{};
  size_t index = 0;
  for (; index + 8 <= count; index += 8) {
    for (size_t lane = 0; lane < 8; lane++) sums[lane] += a[index + lane] * b[index + lane];
  }
  float total = 0;
  for (const float sum : sums) total += sum;
  for (; index < count; index++) total += a[index] * b[index];
  return total;
}

float sigmoid(float value) {
  return 1.0F / (1.0F + std::exp(-value));
}

} // namespace

SileroVad::SileroVad(const uint8_t* model, size_t size) {
  std::vector<Graph> graphs;
  ProtoReader reader({reinterpret_cast<const char*>(model), size});
  ProtoReader::Field field;
  while (reader.next(field)) {
    if (field.number == 7) readGraphs(field.bytes, graphs); // ModelProto.graph
  }
  // The file holds one branch per sample rate; the 16 kHz one has the 256-sample window.
  constexpr size_t basisSize = 2 * kStftBins * kStftWindow;
  const auto graph = std::find_if(graphs.begin(), graphs.end(), [](const Graph& candidate) {
    return candidate.findSuffix("stft.forward_basis_buffer").size() == basisSize * sizeof(float);
  });
  if (graph == graphs.end() || graph->lstmInputs.size() < 4) unsupportedModel();

  _stftBasis = floats(graph->findSuffix("stft.forward_basis_buffer"), basisSize);
  constexpr std::array<std::array<size_t, 3>, 4> layers{
      {{kStftBins, 128, 1}, {128, 64, 2}, {64, 64, 2}, {64, 128, 1}}};
  for (size_t index = 0; index < layers.size(); index++) {
    const auto [inputs, outputs, stride] = layers[index];
    const auto name = "encoder." + std::to_string(index) + ".reparam_conv.";
    _encoder[index] = {
        floats(graph->findSuffix(name + "weight"), outputs * inputs * kConvKernel),
        floats(graph->findSuffix(name + "bias"), outputs), inputs, outputs, stride};
  }
  const auto lstmTensor = [&](size_t index, size_t count) {
    const auto found = graph->tensors.find(graph->lstmInputs[index]);
    if (found == graph->tensors.end()) unsupportedModel();
    return floats(found->second, count);
  };
  _lstmInputWeight = lstmTensor(1, 4 * kHidden * kHidden);
  _lstmStateWeight = lstmTensor(2, 4 * kHidden * kHidden);
  _lstmBias = lstmTensor(3, 8 * kHidden);
  _outputWeight = floats(graph->findSuffix("decoder.decoder.2.weight"), kHidden);
  _outputBias = floats(graph->findSuffix("decoder.decoder.2.bias"), 1)[0];
}

/** `input` holds one row of channels per time step, and so does the result. */
std::vector<float> SileroVad::convolve(const Conv& conv, const std::vector<float>& input) {
  const size_t steps = input.size() / conv.inputs;
  const size_t outputSteps = (steps - 1) / conv.stride + 1;
  std::vector<float> output(outputSteps * conv.outputs);
  std::vector<float> window(conv.inputs * kConvKernel);
  for (size_t step = 0; step < outputSteps; step++) {
    const size_t center = step * conv.stride;
    for (size_t offset = 0; offset < kConvKernel; offset++) {
      const size_t position = center + offset;
      const bool padded = position < 1 || position > steps;
      for (size_t channel = 0; channel < conv.inputs; channel++) {
        window[channel * kConvKernel + offset] =
            padded ? 0.0F : input[(position - 1) * conv.inputs + channel];
      }
    }
    for (size_t channel = 0; channel < conv.outputs; channel++) {
      const float* weight = conv.weight.data() + channel * window.size();
      output[step * conv.outputs + channel] =
          std::max(0.0F, dot(weight, window.data(), window.size()) + conv.bias[channel]);
    }
  }
  return output;
}

float SileroVad::score(const float* samples) {
  std::array<float, kContextSamples + kFrameSamples + kStftPadding> audio;
  auto end = std::copy(_context.begin(), _context.end(), audio.begin());
  end = std::copy_n(samples, kFrameSamples, end);
  for (size_t index = 0; index < kStftPadding; index++) end[index] = end[-2 - static_cast<ptrdiff_t>(index)];
  std::copy_n(samples + kFrameSamples - kContextSamples, kContextSamples, _context.begin());

  constexpr size_t steps = (audio.size() - kStftWindow) / kStftHop + 1;
  std::vector<float> values(steps * kStftBins);
  for (size_t step = 0; step < steps; step++) {
    const float* window = audio.data() + step * kStftHop;
    for (size_t bin = 0; bin < kStftBins; bin++) {
      const float real = dot(_stftBasis.data() + bin * kStftWindow, window, kStftWindow);
      const float imaginary =
          dot(_stftBasis.data() + (kStftBins + bin) * kStftWindow, window, kStftWindow);
      values[step * kStftBins + bin] = std::sqrt(real * real + imaginary * imaginary);
    }
  }
  for (const auto& layer : _encoder) values = convolve(layer, values);

  // ONNX orders the LSTM gates as input, output, forget and cell.
  std::array<float, 4 * kHidden> gates;
  for (size_t row = 0; row < gates.size(); row++) {
    gates[row] = dot(_lstmInputWeight.data() + row * kHidden, values.data(), kHidden) +
                 dot(_lstmStateWeight.data() + row * kHidden, _hidden.data(), kHidden) +
                 _lstmBias[row] + _lstmBias[gates.size() + row];
  }
  float logit = _outputBias;
  for (size_t unit = 0; unit < kHidden; unit++) {
    const float input = sigmoid(gates[unit]);
    const float output = sigmoid(gates[kHidden + unit]);
    const float forget = sigmoid(gates[2 * kHidden + unit]);
    const float candidate = std::tanh(gates[3 * kHidden + unit]);
    _cell[unit] = forget * _cell[unit] + input * candidate;
    _hidden[unit] = output * std::tanh(_cell[unit]);
    logit += _outputWeight[unit] * std::max(0.0F, _hidden[unit]);
  }
  return sigmoid(logit);
}

void SileroVad::reset() {
  _context.fill(0);
  _hidden.fill(0);
  _cell.fill(0);
}

} // namespace margelo::nitro::app::t3voice
