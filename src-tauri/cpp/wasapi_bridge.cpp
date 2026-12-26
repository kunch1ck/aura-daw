#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef WINVER
#define WINVER 0x0A00
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include "wasapi_bridge.h"

#include <windows.h>
#include <objbase.h>
#include <initguid.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <avrt.h>
#include <propsys.h>
#include <functiondiscoverykeys_devpkey.h>
#include <ks.h>
#include <ksmedia.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#ifndef AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED
#define AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED ((HRESULT)0x88890019L)
#endif
#ifndef AUDCLNT_E_INVALID_DEVICE_PERIOD
#define AUDCLNT_E_INVALID_DEVICE_PERIOD ((HRESULT)0x88890020L)
#endif
#ifndef AUDCLNT_E_DEVICE_IN_USE
#define AUDCLNT_E_DEVICE_IN_USE ((HRESULT)0x8889000AL)
#endif
#ifndef AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED
#define AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED ((HRESULT)0x8889000EL)
#endif

namespace {

enum class SampleFmt {
    Float32,
    Int16,
    Int24Packed,
    Int32,
};

struct ComThreadGuard {
    HRESULT hr;
    explicit ComThreadGuard(DWORD coinit) : hr(CoInitializeEx(nullptr, coinit)) {}
    ~ComThreadGuard() {
        if (hr == S_OK || hr == S_FALSE) {
            CoUninitialize();
        }
    }
};

static void copy_utf8_from_wide(const wchar_t* src, char* dst, size_t cap) {
    if (!dst || cap == 0) return;
    dst[0] = '\0';
    if (!src) return;
    WideCharToMultiByte(CP_UTF8, 0, src, -1, dst, static_cast<int>(cap), nullptr, nullptr);
    dst[cap - 1] = '\0';
}

static std::wstring utf8_to_wide(const char* src) {
    if (!src || !src[0]) return L"";
    int len = MultiByteToWideChar(CP_UTF8, 0, src, -1, nullptr, 0);
    if (len <= 0) return L"";
    std::wstring w(static_cast<size_t>(len), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, src, -1, &w[0], len);
    if (!w.empty() && w.back() == L'\0') w.pop_back();
    return w;
}

static void write_err(char* out_err, int32_t cap, const char* msg, HRESULT hr = S_OK) {
    if (!out_err || cap <= 0) return;
    if (hr == AUDCLNT_E_DEVICE_IN_USE) {
        std::snprintf(
            out_err,
            static_cast<size_t>(cap),
            "%s: устройство занято другой программой (0x%08X)",
            msg,
            static_cast<unsigned int>(hr)
        );
    } else if (hr == AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED) {
        std::snprintf(
            out_err,
            static_cast<size_t>(cap),
            "%s: Exclusive-режим запрещён в настройках звука Windows (0x%08X)",
            msg,
            static_cast<unsigned int>(hr)
        );
    } else if (hr == S_OK) {
        std::snprintf(out_err, static_cast<size_t>(cap), "%s", msg);
    } else {
        std::snprintf(
            out_err,
            static_cast<size_t>(cap),
            "%s (0x%08X)",
            msg,
            static_cast<unsigned int>(hr)
        );
    }
}

static SampleFmt detect_sample_fmt(const WAVEFORMATEX* wf, uint16_t* out_channels, uint32_t* out_sr) {
    *out_channels = wf->nChannels;
    *out_sr = wf->nSamplesPerSec;
    if (wf->wFormatTag == WAVE_FORMAT_IEEE_FLOAT) {
        return SampleFmt::Float32;
    }
    if (wf->wFormatTag == WAVE_FORMAT_PCM) {
        if (wf->wBitsPerSample == 16) return SampleFmt::Int16;
        if (wf->wBitsPerSample == 24) return SampleFmt::Int24Packed;
        return SampleFmt::Int32;
    }
    if (wf->wFormatTag == WAVE_FORMAT_EXTENSIBLE) {
        const auto* ext = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(wf);
        if (IsEqualGUID(ext->SubFormat, KSDATAFORMAT_SUBTYPE_IEEE_FLOAT)) {
            return SampleFmt::Float32;
        }
        if (IsEqualGUID(ext->SubFormat, KSDATAFORMAT_SUBTYPE_PCM)) {
            if (wf->wBitsPerSample == 16) return SampleFmt::Int16;
            if (wf->wBitsPerSample == 24) return SampleFmt::Int24Packed;
            return SampleFmt::Int32;
        }
    }
    return SampleFmt::Float32;
}

static WAVEFORMATEXTENSIBLE make_ext_fmt(
    uint32_t sr,
    uint16_t ch,
    uint16_t container_bits,
    uint16_t valid_bits,
    bool is_float
) {
    WAVEFORMATEXTENSIBLE fmt{};
    fmt.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
    fmt.Format.nChannels = ch;
    fmt.Format.nSamplesPerSec = sr;
    fmt.Format.wBitsPerSample = container_bits;
    fmt.Format.nBlockAlign = static_cast<WORD>((ch * container_bits) / 8);
    fmt.Format.nAvgBytesPerSec = sr * fmt.Format.nBlockAlign;
    fmt.Format.cbSize = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
    fmt.Samples.wValidBitsPerSample = valid_bits;
    if (ch == 1) {
        fmt.dwChannelMask = SPEAKER_FRONT_CENTER;
    } else if (ch == 2) {
        fmt.dwChannelMask = SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT;
    } else {
        uint16_t clamped = std::min<uint16_t>(ch, 18);
        fmt.dwChannelMask = (1u << clamped) - 1u;
    }
    fmt.SubFormat = is_float ? KSDATAFORMAT_SUBTYPE_IEEE_FLOAT : KSDATAFORMAT_SUBTYPE_PCM;
    return fmt;
}

static WAVEFORMATEXTENSIBLE make_legacy_fmt(
    uint32_t sr,
    uint16_t ch,
    uint16_t bits,
    bool is_float
) {
    WAVEFORMATEXTENSIBLE fmt{};
    fmt.Format.wFormatTag = is_float ? WAVE_FORMAT_IEEE_FLOAT : WAVE_FORMAT_PCM;
    fmt.Format.nChannels = ch;
    fmt.Format.nSamplesPerSec = sr;
    fmt.Format.wBitsPerSample = bits;
    fmt.Format.nBlockAlign = static_cast<WORD>((ch * bits) / 8);
    fmt.Format.nAvgBytesPerSec = sr * fmt.Format.nBlockAlign;
    fmt.Format.cbSize = 0;
    return fmt;
}

static constexpr uint32_t kStandardRates[6] = {
    44100, 48000, 88200, 96000, 176400, 192000
};

static bool supports_exclusive_fmt_for_ch(
    IAudioClient* ac,
    uint32_t sr,
    uint16_t ch,
    WAVEFORMATEXTENSIBLE* out_fmt
) {
    WAVEFORMATEXTENSIBLE cands[8] = {
        make_ext_fmt(sr, ch, 32, 32, true),
        make_ext_fmt(sr, ch, 32, 32, false),
        make_ext_fmt(sr, ch, 32, 24, false),
        make_ext_fmt(sr, ch, 24, 24, false),
        make_ext_fmt(sr, ch, 16, 16, false),
        make_legacy_fmt(sr, ch, 32, true),
        make_legacy_fmt(sr, ch, 24, false),
        make_legacy_fmt(sr, ch, 16, false),
    };
    for (const auto& c : cands) {
        HRESULT hr = ac->IsFormatSupported(AUDCLNT_SHAREMODE_EXCLUSIVE, &c.Format, nullptr);
        if (hr == S_OK) {
            if (out_fmt) *out_fmt = c;
            return true;
        }
    }
    return false;
}

static bool pick_exclusive_format(
    IAudioClient* ac,
    uint32_t preferred_sr,
    uint16_t preferred_ch,
    WAVEFORMATEXTENSIBLE* out_fmt
) {
    uint32_t rates[7] = {
        preferred_sr > 0 ? preferred_sr : 48000,
        48000,
        44100,
        96000,
        88200,
        192000,
        176400
    };
    for (int r = 0; r < 7; r++) {
        uint32_t sr = rates[r];
        bool dup = false;
        for (int prev = 0; prev < r; prev++) {
            if (rates[prev] == sr) {
                dup = true;
                break;
            }
        }
        if (dup) continue;
        if (supports_exclusive_fmt_for_ch(ac, sr, 2, out_fmt)) return true;
        if (preferred_ch >= 1 && preferred_ch != 2 && preferred_ch <= 16) {
            if (supports_exclusive_fmt_for_ch(ac, sr, preferred_ch, out_fmt)) return true;
        }
        if (preferred_ch != 1 && supports_exclusive_fmt_for_ch(ac, sr, 1, out_fmt)) return true;
    }
    return false;
}

static uint32_t query_exclusive_rates_mask(IMMDevice* dev) {
    uint32_t mask = 0;
    IAudioClient* ac = nullptr;
    if (FAILED(dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&ac))) || !ac) {
        return 0;
    }
    uint16_t pref_ch = 2;
    WAVEFORMATEX* mixFmt = nullptr;
    if (SUCCEEDED(ac->GetMixFormat(&mixFmt)) && mixFmt) {
        pref_ch = mixFmt->nChannels;
        CoTaskMemFree(mixFmt);
    }
    for (int i = 0; i < 6; i++) {
        uint32_t sr = kStandardRates[i];
        bool ok = supports_exclusive_fmt_for_ch(ac, sr, 2, nullptr)
               || (pref_ch >= 1 && pref_ch != 2 && pref_ch <= 16 && supports_exclusive_fmt_for_ch(ac, sr, pref_ch, nullptr))
               || (pref_ch != 1 && supports_exclusive_fmt_for_ch(ac, sr, 1, nullptr));
        if (ok) {
            mask |= (1u << i);
        }
    }
    ac->Release();
    return mask;
}

