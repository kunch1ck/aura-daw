#pragma once
#include <stdint.h>
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct AuraWasapiDevice AuraWasapiDevice;

typedef struct AuraWasapiEndpoint {
    char id[256];
    char name[256];
    bool is_default;
    uint32_t sample_rate;
    uint32_t min_shared_frames;
    uint32_t default_shared_frames;
    uint32_t max_shared_frames;
    uint32_t exclusive_rates_mask;
} AuraWasapiEndpoint;

typedef void (*AuraWasapiRenderCb)(
    void* ctx,
    float* out_l,
    float* out_r,
    uint32_t frames,
    uint32_t sample_rate
);

typedef void (*AuraWasapiCaptureCb)(
    void* ctx,
    const float* in_l,
    const float* in_r,
    uint32_t frames,
    uint32_t sample_rate
);

int32_t aura_wasapi_list_endpoints(
    bool is_capture,
    AuraWasapiEndpoint* out_list,
    int32_t max_count
);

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
);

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
);

void aura_wasapi_stop_and_destroy(AuraWasapiDevice* dev);

#ifdef __cplusplus
}
#endif