#ifndef _USE_MATH_DEFINES
#define _USE_MATH_DEFINES
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include "stretch_bridge.h"

#include <algorithm>
#include <cmath>
#include <complex>
#include <cstdint>
#include <cstring>
#include <vector>

#include "signalsmith-stretch/signalsmith-stretch.h"

namespace {

inline void read_sample_at(
    const float* src_l,
    const float* src_r,
    int32_t src_len,
    int64_t idx,
    bool loop_playback,
    int32_t loop_start,
    int32_t loop_end,
    bool ping_pong,
    float& out_l,
    float& out_r
) {
    if (src_len <= 0 || !src_l || !src_r) {
        out_l = 0.0f;
        out_r = 0.0f;
        return;
    }

    if (!loop_playback) {
        if (idx < 0 || idx >= src_len) {
            out_l = 0.0f;
            out_r = 0.0f;
            return;
        }
        out_l = src_l[idx];
        out_r = src_r[idx];
        return;
    }

    int32_t ls = std::clamp(loop_start, 0, src_len - 1);
    int32_t le = std::clamp(loop_end, ls + 1, src_len);
    int64_t span = static_cast<int64_t>(le - ls);

    if (idx < ls) {
        if (idx < 0) {
            out_l = 0.0f;
            out_r = 0.0f;
        } else {
            out_l = src_l[idx];
            out_r = src_r[idx];
        }
        return;
    }

    int64_t rel = idx - ls;
    if (!ping_pong || span <= 1) {
        int64_t pos = ls + (rel % span);
        out_l = src_l[pos];
        out_r = src_r[pos];
    } else {
        int64_t period = span * 2 - 2;
        int64_t m = rel % period;
        int64_t pos = (m < span) ? (ls + m) : (ls + (period - m));
        out_l = src_l[pos];
        out_r = src_r[pos];
    }
}

} // namespace

struct AuraStretchHandle {
    signalsmith::stretch::SignalsmithStretch<float> stretch;
    std::vector<float> inBufL;
    std::vector<float> inBufR;
    int configuredSr = 0;
    double logicalSrcPos = 0.0; // позиция ВЫХОДА (для engine.rs)
    double inputReadPos = 0.0;  // позиция ВХОДА (после outputSeek!)
    double lastPitchRatio = -1.0;
    double lastSrRatio = -1.0;
    bool lastFormants = false;

    AuraStretchHandle() {
        inBufL.reserve(65536);
        inBufR.reserve(65536);
        ensure_configured(48000.0);
    }

    void ensure_configured(double src_sample_rate) {
        int sr = std::clamp(static_cast<int>(std::llround(src_sample_rate)), 8000, 192000);
        if (configuredSr != sr) {
            configuredSr = sr;
            // splitComputation=false для точного outputSeek без двойного стыка
            // Компактное окно ~48 мс / шаг 12 мс — в 2.5x меньше задержка и чётче атаки
            int block = std::clamp(static_cast<int>(std::llround(sr * 0.048)), 512, 8192);
            int interval = std::clamp(block / 4, 128, 2048);
            stretch.configure(2, block, interval, false);
            lastPitchRatio = -1.0;
        }
    }

    void apply_pitch_and_formants(
        double pitch_ratio,
        double src_sample_rate,
        double host_sample_rate,
        bool preserve_formants
    ) {
        double sr_ratio = (src_sample_rate > 1.0 && host_sample_rate > 1.0)
            ? (src_sample_rate / host_sample_rate)
            : 1.0;
        if (std::fabs(pitch_ratio - lastPitchRatio) < 1e-5
            && std::fabs(sr_ratio - lastSrRatio) < 1e-5
            && preserve_formants == lastFormants) {
            return;
        }
        lastPitchRatio = pitch_ratio;
        lastSrRatio = sr_ratio;
        lastFormants = preserve_formants;

        double raw_mult = std::clamp(pitch_ratio * sr_ratio, 0.08, 12.0);
        if (std::fabs(raw_mult - 1.0) < 1e-4) {
            // Точный bypass частотного мэппинга (родной прозрачный путь Signalsmith)
            stretch.setTransposeFactor(1.0f, 0.0f);
        } else {
            float tonality_limit = static_cast<float>(8000.0 / std::max(8000.0, src_sample_rate));
            stretch.setTransposeFactor(static_cast<float>(raw_mult), tonality_limit);
        }

        if (preserve_formants) {
            stretch.setFormantFactor(static_cast<float>(std::clamp(sr_ratio, 0.25, 4.0)), true);
        } else {
            stretch.setFormantFactor(1.0f, false);
        }
    }
};

AuraStretchHandle* aura_stretch_create(void) {
    return new AuraStretchHandle();
}

void aura_stretch_destroy(AuraStretchHandle* h) {
    delete h;
}

void aura_stretch_reset(AuraStretchHandle* h) {
    if (!h) return;
    h->stretch.reset();
    h->logicalSrcPos = 0.0;
    h->inputReadPos = 0.0;
}