static HRESULT init_exclusive_client(
    IMMDevice* dev,
    IAudioClient** io_ac,
    const WAVEFORMATEX* fmt,
    uint32_t sr,
    uint32_t requested_frames,
    uint32_t* out_min_hw
) {
    REFERENCE_TIME defT = 0, minT = 0;
    (*io_ac)->GetDevicePeriod(&defT, &minT);
    *out_min_hw = static_cast<uint32_t>(
        std::max<double>(16.0, std::round((minT * static_cast<double>(sr)) / 10000000.0))
    );

    auto reactivate = [&]() -> HRESULT {
        if (*io_ac) {
            (*io_ac)->Release();
            *io_ac = nullptr;
        }
        return dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(io_ac));
    };

    auto try_once = [&](REFERENCE_TIME hns) -> HRESULT {
        HRESULT hr = (*io_ac)->Initialize(
            AUDCLNT_SHAREMODE_EXCLUSIVE,
            AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
            hns,
            hns,
            fmt,
            nullptr
        );
        if (hr == AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED) {
            UINT32 aligned = 0;
            (*io_ac)->GetBufferSize(&aligned);
            hr = reactivate();
            if (SUCCEEDED(hr) && *io_ac && aligned > 0) {
                REFERENCE_TIME hnsAligned = static_cast<REFERENCE_TIME>(
                    std::llround((10000000.0 * aligned) / sr)
                );
                hr = (*io_ac)->Initialize(
                    AUDCLNT_SHAREMODE_EXCLUSIVE,
                    AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                    hnsAligned,
                    hnsAligned,
                    fmt,
                    nullptr
                );
            }
        }
        return hr;
    };

    uint32_t reqF = requested_frames > 0 ? requested_frames : *out_min_hw;
    REFERENCE_TIME hnsReq = static_cast<REFERENCE_TIME>(std::llround((10000000.0 * reqF) / sr));
    if (hnsReq < minT) hnsReq = minT;

    HRESULT hr = try_once(hnsReq);
    if (hr == AUDCLNT_E_INVALID_DEVICE_PERIOD || hr == E_INVALIDARG) {
        if (minT > 0) {
            REFERENCE_TIME mult = std::max<REFERENCE_TIME>(1, (hnsReq + minT / 2) / minT);
            REFERENCE_TIME hnsSnapped = mult * minT;
            if (SUCCEEDED(reactivate())) {
                hr = try_once(hnsSnapped);
            }
        }
        if ((hr == AUDCLNT_E_INVALID_DEVICE_PERIOD || hr == E_INVALIDARG) && minT > 0) {
            if (SUCCEEDED(reactivate())) {
                hr = try_once(minT);
            }
        }
        if ((hr == AUDCLNT_E_INVALID_DEVICE_PERIOD || hr == E_INVALIDARG) && defT > 0) {
            if (SUCCEEDED(reactivate())) {
                hr = try_once(defT);
            }
        }
    }
    return hr;
}

