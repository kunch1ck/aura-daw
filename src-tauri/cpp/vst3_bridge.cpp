#include "vst3_bridge.h"

#include <atomic>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <string>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <objbase.h>
#endif

#include "public.sdk/source/common/memorystream.h"
#include "pluginterfaces/base/funknown.h"
#include "pluginterfaces/gui/iplugview.h"
#if defined(__has_include) && __has_include("pluginterfaces/gui/iplugviewcontentscalesupport.h")
#include "pluginterfaces/gui/iplugviewcontentscalesupport.h"
#define AURA_HAS_VST3_CONTENT_SCALE 1
#endif
#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivstcomponent.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "pluginterfaces/vst/ivstevents.h"
#include "pluginterfaces/vst/ivstprocesscontext.h"
#include "public.sdk/source/vst/hosting/eventlist.h"
#include "public.sdk/source/vst/hosting/hostclasses.h"
#include "public.sdk/source/vst/hosting/module.h"
#include "public.sdk/source/vst/hosting/parameterchanges.h"
#include "public.sdk/source/vst/hosting/plugprovider.h"
#include "public.sdk/source/vst/hosting/processdata.h"

using namespace Steinberg;
using namespace Steinberg::Vst;

static thread_local bool g_auraInHostParamSync = false;

static void ensureComInitialized() {
#ifdef _WIN32
    thread_local struct ComGuard {
        HRESULT hr;
        ComGuard() : hr(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED)) {}
        ~ComGuard() {
            if (hr == S_OK || hr == S_FALSE) {
                CoUninitialize();
            }
        }
    } comGuard;
    (void)comGuard;
#endif
}

static HostApplication* ensureHostApp() {
    ensureComInitialized();
    static IPtr<HostApplication> host = owned(new HostApplication());
    PluginContextFactory::instance().setPluginContext(host.get());
    return host.get();
}

struct PendingParam {
    ParamID id;
    ParamValue value;
};

class AuraComponentHandler final : public IComponentHandler {
public:
    static constexpr uint32_t CAP = 256;
    PendingParam ring[CAP]{};
    std::atomic<uint32_t> writeIdx{0};
    std::atomic<uint32_t> readIdx{0};

    // Last Touched для Advanced Inspector
    std::atomic<uint32_t> lastTouchedSeq{0};
    std::atomic<bool> latencyDirty{false};
    std::atomic<ParamID> lastTouchedId{0};
    std::atomic<double> lastTouchedVal{0.0};

    tresult PLUGIN_API queryInterface(const TUID _iid, void** obj) override {
        QUERY_INTERFACE(_iid, obj, FUnknown::iid, IComponentHandler)
        QUERY_INTERFACE(_iid, obj, IComponentHandler::iid, IComponentHandler)
        *obj = nullptr;
        return kNoInterface;
    }

    uint32 PLUGIN_API addRef() override { return ++refCount; }
    uint32 PLUGIN_API release() override {
        uint32 r = --refCount;
        if (r == 0) delete this;
        return r;
    }

    tresult PLUGIN_API beginEdit(ParamID /*id*/) override { return kResultOk; }

    tresult PLUGIN_API performEdit(ParamID id, ParamValue valueNormalized) override {
        if (g_auraInHostParamSync) {
            return kResultOk;
        }
        uint32_t w = writeIdx.load(std::memory_order_relaxed);
        uint32_t next = (w + 1) % CAP;
        if (next != readIdx.load(std::memory_order_acquire)) {
            ring[w] = { id, valueNormalized };
            writeIdx.store(next, std::memory_order_release);
        }
        lastTouchedId.store(id, std::memory_order_relaxed);
        lastTouchedVal.store(valueNormalized, std::memory_order_relaxed);
        lastTouchedSeq.fetch_add(1, std::memory_order_release);
        return kResultOk;
    }

    tresult PLUGIN_API endEdit(ParamID /*id*/) override { return kResultOk; }
    tresult PLUGIN_API restartComponent(int32 flags) override {
        if (flags & kLatencyChanged) {
            latencyDirty.store(true, std::memory_order_release);
        }
        return kResultOk;
    }

private:
    std::atomic<uint32_t> refCount{1};
};

class AuraPlugFrame final : public IPlugFrame {
public:
    AuraVst3ResizeCb cb = nullptr;
    void* ctx = nullptr;