void aura_stretch_seek(
    AuraStretchHandle* h,
    const float* src_l,
    const float* src_r,
    int32_t src_len,
    double src_pos,
    double time_ratio,
    double pitch_ratio,
    double src_sample_rate,
    double host_sample_rate,
    bool preserve_formants
) {
    if (!h) return;
    h->ensure_configured(src_sample_rate);
    h->apply_pitch_and_formants(pitch_ratio, src_sample_rate, host_sample_rate, preserve_formants);

    double sr_ratio = (src_sample_rate > 1.0 && host_sample_rate > 1.0)
        ? (src_sample_rate / host_sample_rate)
        : 1.0;
    double safe_time = std::clamp(time_ratio, 0.125, 8.0);
    double playback_rate = std::clamp(sr_ratio / safe_time, 0.08, 8.0);

    int input_lat = h->stretch.inputLatency();
    int seek_len = std::max(
        input_lat + 16,
        h->stretch.outputSeekLength(static_cast<float>(playback_rate))
    );
    seek_len = std::min(seek_len, 65536);

    h->inBufL.resize(static_cast<size_t>(seek_len));
    h->inBufR.resize(static_cast<size_t>(seek_len));

    int64_t base_idx = static_cast<int64_t>(std::llround(src_pos)) - input_lat;
    for (int i = 0; i < seek_len; ++i) {
        read_sample_at(
            src_l, src_r, src_len, base_idx + i,
            false, 0, src_len, false,
            h->inBufL[static_cast<size_t>(i)],
            h->inBufR[static_cast<size_t>(i)]
        );
    }

    float* in_ptrs[2] = { h->inBufL.data(), h->inBufR.data() };
    h->stretch.outputSeek(in_ptrs, seek_len);

    // КРИТИЧНО: outputSeek уже скормил [base_idx .. base_idx + seek_len) во вход!
    h->logicalSrcPos = src_pos;
    h->inputReadPos = static_cast<double>(base_idx + seek_len);
}

int32_t aura_stretch_render(
    AuraStretchHandle* h,
    const float* src_l,
    const float* src_r,
    int32_t src_len,
    double src_sample_rate,
    double host_sample_rate,
    double time_ratio,
    double pitch_ratio,
    bool preserve_formants,
    bool loop_playback,
    int32_t loop_start,
    int32_t loop_end,
    bool ping_pong,
    float* out_l,
    float* out_r,
    int32_t out_frames
) {
    if (!h || !out_l || !out_r || out_frames <= 0) return 0;
    if (!src_l || !src_r || src_len <= 0) {
        std::memset(out_l, 0, static_cast<size_t>(out_frames) * sizeof(float));
        std::memset(out_r, 0, static_cast<size_t>(out_frames) * sizeof(float));
        return 0;
    }

    h->ensure_configured(src_sample_rate);
    h->apply_pitch_and_formants(pitch_ratio, src_sample_rate, host_sample_rate, preserve_formants);

    double sr_ratio = (src_sample_rate > 1.0 && host_sample_rate > 1.0)
        ? (src_sample_rate / host_sample_rate)
        : 1.0;
    double safe_time = std::clamp(time_ratio, 0.125, 8.0);
    double exact_in = static_cast<double>(out_frames) * (sr_ratio / safe_time);

    int64_t cur_in_i = static_cast<int64_t>(std::floor(h->inputReadPos));
    double next_in = h->inputReadPos + exact_in;
    int64_t end_in_i = static_cast<int64_t>(std::floor(next_in));
    int32_t in_count = static_cast<int32_t>(std::clamp<int64_t>(end_in_i - cur_in_i, 0, 65536));

    if (in_count > 0) {
        h->inBufL.resize(static_cast<size_t>(in_count));
        h->inBufR.resize(static_cast<size_t>(in_count));
        for (int32_t i = 0; i < in_count; ++i) {
            read_sample_at(
                src_l, src_r, src_len, cur_in_i + i,
                loop_playback, loop_start, loop_end, ping_pong,
                h->inBufL[static_cast<size_t>(i)],
                h->inBufR[static_cast<size_t>(i)]
            );
        }
    } else if (h->inBufL.empty()) {
        h->inBufL.resize(1, 0.0f);
        h->inBufR.resize(1, 0.0f);
    }

    float* in_ptrs[2] = { h->inBufL.data(), h->inBufR.data() };
    float* out_ptrs[2] = { out_l, out_r };
    h->stretch.process(in_ptrs, in_count, out_ptrs, out_frames);

    for (int32_t i = 0; i < out_frames; ++i) {
        if (!std::isfinite(out_l[i])) out_l[i] = 0.0f;
        else out_l[i] = std::clamp(out_l[i], -4.0f, 4.0f);
        if (!std::isfinite(out_r[i])) out_r[i] = 0.0f;
        else out_r[i] = std::clamp(out_r[i], -4.0f, 4.0f);
    }

double start_logical = h->logicalSrcPos;
    h->inputReadPos = next_in;
    h->logicalSrcPos += exact_in;

    if (!loop_playback && static_cast<int64_t>(std::floor(start_logical)) >= src_len) {
        return 0;
    }
    return out_frames;
}

double aura_stretch_current_src_pos(const AuraStretchHandle* h) {
    return h ? h->logicalSrcPos : 0.0;
}