static void read_frames_to_stereo_f32(
    const uint8_t* src,
    uint32_t frames,
    uint16_t ch,
    SampleFmt fmt,
    float* out_l,
    float* out_r
) {
    if (ch == 0 || frames == 0) return;
    if (fmt == SampleFmt::Float32) {
        const float* f = reinterpret_cast<const float*>(src);
        for (uint32_t i = 0; i < frames; i++) {
            float l = f[i * ch];
            float r = (ch >= 2) ? f[i * ch + 1] : l;
            out_l[i] = l;
            out_r[i] = r;
        }
    } else if (fmt == SampleFmt::Int16) {
        const int16_t* s = reinterpret_cast<const int16_t*>(src);
        constexpr float inv = 1.0f / 32768.0f;
        for (uint32_t i = 0; i < frames; i++) {
            float l = static_cast<float>(s[i * ch]) * inv;
            float r = (ch >= 2) ? static_cast<float>(s[i * ch + 1]) * inv : l;
            out_l[i] = l;
            out_r[i] = r;
        }
    } else if (fmt == SampleFmt::Int32) {
        const int32_t* s = reinterpret_cast<const int32_t*>(src);
        constexpr float inv = 1.0f / 2147483648.0f;
        for (uint32_t i = 0; i < frames; i++) {
            float l = static_cast<float>(s[i * ch]) * inv;
            float r = (ch >= 2) ? static_cast<float>(s[i * ch + 1]) * inv : l;
            out_l[i] = l;
            out_r[i] = r;
        }
    } else {
        constexpr float inv = 1.0f / 2147483648.0f;
        const uint32_t stride = static_cast<uint32_t>(ch) * 3;
        for (uint32_t i = 0; i < frames; i++) {
            const uint8_t* p0 = src + i * stride;
            int32_t v0 = (static_cast<int32_t>(p0[0]) << 8)
                       | (static_cast<int32_t>(p0[1]) << 16)
                       | (static_cast<int32_t>(static_cast<int8_t>(p0[2])) << 24);
            float l = static_cast<float>(v0) * inv;
            float r = l;
            if (ch >= 2) {
                const uint8_t* p1 = p0 + 3;
                int32_t v1 = (static_cast<int32_t>(p1[0]) << 8)
                           | (static_cast<int32_t>(p1[1]) << 16)
                           | (static_cast<int32_t>(static_cast<int8_t>(p1[2])) << 24);
                r = static_cast<float>(v1) * inv;
            }
            out_l[i] = l;
            out_r[i] = r;
        }
    }
}

static void write_stereo_f32_to_frames(
    const float* in_l,
    const float* in_r,
    uint32_t frames,
    uint16_t ch,
    SampleFmt fmt,
    uint8_t* dst
) {
    if (ch == 0 || frames == 0) return;
    if (fmt == SampleFmt::Float32) {
        float* f = reinterpret_cast<float*>(dst);
        for (uint32_t i = 0; i < frames; i++) {
            float l = in_l[i];
            float r = in_r[i];
            if (ch == 1) {
                f[i] = (l + r) * 0.5f;
            } else {
                f[i * ch] = l;
                f[i * ch + 1] = r;
                for (uint16_t c = 2; c < ch; c++) f[i * ch + c] = 0.0f;
            }
        }
    } else if (fmt == SampleFmt::Int16) {
        int16_t* s = reinterpret_cast<int16_t*>(dst);
        for (uint32_t i = 0; i < frames; i++) {
            float l = std::clamp(in_l[i], -1.0f, 1.0f);
            float r = std::clamp(in_r[i], -1.0f, 1.0f);
            if (ch == 1) {
                s[i] = static_cast<int16_t>(((l + r) * 0.5f) * 32767.0f);
            } else {
                s[i * ch] = static_cast<int16_t>(l * 32767.0f);
                s[i * ch + 1] = static_cast<int16_t>(r * 32767.0f);
                for (uint16_t c = 2; c < ch; c++) s[i * ch + c] = 0;
            }
        }
    } else if (fmt == SampleFmt::Int32) {
        int32_t* s = reinterpret_cast<int32_t*>(dst);
        for (uint32_t i = 0; i < frames; i++) {
            double l = std::clamp(static_cast<double>(in_l[i]), -1.0, 1.0);
            double r = std::clamp(static_cast<double>(in_r[i]), -1.0, 1.0);
            if (ch == 1) {
                s[i] = static_cast<int32_t>(((l + r) * 0.5) * 2147483647.0);
            } else {
                s[i * ch] = static_cast<int32_t>(l * 2147483647.0);
                s[i * ch + 1] = static_cast<int32_t>(r * 2147483647.0);
                for (uint16_t c = 2; c < ch; c++) s[i * ch + c] = 0;
            }
        }
    } else {
        const uint32_t stride = static_cast<uint32_t>(ch) * 3;
        std::memset(dst, 0, static_cast<size_t>(frames) * stride);
        for (uint32_t i = 0; i < frames; i++) {
            float l = std::clamp(in_l[i], -1.0f, 1.0f);
            float r = std::clamp(in_r[i], -1.0f, 1.0f);
            uint8_t* p0 = dst + i * stride;
            if (ch == 1) {
                int32_t v = static_cast<int32_t>(((l + r) * 0.5f) * 8388607.0f);
                p0[0] = static_cast<uint8_t>(v & 0xFF);
                p0[1] = static_cast<uint8_t>((v >> 8) & 0xFF);
                p0[2] = static_cast<uint8_t>((v >> 16) & 0xFF);
            } else {
                int32_t vl = static_cast<int32_t>(l * 8388607.0f);
                int32_t vr = static_cast<int32_t>(r * 8388607.0f);
                p0[0] = static_cast<uint8_t>(vl & 0xFF);
                p0[1] = static_cast<uint8_t>((vl >> 8) & 0xFF);
                p0[2] = static_cast<uint8_t>((vl >> 16) & 0xFF);
                uint8_t* p1 = p0 + 3;
                p1[0] = static_cast<uint8_t>(vr & 0xFF);
                p1[1] = static_cast<uint8_t>((vr >> 8) & 0xFF);
                p1[2] = static_cast<uint8_t>((vr >> 16) & 0xFF);
            }
        }
    }
}

