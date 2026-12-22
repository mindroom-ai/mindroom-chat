#include <aspl/Driver.hpp>
#include <CoreAudio/AudioServerPlugIn.h>
#include <algorithm>
#include <cmath>
#include <fstream>
#include <os/log.h>

namespace {
constexpr auto sampleRate = FIXTURE_SAMPLE_RATE;
constexpr auto bundleID = "chat.mindroom.fixture-audio";

class Microphone final : public aspl::Device {
public:
    using Device::Device;
    UInt32 GetTransportType() const override { return kAudioDeviceTransportTypeUSB; }
};

class Playback final : public aspl::ControlRequestHandler, public aspl::IORequestHandler {
public:
    OSStatus OnStartIO() override {
        auto bundle = CFBundleGetBundleWithIdentifier(CFSTR("chat.mindroom.fixture-audio"));
        auto url = bundle ? CFBundleCopyResourceURL(bundle, CFSTR("mic"), CFSTR("wav"), nullptr) : nullptr;
        UInt8 path[1024];
        const bool found = url && CFURLGetFileSystemRepresentation(url, true, path, sizeof(path));
        if (url) CFRelease(url);
        if (found) {
            // Python wave writes this fixture as a fixed 44-byte PCM header plus mono int16 frames.
            std::ifstream wav(reinterpret_cast<const char*>(path), std::ios::binary | std::ios::ate);
            if (wav && wav.tellg() > 44) {
                samples.resize((static_cast<std::size_t>(wav.tellg()) - 44) / sizeof(SInt16));
                wav.seekg(44);
                if (wav.read(reinterpret_cast<char*>(samples.data()), samples.size() * sizeof(SInt16))) {
                    os_log(OS_LOG_DEFAULT, "MindRoom fixture microphone ready: %zu samples", samples.size());
                    return noErr;
                }
            }
        }
        os_log_error(OS_LOG_DEFAULT, "MindRoom fixture could not read its bundled mic.wav");
        return kAudioHardwareUnspecifiedError;
    }

    void OnReadClientInput(const std::shared_ptr<aspl::Client>&, const std::shared_ptr<aspl::Stream>&,
                           Float64, Float64 timestamp, void* bytes, UInt32 byteCount) override {
        auto frame = static_cast<std::size_t>(std::max(0.0, timestamp)) % samples.size();
        auto dest = static_cast<SInt16*>(bytes);
        for (std::size_t i = 0; i < byteCount / sizeof(SInt16); ++i) {
            dest[i] = samples[frame];
            if (++frame == samples.size()) frame = 0;
        }
    }

private:
    std::vector<SInt16> samples;
};

// Witness the actual output samples independently of the recorder's process tap.
class SpeakerProbe final : public aspl::IORequestHandler {
public:
    explicit SpeakerProbe(UInt32 rate) : rate(rate) {}

    void OnWriteMixedOutput(const std::shared_ptr<aspl::Stream>&, Float64, Float64 timestamp,
                            const void* bytes, UInt32 byteCount) override {
        ++calls;
        const auto samples = static_cast<const SInt16*>(bytes);
        const auto count = byteCount / sizeof(SInt16);
        if (bytes && count && std::any_of(samples, samples + count, [](SInt16 sample) { return std::abs(int(sample)) > 16; })) {
            ++audible;
        }
        const auto second = static_cast<UInt64>(std::max(0.0, timestamp) / rate);
        if (second != lastSecond) {
            os_log(OS_LOG_DEFAULT, "MindRoom fixture speaker rate=%u callbacks=%u audible=%u", rate, calls, audible);
            lastSecond = second;
            calls = audible = 0;
        }
    }

private:
    const UInt32 rate;
    UInt64 lastSecond = 0;
    UInt32 calls = 0, audible = 0;
};

std::shared_ptr<aspl::Driver> makeDriver() {
    auto context = std::make_shared<aspl::Context>();
    aspl::DeviceParameters input;
    input.Name = "Test Microphone";
    input.DeviceUID = std::string(bundleID) + ".mic";
    input.SampleRate = sampleRate;
    input.ChannelCount = 1;
    auto mic = std::make_shared<Microphone>(context, input);
    mic->AddStreamWithControlsAsync(aspl::Direction::Input);
    auto playback = std::make_shared<Playback>();
    mic->SetControlHandler(playback);
    mic->SetIOHandler(playback);

    auto plugin = std::make_shared<aspl::Plugin>(context);
    plugin->AddDevice(mic);
    for (UInt32 rate : {44100, 48000}) {
        aspl::DeviceParameters output;
        output.Name = rate == 44100 ? "Test Speaker" : "Test Speaker 48";
        output.DeviceUID = std::string(bundleID) + ".speaker." + std::to_string(rate);
        output.SampleRate = rate;
        auto speaker = std::make_shared<aspl::Device>(context, output);
        speaker->AddStreamWithControlsAsync(aspl::Direction::Output);
        speaker->SetIOHandler(std::make_shared<SpeakerProbe>(rate));
        plugin->AddDevice(speaker);
    }
    return std::make_shared<aspl::Driver>(context, plugin);
}
}

extern "C" void* MeetingFixtureFactory(CFAllocatorRef, CFUUIDRef type) {
    if (!CFEqual(type, kAudioServerPlugInTypeUUID)) return nullptr;
    static auto driver = makeDriver();
    return driver->GetReference();
}
