#include <aspl/Driver.hpp>
#include <CoreAudio/AudioServerPlugIn.h>
#include <algorithm>
#include <atomic>
#include <cmath>
#include <fstream>
#include <os/log.h>

namespace {
constexpr auto sampleRate = FIXTURE_SAMPLE_RATE;
constexpr auto bundleID = "chat.mindroom.fixture-audio";

#if FIXTURE_MIC_RATE_SWITCH
class RateStream final : public aspl::Stream {
public:
    RateStream(const std::shared_ptr<aspl::Context>& context, const std::shared_ptr<aspl::Device>& device,
               const aspl::StreamParameters& params, const std::shared_ptr<std::atomic<double>>& rate)
        : aspl::Stream(context, device, params), rate(rate) {}

    AudioStreamBasicDescription GetPhysicalFormat() const override {
        auto format = aspl::Stream::GetPhysicalFormat();
        format.mSampleRate = rate->load();
        return format;
    }

    AudioStreamBasicDescription GetVirtualFormat() const override {
        auto format = aspl::Stream::GetVirtualFormat();
        format.mSampleRate = rate->load();
        return format;
    }

    void RateChanged() {
        NotifyPropertyChanged(kAudioStreamPropertyPhysicalFormat);
        NotifyPropertyChanged(kAudioStreamPropertyVirtualFormat);
    }

private:
    const std::shared_ptr<std::atomic<double>> rate;
};
#endif

class Microphone final : public aspl::Device {
public:
    using Device::Device;
    UInt32 GetTransportType() const override { return kAudioDeviceTransportTypeUSB; }
#if FIXTURE_MIC_RATE_SWITCH
    const std::shared_ptr<std::atomic<double>> rate = std::make_shared<std::atomic<double>>(sampleRate);
    std::weak_ptr<RateStream> inputStream;

    std::vector<AudioValueRange> GetAvailableSampleRates() const override {
        return {{44100, 44100}, {48000, 48000}};
    }

protected:
    OSStatus SetNominalSampleRateImpl(Float64 value) override {
        const auto status = aspl::Device::SetNominalSampleRateImpl(value);
        if (status == noErr) {
            rate->store(value);
            if (const auto stream = inputStream.lock()) stream->RateChanged();
        }
        return status;
    }
#endif
};

class Playback final : public aspl::ControlRequestHandler, public aspl::IORequestHandler {
public:
    OSStatus OnStartIO() override {
        if (read(CFSTR("mic"), samples)
#if FIXTURE_MIC_RATE_SWITCH
            && read(CFSTR("mic-alt"), alternateSamples)
#endif
        ) {
            os_log(OS_LOG_DEFAULT, "MindRoom fixture microphone ready: %zu samples", samples.size());
            return noErr;
        }
        os_log_error(OS_LOG_DEFAULT, "MindRoom fixture could not read its bundled microphone audio");
        return kAudioHardwareUnspecifiedError;
    }

    void OnReadClientInput(const std::shared_ptr<aspl::Client>&, const std::shared_ptr<aspl::Stream>& stream,
                           Float64, Float64 timestamp, void* bytes, UInt32 byteCount) override {
#if FIXTURE_MIC_RATE_SWITCH
        const auto& input = stream->GetPhysicalFormat().mSampleRate == sampleRate ? samples : alternateSamples;
#else
        (void)stream;
        const auto& input = samples;
#endif
        auto frame = static_cast<std::size_t>(std::max(0.0, timestamp)) % input.size();
        auto dest = static_cast<Float32*>(bytes);
        for (std::size_t i = 0; i < byteCount / sizeof(Float32); ++i) {
            dest[i] = input[frame] / 32768.0f;
            if (++frame == input.size()) frame = 0;
        }
    }

private:
    static bool read(CFStringRef resource, std::vector<SInt16>& pcm) {
        auto bundle = CFBundleGetBundleWithIdentifier(CFSTR("chat.mindroom.fixture-audio"));
        auto url = bundle ? CFBundleCopyResourceURL(bundle, resource, CFSTR("wav"), nullptr) : nullptr;
        UInt8 path[1024];
        const bool found = url && CFURLGetFileSystemRepresentation(url, true, path, sizeof(path));
        if (url) CFRelease(url);
        if (!found) return false;
        // Python wave writes this fixture as a fixed 44-byte PCM header plus mono int16 frames.
        std::ifstream wav(reinterpret_cast<const char*>(path), std::ios::binary | std::ios::ate);
        if (!wav || wav.tellg() <= 44) return false;
        pcm.resize((static_cast<std::size_t>(wav.tellg()) - 44) / sizeof(SInt16));
        wav.seekg(44);
        return static_cast<bool>(wav.read(reinterpret_cast<char*>(pcm.data()), pcm.size() * sizeof(SInt16)));
    }

    std::vector<SInt16> samples;
#if FIXTURE_MIC_RATE_SWITCH
    std::vector<SInt16> alternateSamples;
#endif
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
    aspl::StreamParameters params;
    params.Direction = aspl::Direction::Input;
    params.Format.mSampleRate = sampleRate;
    params.Format.mChannelsPerFrame = 1;
    params.Format.mFormatFlags = kAudioFormatFlagsNativeFloatPacked;
    params.Format.mBitsPerChannel = 32;
    params.Format.mBytesPerFrame = params.Format.mBytesPerPacket = sizeof(Float32);
#if FIXTURE_MIC_RATE_SWITCH
    auto stream = std::make_shared<RateStream>(context, mic, params, mic->rate);
    mic->inputStream = stream;
    mic->AddStreamAsync(stream);
#else
    mic->AddStreamWithControlsAsync(params);
#endif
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