static HRESULT open_endpoint(
    IMMDeviceEnumerator* enumerator,
    EDataFlow flow,
    const char* device_id_utf8,
    IMMDevice** out_dev
) {
    if (device_id_utf8 && device_id_utf8[0]) {
        std::wstring wid = utf8_to_wide(device_id_utf8);
        if (!wid.empty()) {
            HRESULT hr = enumerator->GetDevice(wid.c_str(), out_dev);
            if (SUCCEEDED(hr) && *out_dev) return hr;
        }
    }
    return enumerator->GetDefaultAudioEndpoint(flow, eConsole, out_dev);
}

static void query_shared_periods(
    IMMDevice* dev,
    uint32_t* out_sr,
    uint32_t* out_min,
    uint32_t* out_def,
    uint32_t* out_max
) {
    *out_sr = 48000;
    *out_min = 480;
    *out_def = 480;
    *out_max = 480;

    IAudioClient3* ac3 = nullptr;
    if (SUCCEEDED(dev->Activate(__uuidof(IAudioClient3), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&ac3))) && ac3) {
        WAVEFORMATEX* wfx = nullptr;
        if (SUCCEEDED(ac3->GetMixFormat(&wfx)) && wfx) {
            *out_sr = wfx->nSamplesPerSec;
            UINT32 defP = 0, fundP = 0, minP = 0, maxP = 0;
            if (SUCCEEDED(ac3->GetSharedModeEnginePeriod(wfx, &defP, &fundP, &minP, &maxP))) {
                *out_min = minP;
                *out_def = defP;
                *out_max = maxP;
            }
            CoTaskMemFree(wfx);
        }
        ac3->Release();
        return;
    }

    IAudioClient* ac = nullptr;
    if (SUCCEEDED(dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&ac))) && ac) {
        WAVEFORMATEX* wfx = nullptr;
        if (SUCCEEDED(ac->GetMixFormat(&wfx)) && wfx) {
            *out_sr = wfx->nSamplesPerSec;
            REFERENCE_TIME defT = 0, minT = 0;
            if (SUCCEEDED(ac->GetDevicePeriod(&defT, &minT))) {
                *out_def = static_cast<uint32_t>(std::max<double>(1.0, (defT * (*out_sr)) / 10000000.0));
                *out_min = static_cast<uint32_t>(std::max<double>(1.0, (minT * (*out_sr)) / 10000000.0));
                *out_max = *out_def;
            }
            CoTaskMemFree(wfx);
        }
        ac->Release();
    }
}

} // namespace

struct AuraWasapiDevice {
    std::atomic<bool> running{true};
    std::thread worker;
};

int32_t aura_wasapi_list_endpoints(
    bool is_capture,
    AuraWasapiEndpoint* out_list,
    int32_t max_count
) {
    if (!out_list || max_count <= 0) return 0;
    ComThreadGuard com(COINIT_APARTMENTTHREADED);

    IMMDeviceEnumerator* enumerator = nullptr;
    HRESULT hr = CoCreateInstance(
        __uuidof(MMDeviceEnumerator),
        nullptr,
        CLSCTX_ALL,
        __uuidof(IMMDeviceEnumerator),
        reinterpret_cast<void**>(&enumerator)
    );
    if (FAILED(hr) || !enumerator) return 0;

    EDataFlow flow = is_capture ? eCapture : eRender;

    std::wstring def_id;
    IMMDevice* def_dev = nullptr;
    if (SUCCEEDED(enumerator->GetDefaultAudioEndpoint(flow, eConsole, &def_dev)) && def_dev) {
        LPWSTR pwsz = nullptr;
        if (SUCCEEDED(def_dev->GetId(&pwsz)) && pwsz) {
            def_id = pwsz;
            CoTaskMemFree(pwsz);
        }
        def_dev->Release();
    }

    IMMDeviceCollection* col = nullptr;
    hr = enumerator->EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, &col);
    if (FAILED(hr) || !col) {
        enumerator->Release();
        return 0;
    }

    UINT count = 0;
    col->GetCount(&count);
    int32_t written = 0;

    for (UINT i = 0; i < count && written < max_count; i++) {
        IMMDevice* dev = nullptr;
        if (FAILED(col->Item(i, &dev)) || !dev) continue;

        AuraWasapiEndpoint ep{};
        LPWSTR pwsz = nullptr;
        if (SUCCEEDED(dev->GetId(&pwsz)) && pwsz) {
            ep.is_default = (!def_id.empty() && def_id == pwsz);
            copy_utf8_from_wide(pwsz, ep.id, sizeof(ep.id));
            CoTaskMemFree(pwsz);
        }

        IPropertyStore* store = nullptr;
        if (SUCCEEDED(dev->OpenPropertyStore(STGM_READ, &store)) && store) {
            PROPVARIANT pv;
            PropVariantInit(&pv);
            if (SUCCEEDED(store->GetValue(PKEY_Device_FriendlyName, &pv)) && pv.vt == VT_LPWSTR) {
                copy_utf8_from_wide(pv.pwszVal, ep.name, sizeof(ep.name));
            } else {
                std::snprintf(ep.name, sizeof(ep.name), "Audio Device %u", i + 1);
            }
            PropVariantClear(&pv);
            store->Release();
        } else {
            std::snprintf(ep.name, sizeof(ep.name), "Audio Device %u", i + 1);
        }

        query_shared_periods(
            dev,
            &ep.sample_rate,
            &ep.min_shared_frames,
            &ep.default_shared_frames,
            &ep.max_shared_frames
        );
        ep.exclusive_rates_mask = query_exclusive_rates_mask(dev);

        out_list[written++] = ep;
        dev->Release();
    }

    col->Release();
    enumerator->Release();
    return written;
}

