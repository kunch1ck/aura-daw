#pragma once
#include <stdint.h>
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct AuraVst3Handle AuraVst3Handle;

typedef struct AuraVst3NoteEvent {
    uint32_t time;
    bool is_on;
    uint8_t key;
    float velocity;
} AuraVst3NoteEvent;

typedef void (*AuraVst3ScanCb)(
    void* user_data,
    const char* class_id,
    const char* name,
    const char* vendor,
    bool is_instrument
);

typedef void (*AuraVst3ResizeCb)(void* ctx, uint32_t width, uint32_t height);

void aura_vst3_inspect_file(const char* path_utf8, AuraVst3ScanCb cb, void* user_data);

AuraVst3Handle* aura_vst3_load(
    const char* path_utf8,
    const char* class_id_utf8,
    double sample_rate,
    int32_t max_frames,
    bool* out_has_audio_in,
    bool* out_has_audio_out
);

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
);

bool aura_vst3_prepare_gui(
    AuraVst3Handle* handle,
    uint32_t* out_w,
    uint32_t* out_h,
    bool* out_resizable
);

bool aura_vst3_open_gui(
    AuraVst3Handle* handle,
    void* hwnd,
    float scale_factor,
    uint32_t* out_w,
    uint32_t* out_h,
    bool* out_resizable,
    AuraVst3ResizeCb resize_cb,
    void* resize_ctx
);

void aura_vst3_resize_gui(AuraVst3Handle* handle, uint32_t* io_width, uint32_t* io_height);
void aura_vst3_close_gui(AuraVst3Handle* handle);
void aura_vst3_destroy(AuraVst3Handle* handle);

uint8_t* aura_vst3_get_state(AuraVst3Handle* handle, int32_t* out_len);
bool aura_vst3_set_state(AuraVst3Handle* handle, const uint8_t* data, int32_t len);
void aura_vst3_free_buf(uint8_t* ptr);

bool aura_vst3_set_sample_rate(AuraVst3Handle* handle, double sample_rate);

// Last Touched параметр + RT-модуляция из Modulation Matrix
bool aura_vst3_poll_last_touched(
    AuraVst3Handle* handle,
    uint32_t last_seen_seq,
    uint32_t* out_seq,
    uint32_t* out_param_id,
    double* out_val,
    char* out_name_buf,
    int32_t name_buf_cap
);
void aura_vst3_set_param_rt(AuraVst3Handle* handle, uint32_t param_id, double value);
void aura_vst3_sync_gui_params(AuraVst3Handle* handle);

uint32_t aura_vst3_get_latency(AuraVst3Handle* handle);
bool aura_vst3_take_latency_dirty(AuraVst3Handle* handle);

#ifdef __cplusplus
}
#endif