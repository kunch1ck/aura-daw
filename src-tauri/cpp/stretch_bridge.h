#pragma once
#include <stdint.h>
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct AuraStretchHandle AuraStretchHandle;

AuraStretchHandle* aura_stretch_create(void);
void aura_stretch_destroy(AuraStretchHandle* h);
void aura_stretch_reset(AuraStretchHandle* h);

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
);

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
);

double aura_stretch_current_src_pos(const AuraStretchHandle* h);

#ifdef __cplusplus
}
#endif