AuraWasapiDevice* aura_wasapi_start_render(
    const char* device_id_utf8,
    bool exclusive_mode,
    uint32_t requested_frames,
    uint32_t requested_sample_rate,
    AuraWasapiRenderCb cb,
    void* cb_ctx,
    uint32_t* out_sample_rate,
    uint32_t* out_buffer_frames,
    uint32_t* out_min_hw_frames,
    char* out_err,
    int32_t err_cap
) {
    if (!cb) {
        write_err(out_err, err_cap, "Render callback is null");
        return nullptr;
    }

    struct StartSync {
        std::mutex mtx;
        std::condition_variable cv;
        bool ready = false;
        bool ok = false;
        uint32_t sr = 48000;
        uint32_t buf_frames = 480;
        uint32_t min_hw = 480;
        char err[256]{};

        void notify_done(bool success) {
            {
                std::lock_guard<std::mutex> lk(mtx);
                ok = success;
                ready = true;
            }
            cv.notify_one();
        }
    };

    auto sync = std::make_shared<StartSync>();
    std::string dev_id_str = device_id_utf8 ? device_id_utf8 : "";
    auto* handle = new AuraWasapiDevice();

    handle->worker = std::thread([handle, sync, dev_id_str, exclusive_mode, requested_frames, requested_sample_rate, cb, cb_ctx]() {
        ComThreadGuard com(COINIT_MULTITHREADED);

        auto fail = [&](const char* msg, HRESULT hr = S_OK) {
            write_err(sync->err, sizeof(sync->err), msg, hr);
            sync->notify_done(false);
        };

        IMMDeviceEnumerator* enumerator = nullptr;
        HRESULT hr = CoCreateInstance(
            __uuidof(MMDeviceEnumerator),
            nullptr,
            CLSCTX_ALL,
            __uuidof(IMMDeviceEnumerator),
            reinterpret_cast<void**>(&enumerator)
        );
        if (FAILED(hr) || !enumerator) {
            fail("Failed to create MMDeviceEnumerator", hr);
            return;
        }

        IMMDevice* dev = nullptr;
        hr = open_endpoint(enumerator, eRender, dev_id_str.c_str(), &dev);
        enumerator->Release();
        if (FAILED(hr) || !dev) {
            fail("Render device not found", hr);
            return;
        }

        IAudioClient* ac = nullptr;
        IAudioClient3* ac3 = nullptr;
        WAVEFORMATEX* mixFmt = nullptr;
        WAVEFORMATEXTENSIBLE exclFmt{};
        SampleFmt sfmt = SampleFmt::Float32;
        uint16_t ch = 2;
        uint32_t sr = 48000;
        uint32_t min_hw = 480;
        bool use_excl = exclusive_mode;
        bool initialized = false;
        uint32_t period_frames = 480;

        if (use_excl) {
            hr = dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&ac));
            if (FAILED(hr) || !ac) {
                dev->Release();
                fail("Failed to activate IAudioClient (Exclusive)", hr);
                return;
            }
            uint32_t pref_sr = requested_sample_rate;
            uint16_t pref_ch = 2;
            if (SUCCEEDED(ac->GetMixFormat(&mixFmt)) && mixFmt) {
                if (pref_sr == 0) pref_sr = mixFmt->nSamplesPerSec;
                pref_ch = mixFmt->nChannels;
                CoTaskMemFree(mixFmt);
                mixFmt = nullptr;
            }
            if (!pick_exclusive_format(ac, pref_sr, pref_ch, &exclFmt)) {
                ac->Release();
                dev->Release();
                fail("No supported Exclusive audio format found on device");
                return;
            }
            sfmt = detect_sample_fmt(&exclFmt.Format, &ch, &sr);

            hr = init_exclusive_client(dev, &ac, &exclFmt.Format, sr, requested_frames, &min_hw);
            if (FAILED(hr) || !ac) {
                if (ac) ac->Release();
                dev->Release();
                fail("Exclusive mode rejected", hr);
                return;
            }
            initialized = true;
        } else {
            if (SUCCEEDED(dev->Activate(__uuidof(IAudioClient3), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&ac3))) && ac3) {
                if (SUCCEEDED(ac3->GetMixFormat(&mixFmt)) && mixFmt) {
                    sfmt = detect_sample_fmt(mixFmt, &ch, &sr);
                    UINT32 defP = 0, fundP = 0, minP = 0, maxP = 0;
                    if (SUCCEEDED(ac3->GetSharedModeEnginePeriod(mixFmt, &defP, &fundP, &minP, &maxP)) && minP > 0) {
                        min_hw = minP;
                        uint32_t target = (requested_frames > 0) ? requested_frames : minP;
                        if (target < minP) target = minP;
                        if (target > maxP) target = maxP;
                        if (fundP > 0) {
                            uint32_t steps = (target + fundP - 1) / fundP;
                            target = std::clamp(steps * fundP, minP, maxP);
                        }
                        hr = ac3->InitializeSharedAudioStream(AUDCLNT_STREAMFLAGS_EVENTCALLBACK, target, mixFmt, nullptr);
                        if (SUCCEEDED(hr)) {
                            ac = ac3;
                            ac3 = nullptr;
                            period_frames = target;
                            initialized = true;
                        }
                    }
                    if (!initialized) {
                        CoTaskMemFree(mixFmt);
                        mixFmt = nullptr;
                    }
                }
                if (ac3) {
                    ac3->Release();
                    ac3 = nullptr;
                }
            }

            if (!initialized) {
                hr = dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&ac));
                if (FAILED(hr) || !ac) {
                    dev->Release();
                    fail("Failed to activate IAudioClient (Shared)", hr);
                    return;
                }
                hr = ac->GetMixFormat(&mixFmt);
                if (FAILED(hr) || !mixFmt) {
                    ac->Release();
                    dev->Release();
                    fail("GetMixFormat failed", hr);
                    return;
                }
                sfmt = detect_sample_fmt(mixFmt, &ch, &sr);
                REFERENCE_TIME defT = 0, minT = 0;
                ac->GetDevicePeriod(&defT, &minT);
                min_hw = static_cast<uint32_t>(std::max<double>(1.0, (defT * sr) / 10000000.0));
                hr = ac->Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                    0,
                    0,
                    mixFmt,
                    nullptr
                );
                if (FAILED(hr)) {
                    CoTaskMemFree(mixFmt);
                    ac->Release();
                    dev->Release();
                    fail("IAudioClient::Initialize (Shared) failed", hr);
                    return;
                }
                period_frames = min_hw;
                initialized = true;
            }
            if (mixFmt) {
                CoTaskMemFree(mixFmt);
                mixFmt = nullptr;
            }
        }

        dev->Release();
        dev = nullptr;

        UINT32 bufFrames = 0;
        hr = ac->GetBufferSize(&bufFrames);
        if (FAILED(hr) || bufFrames == 0) {
            ac->Release();
            fail("GetBufferSize failed", hr);
            return;
        }

        HANDLE hEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        if (!hEvent) {
            ac->Release();
            fail("CreateEventW failed");
            return;
        }
        hr = ac->SetEventHandle(hEvent);
        if (FAILED(hr)) {
            CloseHandle(hEvent);
            ac->Release();
            fail("SetEventHandle failed", hr);
            return;
        }

        IAudioRenderClient* rc = nullptr;
        hr = ac->GetService(__uuidof(IAudioRenderClient), reinterpret_cast<void**>(&rc));
        if (FAILED(hr) || !rc) {
            CloseHandle(hEvent);
            ac->Release();
            fail("GetService(IAudioRenderClient) failed", hr);
            return;
        }

        // Pre-fill silence before Start()
        BYTE* preData = nullptr;
        if (SUCCEEDED(rc->GetBuffer(bufFrames, &preData)) && preData) {
            rc->ReleaseBuffer(bufFrames, AUDCLNT_BUFFERFLAGS_SILENT);
        }

        hr = ac->Start();
        if (FAILED(hr)) {
            rc->Release();
            CloseHandle(hEvent);
            ac->Release();
            fail("IAudioClient::Start failed", hr);
            return;
        }

        sync->sr = sr;
        sync->buf_frames = use_excl ? bufFrames : std::min(period_frames, bufFrames);
        sync->min_hw = min_hw;
        sync->notify_done(true);

        DWORD taskIdx = 0;
        HANDLE mmcss = AvSetMmThreadCharacteristicsW(L"Pro Audio", &taskIdx);
        if (mmcss) {
            AvSetMmThreadPriority(mmcss, AVRT_PRIORITY_CRITICAL);
        }

        std::vector<float> tmp_l(std::max<uint32_t>(4096, bufFrames));
        std::vector<float> tmp_r(std::max<uint32_t>(4096, bufFrames));

        while (handle->running.load(std::memory_order_acquire)) {
            DWORD w = WaitForSingleObject(hEvent, 200);
            if (!handle->running.load(std::memory_order_acquire)) break;
            if (w != WAIT_OBJECT_0) continue;

            UINT32 framesToWrite = bufFrames;
            if (!use_excl) {
                UINT32 padding = 0;
                hr = ac->GetCurrentPadding(&padding);
                if (FAILED(hr)) break;
                framesToWrite = (bufFrames > padding) ? (bufFrames - padding) : 0;
            }
            if (framesToWrite == 0) continue;
            if (framesToWrite > tmp_l.size()) {
                tmp_l.resize(framesToWrite);
                tmp_r.resize(framesToWrite);
            }

            BYTE* pData = nullptr;
            hr = rc->GetBuffer(framesToWrite, &pData);
            if (FAILED(hr) || !pData) {
                if (hr == AUDCLNT_E_DEVICE_INVALIDATED) break;
                continue;
            }

            std::fill_n(tmp_l.data(), framesToWrite, 0.0f);
            std::fill_n(tmp_r.data(), framesToWrite, 0.0f);
            cb(cb_ctx, tmp_l.data(), tmp_r.data(), framesToWrite, sr);
            write_stereo_f32_to_frames(tmp_l.data(), tmp_r.data(), framesToWrite, ch, sfmt, pData);
            rc->ReleaseBuffer(framesToWrite, 0);
        }

        if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
        ac->Stop();
        rc->Release();
        CloseHandle(hEvent);
        ac->Release();
    });

    {
        std::unique_lock<std::mutex> lk(sync->mtx);
        sync->cv.wait(lk, [&]() { return sync->ready; });
    }

    if (!sync->ok) {
        write_err(out_err, err_cap, sync->err);
        handle->running.store(false, std::memory_order_release);
        if (handle->worker.joinable()) handle->worker.join();
        delete handle;
        return nullptr;
    }

    if (out_sample_rate) *out_sample_rate = sync->sr;
    if (out_buffer_frames) *out_buffer_frames = sync->buf_frames;
    if (out_min_hw_frames) *out_min_hw_frames = sync->min_hw;
    return handle;
}