    tresult PLUGIN_API queryInterface(const TUID _iid, void** obj) override {
        QUERY_INTERFACE(_iid, obj, FUnknown::iid, IPlugFrame)
        QUERY_INTERFACE(_iid, obj, IPlugFrame::iid, IPlugFrame)
        *obj = nullptr;
        return kNoInterface;
    }

    uint32 PLUGIN_API addRef() override { return ++refCount; }
    uint32 PLUGIN_API release() override {
        uint32 r = --refCount;
        if (r == 0) delete this;
        return r;
    }

    tresult PLUGIN_API resizeView(IPlugView* view, ViewRect* newSize) override {
        if (!newSize) return kInvalidArgument;
        uint32_t w = newSize->getWidth() > 0 ? static_cast<uint32_t>(newSize->getWidth()) : 600;
        uint32_t h = newSize->getHeight() > 0 ? static_cast<uint32_t>(newSize->getHeight()) : 400;
        if (cb) {
            cb(ctx, w, h);
        }
        if (view) {
            view->onSize(newSize);
        }
        return kResultOk;
    }

private:
    std::atomic<uint32_t> refCount{1};
};

struct AuraVst3Handle {
    VST3::Hosting::Module::Ptr mod;
    IPtr<PlugProvider> provider;
    IPtr<IComponent> component;
    FUnknownPtr<IAudioProcessor> processor;
    IPtr<IEditController> controller;
    IPtr<IPlugView> plugView;
    IPtr<AuraComponentHandler> compHandler;
    IPtr<AuraPlugFrame> plugFrame;

    HostProcessData processData;
    EventList eventList;
    ParameterChanges inputParamChanges;
    ParameterChanges outputParamChanges;
    ProcessContext processContext{};

    // Lock-free очередь модулируемых параметров от Modulation Matrix / Automation к аудиопотоку
    PendingParam modRing[AuraComponentHandler::CAP]{};
    std::atomic<uint32_t> modWriteIdx{0};
    std::atomic<uint32_t> modReadIdx{0};

    // Lock-free очередь обратной синхронизации параметров в GUI (чтобы крутились ручки в Serum и др.)
    PendingParam guiSyncRing[AuraComponentHandler::CAP]{};
    std::atomic<uint32_t> guiSyncWriteIdx{0};
    std::atomic<uint32_t> guiSyncReadIdx{0};

    int64 continousSamples = 0;
    int32 maxFrames = 0;
    int32 inBuses = 0;
    int32 outBuses = 0;
    bool active = false;
    bool processing = false;
    bool guiAttached = false;
};

void aura_vst3_inspect_file(const char* path_utf8, AuraVst3ScanCb cb, void* user_data) {
    if (!path_utf8 || !cb) return;
    try {
        ensureHostApp();

        std::string err;
        auto mod = VST3::Hosting::Module::create(path_utf8, err);
        if (!mod) return;

        const auto& factory = mod->getFactory();
        std::string fallbackVendor = factory.info().vendor();

        for (const auto& info : factory.classInfos()) {
            if (info.category() != kVstAudioEffectClass) continue;

            std::string uidStr = info.ID().toString();
            std::string name = info.name();
            std::string vendor = info.vendor().empty() ? fallbackVendor : info.vendor();
            std::string sub = info.subCategoriesString();
            bool isInst = (sub.find("Instrument") != std::string::npos);

            cb(user_data, uidStr.c_str(), name.c_str(), vendor.c_str(), isInst);
        }
    } catch (...) {
    }
}

