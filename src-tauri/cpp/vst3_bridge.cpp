#include "vst3_bridge.h"

#include <atomic>
#include <cstring>
#include <string>

#include "pluginterfaces/base/funknown.h"
#include "pluginterfaces/gui/iplugview.h"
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

static HostApplication* ensureHostApp() {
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
        uint32_t w = writeIdx.load(std::memory_order_relaxed);
        uint32_t next = (w + 1) % CAP;
        if (next != readIdx.load(std::memory_order_acquire)) {
            ring[w] = { id, valueNormalized };
            writeIdx.store(next, std::memory_order_release);
        }
        return kResultOk;
    }

    tresult PLUGIN_API endEdit(ParamID /*id*/) override { return kResultOk; }
    tresult PLUGIN_API restartComponent(int32 /*flags*/) override { return kResultOk; }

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

    int32 inBuses = 0;
    int32 outBuses = 0;
    bool active = false;
    bool processing = false;
    bool guiAttached = false;
};

void aura_vst3_inspect_file(const char* path_utf8, AuraVst3ScanCb cb, void* user_data) {
    if (!path_utf8 || !cb) return;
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
    setup.maxSamplesPerBlock = max_frames;
    setup.sampleRate = sample_rate;

    if (handle->processor->setupProcessing(setup) != kResultOk) {
        aura_vst3_destroy(handle);
        return nullptr;
    }

    handle->processData.prepare(*handle->component, max_frames, kSample32);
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

    // Забираем изменения параметров из GUI плагина без блокировок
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

    handle->processContext.state = ProcessContext::kTempoValid
        | ProcessContext::kTimeSigValid
        | ProcessContext::kProjectTimeMusicValid
        | (is_playing ? ProcessContext::kPlaying : 0);
    handle->processContext.sampleRate = sample_rate;
    handle->processContext.tempo = bpm;
    handle->processContext.timeSigNumerator = 4;
    handle->processContext.timeSigDenominator = 4;
    handle->processContext.projectTimeMusic = beat_pos;

    handle->processData.numSamples = frames;
    handle->processData.symbolicSampleSize = kSample32;
    handle->processData.processContext = &handle->processContext;
    handle->processData.inputEvents = &handle->eventList;
    handle->processData.inputParameterChanges = &handle->inputParamChanges;
    handle->processData.outputParameterChanges = &handle->outputParamChanges;

    if (handle->processData.numInputs > 0 && handle->processData.inputs) {
        handle->processData.inputs[0].silenceFlags = 0;
        if (handle->processData.inputs[0].numChannels > 0) {
            handle->processData.inputs[0].channelBuffers32[0] = const_cast<float*>(in_l);
        }
        if (handle->processData.inputs[0].numChannels > 1) {
            handle->processData.inputs[0].channelBuffers32[1] = const_cast<float*>(in_r);
        }
    }

    int32 outCh = 0;
    if (handle->processData.numOutputs > 0 && handle->processData.outputs) {
        handle->processData.outputs[0].silenceFlags = 0;
        outCh = handle->processData.outputs[0].numChannels;
        if (outCh > 0) handle->processData.outputs[0].channelBuffers32[0] = out_l;
        if (outCh > 1) handle->processData.outputs[0].channelBuffers32[1] = out_r;
    }

    handle->processor->process(handle->processData);

    if (outCh == 1 && out_l && out_r) {
        std::memcpy(out_r, out_l, static_cast<size_t>(frames) * sizeof(float));
    }
}

bool aura_vst3_open_gui(
    AuraVst3Handle* handle,
    void* hwnd,
    uint32_t* out_w,
    uint32_t* out_h,
    bool* out_resizable,
    AuraVst3ResizeCb resize_cb,
    void* resize_ctx
) {
    if (!handle || !handle->controller || !hwnd) return false;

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

    return true;
}

void aura_vst3_resize_gui(AuraVst3Handle* handle, uint32_t width, uint32_t height) {
    if (!handle || !handle->plugView || !handle->guiAttached) return;
    ViewRect r(0, 0, static_cast<int32>(width), static_cast<int32>(height));
    handle->plugView->checkSizeConstraint(&r);
    handle->plugView->onSize(&r);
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