AuraWasapiDevice* aura_wasapi_start_capture(
    const char* device_id_utf8,
    bool exclusive_mode,
    bool loopback_mode,
    uint32_t requested_frames,
    uint32_t requested_sample_rate,
    AuraWasapiCaptureCb cb,
    void* cb_ctx,
    uint32_t* out_sample_rate,
    uint32_t* out_buffer_frames,
    uint32_t* out_min_hw_frames,
    char* out_err,
    int32_t err_cap
) {
    if (!cb) {
        write_err(out_err, err_cap, "Capture callback is null");
        return nullptr;
    }

    struct StartSync {
        std::mutex mtx;
        std::condition_variable cv;
        bool ready = false;
        bool ok = false;
        uint32_t sr = 48000;
        uint32_t buf_frames = 480;
        uint32_t min_hw = 480;
        char err[256]{};

        void notify_done(bool success) {
            {
                std::lock_guard<std::mutex> lk(mtx);
                ok = success;
                ready = true;
            }
            cv.notify_one();
        }
    };

    auto sync = std::make_shared<StartSync>();
    std::string dev_id_str = device_id_utf8 ? device_id_utf8 : "";
    auto* handle = new AuraWasapiDevice();

    handle->worker = std::thread([handle, sync, dev_id_str, exclusive_mode, loopback_mode, requested_frames, requested_sample_rate, cb, cb_ctx]() {
        ComThreadGuard com(COINIT_MULTITHREADED);

        auto fail = [&](const char* msg, HRESULT hr = S_OK) {
            write_err(sync->err, sizeof(sync->err), msg, hr);
            sync->notify_done(false);
        };

        IMMDeviceEnumerator* enumerator = nullptr;
        HRESULT hr = CoCreateInstance(
            __uuidof(MMDeviceEnumerator),
            nullptr,
            CLSCTX_ALL,
            __uuidof(IMMDeviceEnumerator),
            reinterpret_cast<void**>(&enumerator)
        );
        if (FAILED(hr) || !enumerator) {
            fail("Failed to create MMDeviceEnumerator", hr);
            return;
        }

        IMMDevice* dev = nullptr;
        hr = open_endpoint(enumerator, loopback_mode ? eRender : eCapture, dev_id_str.c_str(), &dev);
        enumerator->Release();
        if (FAILED(hr) || !dev) {
            fail("Input device not found", hr);
            return;
        }

        IAudioClient* ac = nullptr;
        IAudioClient3* ac3 = nullptr;
        WAVEFORMATEX* mixFmt = nullptr;
        WAVEFORMATEXTENSIBLE exclFmt{};
        SampleFmt sfmt = SampleFmt::Float32;
        uint16_t ch = 2;
        uint32_t sr = 48000;
        uint32_t min_hw = 480;
        uint32_t period_frames = 480;
        bool use_excl = exclusive_mode && !loopback_mode;
        bool use_event = true;
        bool initialized = false;

        if (use_excl) {
            hr = dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&ac));
            if (FAILED(hr) || !ac) {
                dev->Release();
                fail("Failed to activate IAudioClient (Capture Exclusive)", hr);
                return;
            }
            uint32_t pref_sr = requested_sample_rate;
            uint16_t pref_ch = 2;
            if (SUCCEEDED(ac->GetMixFormat(&mixFmt)) && mixFmt) {
                if (pref_sr == 0) pref_sr = mixFmt->nSamplesPerSec;
                pref_ch = mixFmt->nChannels;
                CoTaskMemFree(mixFmt);
                mixFmt = nullptr;
            }
            if (!pick_exclusive_format(ac, pref_sr, pref_ch, &exclFmt)) {
                ac->Release();
                dev->Release();
                fail("No supported Exclusive format for input device");
                return;
            }
            sfmt = detect_sample_fmt(&exclFmt.Format, &ch, &sr);

            hr = init_exclusive_client(dev, &ac, &exclFmt.Format, sr, requested_frames, &min_hw);
            if (FAILED(hr) || !ac) {
                if (ac) ac->Release();
                dev->Release();
                fail("Capture Exclusive mode rejected", hr);
                return;
            }
            initialized = true;
        } else {
            if (!loopback_mode && SUCCEEDED(dev->Activate(__uuidof(IAudioClient3), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&ac3))) && ac3) {
                if (SUCCEEDED(ac3->GetMixFormat(&mixFmt)) && mixFmt) {
                    sfmt = detect_sample_fmt(mixFmt, &ch, &sr);
                    UINT32 defP = 0, fundP = 0, minP = 0, maxP = 0;
                    if (SUCCEEDED(ac3->GetSharedModeEnginePeriod(mixFmt, &defP, &fundP, &minP, &maxP)) && minP > 0) {
                        min_hw = minP;
                        uint32_t target = (requested_frames > 0) ? requested_frames : minP;
                        if (target < minP) target = minP;
                        if (target > maxP) target = maxP;
                        if (fundP > 0) {
                            uint32_t steps = (target + fundP - 1) / fundP;
                            target = std::clamp(steps * fundP, minP, maxP);
                        }
                        hr = ac3->InitializeSharedAudioStream(AUDCLNT_STREAMFLAGS_EVENTCALLBACK, target, mixFmt, nullptr);
                        if (SUCCEEDED(hr)) {
                            ac = ac3;
                            ac3 = nullptr;
                            period_frames = target;
                            initialized = true;
                        }
                    }
                    if (!initialized) {
                        CoTaskMemFree(mixFmt);
                        mixFmt = nullptr;
                    }
                }
                if (ac3) {
                    ac3->Release();
                    ac3 = nullptr;
                }
            }

            if (!initialized) {
                hr = dev->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&ac));
                if (FAILED(hr) || !ac) {
                    dev->Release();
                    fail("Failed to activate IAudioClient (Capture)", hr);
                    return;
                }
                hr = ac->GetMixFormat(&mixFmt);
                if (FAILED(hr) || !mixFmt) {
                    ac->Release();
                    dev->Release();
                    fail("Capture GetMixFormat failed", hr);
                    return;
                }
                sfmt = detect_sample_fmt(mixFmt, &ch, &sr);
                REFERENCE_TIME defT = 0, minT = 0;
                ac->GetDevicePeriod(&defT, &minT);
                min_hw = static_cast<uint32_t>(std::max<double>(1.0, (defT * sr) / 10000000.0));
                DWORD flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK | (loopback_mode ? AUDCLNT_STREAMFLAGS_LOOPBACK : 0);
                hr = ac->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0, mixFmt, nullptr);
                if (FAILED(hr) && loopback_mode) {
                    use_event = false;
                    hr = ac->Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, 400000, 0, mixFmt, nullptr);
                }
                if (FAILED(hr)) {
                    CoTaskMemFree(mixFmt);
                    ac->Release();
                    dev->Release();
                    fail("Capture IAudioClient::Initialize failed", hr);
                    return;
                }
                period_frames = min_hw;
                initialized = true;
            }
            if (mixFmt) {
                CoTaskMemFree(mixFmt);
                mixFmt = nullptr;
            }
        }

        dev->Release();
        dev = nullptr;

        UINT32 bufFrames = 0;
        ac->GetBufferSize(&bufFrames);

        HANDLE hEvent = nullptr;
        if (use_event) {
            hEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
            if (!hEvent || FAILED(ac->SetEventHandle(hEvent))) {
                if (hEvent) CloseHandle(hEvent);
                ac->Release();
                fail("Capture SetEventHandle failed");
                return;
            }
        }

        IAudioCaptureClient* cc = nullptr;
        hr = ac->GetService(__uuidof(IAudioCaptureClient), reinterpret_cast<void**>(&cc));
        if (FAILED(hr) || !cc) {
            if (hEvent) CloseHandle(hEvent);
            ac->Release();
            fail("GetService(IAudioCaptureClient) failed", hr);
            return;
        }

        hr = ac->Start();
        if (FAILED(hr)) {
            cc->Release();
            if (hEvent) CloseHandle(hEvent);
            ac->Release();
            fail("Capture Start failed", hr);
            return;
        }

        sync->sr = sr;
        sync->buf_frames = use_excl ? bufFrames : std::min(period_frames, bufFrames);
        sync->min_hw = min_hw;
        sync->notify_done(true);

        DWORD taskIdx = 0;
        HANDLE mmcss = AvSetMmThreadCharacteristicsW(L"Pro Audio", &taskIdx);
        if (mmcss) {
            AvSetMmThreadPriority(mmcss, AVRT_PRIORITY_CRITICAL);
        }

        std::vector<float> tmp_l(4096);
        std::vector<float> tmp_r(4096);

        while (handle->running.load(std::memory_order_acquire)) {
            if (use_event) {
                DWORD w = WaitForSingleObject(hEvent, 100);
                if (!handle->running.load(std::memory_order_acquire)) break;
                if (w != WAIT_OBJECT_0) continue;
            } else {
                Sleep(4);
                if (!handle->running.load(std::memory_order_acquire)) break;
            }

            UINT32 packetFrames = 0;
            while (SUCCEEDED(cc->GetNextPacketSize(&packetFrames)) && packetFrames > 0) {
                BYTE* pData = nullptr;
                UINT32 numFrames = 0;
                DWORD flags = 0;
                hr = cc->GetBuffer(&pData, &numFrames, &flags, nullptr, nullptr);
                if (FAILED(hr)) break;

                if (numFrames > 0) {
                    if (numFrames > tmp_l.size()) {
                        tmp_l.resize(numFrames);
                        tmp_r.resize(numFrames);
                    }
                    if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) || !pData) {
                        std::fill_n(tmp_l.data(), numFrames, 0.0f);
                        std::fill_n(tmp_r.data(), numFrames, 0.0f);
                    } else {
                        read_frames_to_stereo_f32(pData, numFrames, ch, sfmt, tmp_l.data(), tmp_r.data());
                    }
                    cb(cb_ctx, tmp_l.data(), tmp_r.data(), numFrames, sr);
                }
                cc->ReleaseBuffer(numFrames);
            }
        }

        if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
        ac->Stop();
        cc->Release();
        if (hEvent) CloseHandle(hEvent);
        ac->Release();
    });

    {
        std::unique_lock<std::mutex> lk(sync->mtx);
        sync->cv.wait(lk, [&]() { return sync->ready; });
    }

    if (!sync->ok) {
        write_err(out_err, err_cap, sync->err);
        handle->running.store(false, std::memory_order_release);
        if (handle->worker.joinable()) handle->worker.join();
        delete handle;
        return nullptr;
    }

    if (out_sample_rate) *out_sample_rate = sync->sr;
    if (out_buffer_frames) *out_buffer_frames = sync->buf_frames;
    if (out_min_hw_frames) *out_min_hw_frames = sync->min_hw;
    return handle;
}

void aura_wasapi_stop_and_destroy(AuraWasapiDevice* dev) {
    if (!dev) return;
    dev->running.store(false, std::memory_order_release);
    if (dev->worker.joinable()) {
        dev->worker.join();
    }
    delete dev;
}