AuraVst3Handle* aura_vst3_load(
    const char* path_utf8,
    const char* class_id_utf8,
    double sample_rate,
    int32_t max_frames,
    bool* out_has_audio_in,
    bool* out_has_audio_out
) {
    if (!path_utf8 || !class_id_utf8) return nullptr;
    ensureHostApp();

    std::string err;
    auto mod = VST3::Hosting::Module::create(path_utf8, err);
    if (!mod) return nullptr;

    const auto& factory = mod->getFactory();
    VST3::Hosting::ClassInfo targetInfo;
    bool found = false;
    for (const auto& info : factory.classInfos()) {
        if (info.ID().toString() == class_id_utf8) {
            targetInfo = info;
            found = true;
            break;
        }
    }
    if (!found) return nullptr;

    auto handle = new AuraVst3Handle();
    handle->mod = mod;
    handle->maxFrames = max_frames > 0 ? max_frames : 4096;
    handle->provider = owned(new PlugProvider(factory, targetInfo, true));
    handle->component = handle->provider->getComponent();
    handle->controller = handle->provider->getController();

    if (!handle->component) {
        delete handle;
        return nullptr;
    }

    handle->processor = FUnknownPtr<IAudioProcessor>(handle->component);
    if (!handle->processor) {
        delete handle;
        return nullptr;
    }

    handle->compHandler = owned(new AuraComponentHandler());
    if (handle->controller) {
        handle->controller->setComponentHandler(handle->compHandler.get());
    }

    handle->inBuses = handle->component->getBusCount(kAudio, kInput);
    handle->outBuses = handle->component->getBusCount(kAudio, kOutput);

    if (out_has_audio_in) *out_has_audio_in = handle->inBuses > 0;
    if (out_has_audio_out) *out_has_audio_out = handle->outBuses > 0;

    for (int32 i = 0; i < handle->inBuses; i++) {
        handle->component->activateBus(kAudio, kInput, i, i == 0);
    }
    for (int32 i = 0; i < handle->outBuses; i++) {
        handle->component->activateBus(kAudio, kOutput, i, i == 0);
    }
    int32 evIn = handle->component->getBusCount(kEvent, kInput);
    for (int32 i = 0; i < evIn; i++) {
        handle->component->activateBus(kEvent, kInput, i, i == 0);
    }

    SpeakerArrangement stereo = SpeakerArr::kStereo;
    if (handle->inBuses > 0 && handle->outBuses > 0) {
        handle->processor->setBusArrangements(&stereo, 1, &stereo, 1);
    } else if (handle->outBuses > 0) {
        handle->processor->setBusArrangements(nullptr, 0, &stereo, 1);
    }

    ProcessSetup setup{};
    setup.processMode = kRealtime;
    setup.symbolicSampleSize = kSample32;
    setup.maxSamplesPerBlock = handle->maxFrames;
    setup.sampleRate = sample_rate;

    if (handle->processor->setupProcessing(setup) != kResultOk) {
        aura_vst3_destroy(handle);
        return nullptr;
    }

    handle->processData.prepare(*handle->component, handle->maxFrames, kSample32);
    handle->eventList.setMaxSize(64);
    handle->inputParamChanges.setMaxParameters(64);
    handle->outputParamChanges.setMaxParameters(64);

    if (handle->component->setActive(true) == kResultOk) {
        handle->active = true;
    }
    if (handle->processor->setProcessing(true) == kResultOk) {
        handle->processing = true;
    }

    return handle;
}

