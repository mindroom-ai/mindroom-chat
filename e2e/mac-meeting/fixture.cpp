#include <aspl/Driver.hpp>
#include <CoreAudio/AudioServerPlugIn.h>
#include <algorithm>
#include <array>
#include <cmath>

namespace {
constexpr UInt32 micRate = 48000;

class Microphone final : public aspl::Device {
public:
    using Device::Device;
    UInt32 GetTransportType() const override { return kAudioDeviceTransportTypeUSB; }
};

class Tone final : public aspl::IORequestHandler {
public:
    Tone() {
        for (std::size_t i = 0; i < micRate * 9 / 10; ++i) {
            samples[i] = 0.25f * std::sin(2 * M_PI * 740 * i / micRate);
        }
    }

    void OnReadClientInput(const std::shared_ptr<aspl::Client>&, const std::shared_ptr<aspl::Stream>&,
                           Float64, Float64 timestamp, void* bytes, UInt32 byteCount) override {
        auto frame = static_cast<std::size_t>(std::max(0.0, timestamp)) % samples.size();
        auto dest = static_cast<Float32*>(bytes);
        for (std::size_t i = 0; i < byteCount / sizeof(Float32); ++i) {
            dest[i] = samples[frame];
            if (++frame == samples.size()) frame = 0;
        }
    }

private:
    std::array<Float32, micRate * 2> samples{};
};

std::shared_ptr<aspl::Driver> makeDriver() {
    auto context = std::make_shared<aspl::Context>();
    aspl::DeviceParameters input;
    input.Name = "Test Microphone";
    input.DeviceUID = "org.example.meeting-check.mic";
    input.SampleRate = micRate;
    input.ChannelCount = 1;
    auto mic = std::make_shared<Microphone>(context, input);
    aspl::StreamParameters params;
    params.Direction = aspl::Direction::Input;
    params.Format.mSampleRate = micRate;
    params.Format.mChannelsPerFrame = 1;
    params.Format.mFormatFlags = kAudioFormatFlagsNativeFloatPacked;
    params.Format.mBitsPerChannel = 32;
    params.Format.mBytesPerFrame = params.Format.mBytesPerPacket = sizeof(Float32);
    mic->AddStreamWithControlsAsync(params);
    mic->SetIOHandler(std::make_shared<Tone>());

    aspl::DeviceParameters output;
    output.Name = "Test Speaker";
    output.DeviceUID = "org.example.meeting-check.speaker";
    output.SampleRate = 44100;
    auto speaker = std::make_shared<aspl::Device>(context, output);
    speaker->AddStreamWithControlsAsync(aspl::Direction::Output);

    auto plugin = std::make_shared<aspl::Plugin>(context);
    plugin->AddDevice(mic);
    plugin->AddDevice(speaker);
    return std::make_shared<aspl::Driver>(context, plugin);
}
}

extern "C" void* MeetingFixtureFactory(CFAllocatorRef, CFUUIDRef type) {
    if (!CFEqual(type, kAudioServerPlugInTypeUUID)) return nullptr;
    static auto driver = makeDriver();
    return driver->GetReference();
}