void aura_vst3_process(
    AuraVst3Handle* handle,
    const float* in_l,
    const float* in_r,
    float* out_l,
    float* out_r,
    int32_t frames,
    const AuraVst3NoteEvent* events,
    int32_t event_count,
    double sample_rate,
    double bpm,
    bool is_playing,
    double beat_pos
) {
    if (!handle || !handle->processor || frames <= 0) return;

    int32 safeFrames = frames;
    if (handle->maxFrames > 0 && safeFrames > handle->maxFrames) {
        safeFrames = handle->maxFrames;
    }
    const size_t bytes = static_cast<size_t>(safeFrames) * sizeof(float);

    handle->eventList.clear();
    for (int32_t i = 0; i < event_count && i < 64; i++) {
        const auto& src = events[i];
        Event ev{};
        ev.busIndex = 0;
        ev.sampleOffset = static_cast<int32>(src.time);
        ev.ppqPosition = beat_pos;
        ev.flags = Event::kIsLive;

        if (src.is_on) {
            ev.type = Event::kNoteOnEvent;
            ev.noteOn.channel = 0;
            ev.noteOn.pitch = static_cast<int16>(src.key);
            ev.noteOn.tuning = 0.0f;
            ev.noteOn.velocity = src.velocity;
            ev.noteOn.length = 0;
            ev.noteOn.noteId = -1;
        } else {
            ev.type = Event::kNoteOffEvent;
            ev.noteOff.channel = 0;
            ev.noteOff.pitch = static_cast<int16>(src.key);
            ev.noteOff.velocity = 0.0f;
            ev.noteOff.noteId = -1;
            ev.noteOff.tuning = 0.0f;
        }
        handle->eventList.addEvent(ev);
    }

    handle->inputParamChanges.clearQueue();
    handle->outputParamChanges.clearQueue();
    if (handle->compHandler) {
        uint32_t r = handle->compHandler->readIdx.load(std::memory_order_relaxed);
        uint32_t w = handle->compHandler->writeIdx.load(std::memory_order_acquire);
        while (r != w) {
            const auto& p = handle->compHandler->ring[r];
            int32 idx = 0;
            if (auto* q = handle->inputParamChanges.addParameterData(p.id, idx)) {
                int32 ptIdx = 0;
                q->addPoint(0, p.value, ptIdx);
            }
            r = (r + 1) % AuraComponentHandler::CAP;
        }
        handle->compHandler->readIdx.store(r, std::memory_order_release);
    }

    // Дренируем модулируемые параметры из Modulation Matrix / Automation Clips
    {
        uint32_t mr = handle->modReadIdx.load(std::memory_order_relaxed);
        uint32_t mw = handle->modWriteIdx.load(std::memory_order_acquire);
        while (mr != mw) {
            const auto& p = handle->modRing[mr];
            int32 idx = 0;
            if (auto* q = handle->inputParamChanges.addParameterData(p.id, idx)) {
                int32 ptIdx = 0;
                q->addPoint(0, p.value, ptIdx);
            }
            mr = (mr + 1) % AuraComponentHandler::CAP;
        }
        handle->modReadIdx.store(mr, std::memory_order_release);
    }

    handle->processContext.state = ProcessContext::kTempoValid
        | ProcessContext::kTimeSigValid
        | ProcessContext::kProjectTimeMusicValid
        | ProcessContext::kBarPositionValid
        | ProcessContext::kContTimeValid
        | (is_playing ? ProcessContext::kPlaying : 0);
    handle->processContext.sampleRate = sample_rate;
    handle->processContext.tempo = bpm;
    handle->processContext.timeSigNumerator = 4;
    handle->processContext.timeSigDenominator = 4;
    handle->processContext.projectTimeMusic = beat_pos;
    handle->processContext.barPositionMusic = std::floor(beat_pos / 4.0) * 4.0;
    handle->processContext.continousTimeSamples = handle->continousSamples;
    handle->continousSamples += safeFrames;

    handle->processData.numSamples = safeFrames;
    handle->processData.symbolicSampleSize = kSample32;
    handle->processData.processContext = &handle->processContext;
    handle->processData.inputEvents = &handle->eventList;
    handle->processData.inputParameterChanges = &handle->inputParamChanges;
    handle->processData.outputParameterChanges = &handle->outputParamChanges;

    if (handle->processData.numInputs > 0 && handle->processData.inputs) {
        auto& inBus = handle->processData.inputs[0];
        inBus.silenceFlags = 0;
        if (inBus.channelBuffers32) {
            if (inBus.numChannels > 0 && inBus.channelBuffers32[0]) {
                if (in_l) std::memcpy(inBus.channelBuffers32[0], in_l, bytes);
                else std::memset(inBus.channelBuffers32[0], 0, bytes);
            }
            if (inBus.numChannels > 1 && inBus.channelBuffers32[1]) {
                if (in_r) std::memcpy(inBus.channelBuffers32[1], in_r, bytes);
                else std::memset(inBus.channelBuffers32[1], 0, bytes);
            }
            for (int32 ch = 2; ch < inBus.numChannels; ch++) {
                if (inBus.channelBuffers32[ch]) {
                    std::memset(inBus.channelBuffers32[ch], 0, bytes);
                }
            }
        }
    }

    int32 outCh = 0;
    if (handle->processData.numOutputs > 0 && handle->processData.outputs) {
        auto& outBus = handle->processData.outputs[0];
        outBus.silenceFlags = 0;
        outCh = outBus.numChannels;
        if (outBus.channelBuffers32) {
            for (int32 ch = 0; ch < outCh; ch++) {
                if (outBus.channelBuffers32[ch]) {
                    std::memset(outBus.channelBuffers32[ch], 0, bytes);
                }
            }
        }
    }

    handle->processor->process(handle->processData);

    if (handle->processData.numOutputs > 0 && handle->processData.outputs) {
        auto& outBus = handle->processData.outputs[0];
        if (outBus.channelBuffers32) {
            if (outCh > 0 && outBus.channelBuffers32[0] && out_l) {
                std::memcpy(out_l, outBus.channelBuffers32[0], bytes);
            }
            if (outCh > 1 && outBus.channelBuffers32[1] && out_r) {
                std::memcpy(out_r, outBus.channelBuffers32[1], bytes);
            } else if (outCh == 1 && out_l && out_r) {
                std::memcpy(out_r, out_l, bytes);
            }
        }
    }
}

bool aura_vst3_prepare_gui(
    AuraVst3Handle* handle,
    uint32_t* out_w,
    uint32_t* out_h,
    bool* out_resizable
);
bool aura_vst3_prepare_gui(
    AuraVst3Handle* handle,
    uint32_t* out_w,
    uint32_t* out_h,
    bool* out_resizable
) {
    if (!handle || !handle->controller) return false;

    if (!handle->plugView) {
        handle->plugView = owned(handle->controller->createView(ViewType::kEditor));
        if (!handle->plugView) return false;
        if (handle->plugView->isPlatformTypeSupported(kPlatformTypeHWND) != kResultTrue) {
            handle->plugView = nullptr;
            return false;
        }
    }

    ViewRect rect{};
    if (handle->plugView->getSize(&rect) == kResultOk) {
        if (out_w) *out_w = rect.getWidth() > 0 ? static_cast<uint32_t>(rect.getWidth()) : 800;
        if (out_h) *out_h = rect.getHeight() > 0 ? static_cast<uint32_t>(rect.getHeight()) : 520;
    } else {
        if (out_w) *out_w = 800;
        if (out_h) *out_h = 520;
    }

    if (out_resizable) {
        *out_resizable = (handle->plugView->canResize() == kResultTrue);
    }
    return true;
}

bool aura_vst3_open_gui(
    AuraVst3Handle* handle,
    void* hwnd,
    float scale_factor,
    uint32_t* out_w,
    uint32_t* out_h,
    bool* out_resizable,
    AuraVst3ResizeCb resize_cb,
    void* resize_ctx
) {
    (void)scale_factor;
    if (!aura_vst3_prepare_gui(handle, out_w, out_h, out_resizable) || !hwnd) {
        return false;
    }

    if (!handle->guiAttached) {
        handle->plugFrame = owned(new AuraPlugFrame());
        handle->plugFrame->cb = resize_cb;
        handle->plugFrame->ctx = resize_ctx;
        handle->plugView->setFrame(handle->plugFrame.get());

        if (handle->plugView->attached(hwnd, kPlatformTypeHWND) != kResultOk) {
            handle->plugView->setFrame(nullptr);
            handle->plugView = nullptr;
            return false;
        }
        handle->guiAttached = true;
    }

    ViewRect rect{};
    if (handle->plugView->getSize(&rect) == kResultOk) {
        uint32_t rw = rect.getWidth() > 0 ? static_cast<uint32_t>(rect.getWidth()) : 800;
        uint32_t rh = rect.getHeight() > 0 ? static_cast<uint32_t>(rect.getHeight()) : 520;
        if (out_w) *out_w = rw;
        if (out_h) *out_h = rh;
        ViewRect r(0, 0, static_cast<int32>(rw), static_cast<int32>(rh));
        handle->plugView->onSize(&r);
    }

    return true;
}

void aura_vst3_resize_gui(AuraVst3Handle* handle, uint32_t* io_width, uint32_t* io_height) {
    if (!handle || !handle->plugView || !handle->guiAttached || !io_width || !io_height) return;
    ViewRect r(0, 0, static_cast<int32>(*io_width), static_cast<int32>(*io_height));
    handle->plugView->checkSizeConstraint(&r);
    if (r.getWidth() > 0 && r.getHeight() > 0) {
        handle->plugView->onSize(&r);
        *io_width = static_cast<uint32_t>(r.getWidth());
        *io_height = static_cast<uint32_t>(r.getHeight());
    }
}

void aura_vst3_close_gui(AuraVst3Handle* handle) {
    if (!handle || !handle->plugView) return;
    if (handle->guiAttached) {
        handle->plugView->removed();
        handle->plugView->setFrame(nullptr);
        handle->guiAttached = false;
    }
    handle->plugView = nullptr;
    handle->plugFrame = nullptr;
}

void aura_vst3_destroy(AuraVst3Handle* handle) {
    if (!handle) return;
    aura_vst3_close_gui(handle);
    if (handle->controller && handle->compHandler) {
        handle->controller->setComponentHandler(nullptr);
    }
    if (handle->processor && handle->processing) {
        handle->processor->setProcessing(false);
        handle->processing = false;
    }
    if (handle->component && handle->active) {
        handle->component->setActive(false);
        handle->active = false;
    }
    handle->processData.unprepare();
    handle->processor = nullptr;
    handle->controller = nullptr;
    handle->component = nullptr;
    handle->provider = nullptr;
    handle->compHandler = nullptr;
    handle->mod = nullptr;
    delete handle;
}

uint8_t* aura_vst3_get_state(AuraVst3Handle* handle, int32_t* out_len) {
    if (out_len) *out_len = 0;
    if (!handle || !handle->component) return nullptr;

    MemoryStream compStream;
    uint32_t compLen = 0;
    if (handle->component->getState(&compStream) == kResultOk && compStream.getSize() > 0) {
        compLen = static_cast<uint32_t>(compStream.getSize());
    }

    MemoryStream ctrlStream;
    uint32_t ctrlLen = 0;
    if (handle->controller && handle->controller->getState(&ctrlStream) == kResultOk && ctrlStream.getSize() > 0) {
        ctrlLen = static_cast<uint32_t>(ctrlStream.getSize());
    }

    if (compLen == 0 && ctrlLen == 0) return nullptr;

    uint32_t total = 8 + compLen + ctrlLen;
    uint8_t* buf = static_cast<uint8_t*>(std::malloc(total));
    if (!buf) return nullptr;

    std::memcpy(buf, &compLen, 4);
    if (compLen > 0 && compStream.getData()) {
        std::memcpy(buf + 4, compStream.getData(), compLen);
    }
    std::memcpy(buf + 4 + compLen, &ctrlLen, 4);
    if (ctrlLen > 0 && ctrlStream.getData()) {
        std::memcpy(buf + 8 + compLen, ctrlStream.getData(), ctrlLen);
    }

    if (out_len) *out_len = static_cast<int32_t>(total);
    return buf;
}

bool aura_vst3_set_state(AuraVst3Handle* handle, const uint8_t* data, int32_t len) {
    if (!handle || !handle->component || !data || len < 8) return false;

    uint32_t compLen = 0;
    std::memcpy(&compLen, data, 4);
    if (4ULL + compLen + 4ULL > static_cast<uint64_t>(len)) return false;

    uint32_t ctrlLen = 0;
    std::memcpy(&ctrlLen, data + 4 + compLen, 4);
    if (8ULL + compLen + ctrlLen > static_cast<uint64_t>(len)) return false;

    bool wasProcessing = handle->processing;
    if (handle->processor && wasProcessing) {
        handle->processor->setProcessing(false);
        handle->processing = false;
    }

    if (compLen > 0) {
        MemoryStream compStream(const_cast<uint8_t*>(data + 4), static_cast<TSize>(compLen));
        handle->component->setState(&compStream);
        if (handle->controller) {
            compStream.seek(0, IBStream::kIBSeekSet, nullptr);
            handle->controller->setComponentState(&compStream);
        }
    }

    if (ctrlLen > 0 && handle->controller) {
        MemoryStream ctrlStream(const_cast<uint8_t*>(data + 8 + compLen), static_cast<TSize>(ctrlLen));
        handle->controller->setState(&ctrlStream);
    }

    if (handle->processor && wasProcessing) {
        if (handle->processor->setProcessing(true) == kResultOk) {
            handle->processing = true;
        }
    }

    return true;
}

void aura_vst3_free_buf(uint8_t* ptr) {
    std::free(ptr);
}

bool aura_vst3_set_sample_rate(AuraVst3Handle* handle, double sample_rate) {
    if (!handle || !handle->component || !handle->processor || sample_rate <= 0.0) return false;
    if (handle->processing) {
        handle->processor->setProcessing(false);
        handle->processing = false;
    }
    if (handle->active) {
        handle->component->setActive(false);
        handle->active = false;
    }

    ProcessSetup setup{};
    setup.processMode = kRealtime;
    setup.symbolicSampleSize = kSample32;
    setup.maxSamplesPerBlock = handle->maxFrames > 0 ? handle->maxFrames : 4096;
    setup.sampleRate = sample_rate;

    bool ok = (handle->processor->setupProcessing(setup) == kResultOk);
    if (handle->component->setActive(true) == kResultOk) {
        handle->active = true;
    }
    if (handle->processor->setProcessing(true) == kResultOk) {
        handle->processing = true;
    }
    return ok;
}

bool aura_vst3_poll_last_touched(
    AuraVst3Handle* handle,
    uint32_t last_seen_seq,
    uint32_t* out_seq,
    uint32_t* out_param_id,
    double* out_val,
    char* out_name_buf,
    int32_t name_buf_cap
) {
    if (!handle || !handle->compHandler) return false;
    uint32_t seq = handle->compHandler->lastTouchedSeq.load(std::memory_order_acquire);
    if (seq == 0 || seq == last_seen_seq) return false;

    ParamID pid = handle->compHandler->lastTouchedId.load(std::memory_order_relaxed);
    double val = handle->compHandler->lastTouchedVal.load(std::memory_order_relaxed);

    if (out_seq) *out_seq = seq;
    if (out_param_id) *out_param_id = pid;
    if (out_val) *out_val = val;

    if (out_name_buf && name_buf_cap > 0) {
        out_name_buf[0] = '\0';
        if (handle->controller) {
            int32 pCount = handle->controller->getParameterCount();
            for (int32 i = 0; i < pCount; i++) {
                ParameterInfo info{};
                if (handle->controller->getParameterInfo(i, info) == kResultOk && info.id == pid) {
#ifdef _WIN32
                    WideCharToMultiByte(
                        CP_UTF8, 0,
                        reinterpret_cast<const wchar_t*>(info.title), -1,
                        out_name_buf, name_buf_cap, nullptr, nullptr
                    );
#endif
                    break;
                }
            }
        }
    }
    return true;
}

void aura_vst3_set_param_rt(AuraVst3Handle* handle, uint32_t param_id, double value) {
    if (!handle) return;
    double clamped = value < 0.0 ? 0.0 : (value > 1.0 ? 1.0 : value);
    uint32_t w = handle->modWriteIdx.load(std::memory_order_relaxed);
    uint32_t next = (w + 1) % AuraComponentHandler::CAP;
    if (next != handle->modReadIdx.load(std::memory_order_acquire)) {
        handle->modRing[w] = { param_id, clamped };
        handle->modWriteIdx.store(next, std::memory_order_release);
    }

    uint32_t gw = handle->guiSyncWriteIdx.load(std::memory_order_relaxed);
    uint32_t gnext = (gw + 1) % AuraComponentHandler::CAP;
    if (gnext != handle->guiSyncReadIdx.load(std::memory_order_acquire)) {
        handle->guiSyncRing[gw] = { param_id, clamped };
        handle->guiSyncWriteIdx.store(gnext, std::memory_order_release);
    }
}

void aura_vst3_sync_gui_params(AuraVst3Handle* handle) {
    if (!handle || !handle->controller) return;
    uint32_t r = handle->guiSyncReadIdx.load(std::memory_order_relaxed);
    uint32_t w = handle->guiSyncWriteIdx.load(std::memory_order_acquire);
    if (r == w) return;

    PendingParam latest[64]{};
    int32_t count = 0;
    while (r != w) {
        const auto& p = handle->guiSyncRing[r];
        bool found = false;
        for (int32_t i = 0; i < count; i++) {
            if (latest[i].id == p.id) {
                latest[i].value = p.value;
                found = true;
                break;
            }
        }
        if (!found && count < 64) {
            latest[count++] = p;
        }
        r = (r + 1) % AuraComponentHandler::CAP;
    }
    handle->guiSyncReadIdx.store(r, std::memory_order_release);

    g_auraInHostParamSync = true;
    for (int32_t i = 0; i < count; i++) {
        handle->controller->setParamNormalized(latest[i].id, latest[i].value);
    }
    g_auraInHostParamSync = false;
}

uint32_t aura_vst3_get_latency(AuraVst3Handle* handle) {
    if (!handle || !handle->processor) return 0;
    return handle->processor->getLatencySamples();
}

bool aura_vst3_take_latency_dirty(AuraVst3Handle* handle) {
    if (!handle || !handle->compHandler) return false;
    return handle->compHandler->latencyDirty.exchange(false, std::memory_order_acq_rel);
}