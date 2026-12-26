#![allow(dead_code)]

use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_void};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

use rtrb::{Consumer, Producer, RingBuffer};

#[repr(C)]
pub struct AuraWasapiDevice {
    _private: [u8; 0],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct AuraWasapiEndpointRaw {
    pub id: [c_char; 256],
    pub name: [c_char; 256],
    pub is_default: bool,
    pub sample_rate: u32,
    pub min_shared_frames: u32,
    pub default_shared_frames: u32,
    pub max_shared_frames: u32,
    pub exclusive_rates_mask: u32,
}

type RenderCb = unsafe extern "C" fn(
    ctx: *mut c_void,
    out_l: *mut f32,
    out_r: *mut f32,
    frames: u32,
    sample_rate: u32,
);

type CaptureCb = unsafe extern "C" fn(
    ctx: *mut c_void,
    in_l: *const f32,
    in_r: *const f32,
    frames: u32,
    sample_rate: u32,
);

unsafe extern "C" {
    fn aura_wasapi_list_endpoints(
        is_capture: bool,
        out_list: *mut AuraWasapiEndpointRaw,
        max_count: i32,
    ) -> i32;

    fn aura_wasapi_start_render(
        device_id_utf8: *const c_char,
        exclusive_mode: bool,
        requested_frames: u32,
        requested_sample_rate: u32,
        cb: RenderCb,
        cb_ctx: *mut c_void,
        out_sample_rate: *mut u32,
        out_buffer_frames: *mut u32,
        out_min_hw_frames: *mut u32,
        out_err: *mut c_char,
        err_cap: i32,
    ) -> *mut AuraWasapiDevice;

    fn aura_wasapi_start_capture(
        device_id_utf8: *const c_char,
        exclusive_mode: bool,
        loopback_mode: bool,
        requested_frames: u32,
        requested_sample_rate: u32,
        cb: CaptureCb,
        cb_ctx: *mut c_void,
        out_sample_rate: *mut u32,
        out_buffer_frames: *mut u32,
        out_min_hw_frames: *mut u32,
        out_err: *mut c_char,
        err_cap: i32,
    ) -> *mut AuraWasapiDevice;

    fn aura_wasapi_stop_and_destroy(dev: *mut AuraWasapiDevice);
}

#[derive(Debug, Clone)]
pub struct WasapiEndpointInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub sample_rate: u32,
    pub min_shared_frames: u32,
    pub default_shared_frames: u32,
    pub max_shared_frames: u32,
    pub exclusive_rates: Vec<u32>,
}

pub fn list_wasapi_endpoints(is_capture: bool) -> Vec<WasapiEndpointInfo> {
    let mut raw = [AuraWasapiEndpointRaw {
        id: [0; 256],
        name: [0; 256],
        is_default: false,
        sample_rate: 48000,
        min_shared_frames: 480,
        default_shared_frames: 480,
        max_shared_frames: 480,
        exclusive_rates_mask: 0,
    }; 64];

    const STD_RATES: [u32; 6] = [44100, 48000, 88200, 96000, 176400, 192000];

    let count = unsafe { aura_wasapi_list_endpoints(is_capture, raw.as_mut_ptr(), 64) };
    let mut out = Vec::new();
    for item in raw.iter().take(count.max(0) as usize) {
        let id = unsafe { CStr::from_ptr(item.id.as_ptr()) }
            .to_string_lossy()
            .into_owned();
        let name = unsafe { CStr::from_ptr(item.name.as_ptr()) }
            .to_string_lossy()
            .into_owned();
        let exclusive_rates = STD_RATES
            .iter()
            .copied()
            .enumerate()
            .filter_map(|(bit, rate)| {
                ((item.exclusive_rates_mask & (1 << bit)) != 0).then_some(rate)
            })
            .collect();
        out.push(WasapiEndpointInfo {
            id,
            name,
            is_default: item.is_default,
            sample_rate: item.sample_rate,
            min_shared_frames: item.min_shared_frames,
            default_shared_frames: item.default_shared_frames,
            max_shared_frames: item.max_shared_frames,
            exclusive_rates,
        });
    }
    out
}

#[derive(Clone)]
pub struct DriftShared {
    pub src_sr: Arc<AtomicU32>,
    pub target_fill: Arc<AtomicU32>,
    pub drift_ppm_bits: Arc<AtomicU32>,
}

/// Адаптивный ресемплер с PI-регулятором для компенсации разницы частот и дрейфа кварцев
/// между двумя разными звуковыми картами (Input <-> Output1 или Output1 <-> Output2).
pub struct DriftPuller {
    cons: Consumer<f32>,
    history: Vec<f32>,
    hist_len: usize,
    read_pos: f64,
    integral_err: f64,
    shared: DriftShared,
}

impl DriftPuller {
    pub fn new(
        capacity_frames: usize,
        src_sr: u32,
        target_fill_frames: usize,
    ) -> (Producer<f32>, Self, DriftShared) {
        let cap = capacity_frames.max(4096);
        let (prod, cons) = RingBuffer::<f32>::new(cap * 2);
        let hist_cap = 16384;
        let shared = DriftShared {
            src_sr: Arc::new(AtomicU32::new(src_sr.max(8000))),
            target_fill: Arc::new(AtomicU32::new(target_fill_frames.max(64) as u32)),
            drift_ppm_bits: Arc::new(AtomicU32::new(0.0_f32.to_bits())),
        };
        (
            prod,
            Self {
                cons,
                history: vec![0.0; hist_cap * 2],
                hist_len: 0,
                read_pos: 0.0,
                integral_err: 0.0,
                shared: shared.clone(),
            },
            shared,
        )
    }

    #[inline]
    fn sample_hermite(buf: &[f32], len: usize, pos: f64, ch: usize) -> f32 {
        if len == 0 {
            return 0.0;
        }
        let i0 = (pos as usize).min(len - 1);
        let x = (pos - i0 as f64) as f32;
        let ym1 = buf[i0.saturating_sub(1) * 2 + ch];
        let y0 = buf[i0 * 2 + ch];
        let y1 = buf[(i0 + 1).min(len - 1) * 2 + ch];
        let y2 = buf[(i0 + 2).min(len - 1) * 2 + ch];

        let c0 = y0;
        let c1 = 0.5 * (y1 - ym1);
        let c2 = ym1 - 2.5 * y0 + 2.0 * y1 - 0.5 * y2;
        let c3 = 0.5 * (y2 - ym1) + 1.5 * (y0 - y1);
        ((c3 * x + c2) * x + c1) * x + c0
    }

    pub fn pull_stereo(&mut self, out_l: &mut [f32], out_r: &mut [f32], dst_sr: u32, gain: f32) {
        let out_frames = out_l.len();
        if out_frames == 0 {
            return;
        }

        let avail_floats = self.cons.slots();
        let avail_frames = avail_floats / 2;
        let max_hist_frames = self.history.len() / 2;

        if avail_frames > 0 {
            let to_pull = avail_frames.min(max_hist_frames.saturating_sub(self.hist_len));
            for _ in 0..to_pull {
                if let (Ok(l), Ok(r)) = (self.cons.pop(), self.cons.pop()) {
                    let idx = self.hist_len * 2;
                    self.history[idx] = l;
                    self.history[idx + 1] = r;
                    self.hist_len += 1;
                } else {
                    break;
                }
            }
            let remaining = self.cons.slots() / 2;
            if remaining > 0 {
                for _ in 0..(remaining * 2) {
                    let _ = self.cons.pop();
                }
            }
        }

        let unread = (self.hist_len as f64) - self.read_pos;
        if unread < 4.0 {
            out_l.fill(0.0);
            out_r.fill(0.0);
            return;
        }

        let src_sr = self.shared.src_sr.load(Ordering::Relaxed).max(8000) as f64;
        let target_fill = self.shared.target_fill.load(Ordering::Relaxed).max(64) as f64;
        let base_ratio = src_sr / (dst_sr.max(8000) as f64);

        let err = unread - target_fill;
        let dt = out_frames as f64 / dst_sr.max(8000) as f64;
        self.integral_err = (self.integral_err + err * dt).clamp(-3000.0, 3000.0);
        let adj = (err * 0.000018 + self.integral_err * 0.000003).clamp(-0.005, 0.005);
        let step = (base_ratio * (1.0 + adj)).clamp(0.1, 6.0);
        self.shared
            .drift_ppm_bits
            .store(((adj * 1_000_000.0) as f32).to_bits(), Ordering::Relaxed);

        let safe_end = (self.hist_len as f64) - 2.001;
        for i in 0..out_frames {
            if self.read_pos >= safe_end {
                out_l[i..].fill(0.0);
                out_r[i..].fill(0.0);
                break;
            }
            out_l[i] =
                Self::sample_hermite(&self.history, self.hist_len, self.read_pos, 0) * gain;
            out_r[i] =
                Self::sample_hermite(&self.history, self.hist_len, self.read_pos, 1) * gain;
            self.read_pos += step;
        }

        let consumed = (self.read_pos.floor() as usize).saturating_sub(2);
        if consumed > 0 && consumed < self.hist_len {
            let rem = self.hist_len - consumed;
            self.history.copy_within(consumed * 2..(self.hist_len * 2), 0);
            self.hist_len = rem;
            self.read_pos -= consumed as f64;
        } else if consumed >= self.hist_len {
            self.hist_len = 0;
            self.read_pos = 0.0;
        }
    }
}

pub struct RawRenderStream {
    dev: *mut AuraWasapiDevice,
    _ctx_drop: Box<dyn FnOnce() + Send>,
    pub sample_rate: u32,
    pub buffer_frames: u32,
    pub min_hw_frames: u32,
}

unsafe impl Send for RawRenderStream {}

impl RawRenderStream {
    pub fn start<F>(
        device_id: &str,
        exclusive: bool,
        requested_frames: u32,
        requested_sr: u32,
        callback: F,
    ) -> Result<Self, String>
    where
        F: FnMut(&mut [f32], &mut [f32], u32) + Send + 'static,
    {
        let boxed: Box<Box<dyn FnMut(&mut [f32], &mut [f32], u32) + Send>> =
            Box::new(Box::new(callback));
        let raw_ctx = Box::into_raw(boxed) as *mut c_void;
        let ctx_addr = raw_ctx as usize;

        unsafe extern "C" fn trampoline(
            ctx: *mut c_void,
            out_l: *mut f32,
            out_r: *mut f32,
            frames: u32,
            sample_rate: u32,
        ) {
            if ctx.is_null() {
                return;
            }
            unsafe {
                let cb = &mut *(ctx as *mut Box<dyn FnMut(&mut [f32], &mut [f32], u32) + Send>);
                let sl = std::slice::from_raw_parts_mut(out_l, frames as usize);
                let sr = std::slice::from_raw_parts_mut(out_r, frames as usize);
                cb(sl, sr, sample_rate);
            }
        }

        let c_id = CString::new(device_id).unwrap_or_default();
        let mut sr = 0u32;
        let mut buf = 0u32;
        let mut min_hw = 0u32;
        let mut err_buf = [0 as c_char; 256];

        let dev = unsafe {
            aura_wasapi_start_render(
                c_id.as_ptr(),
                exclusive,
                requested_frames,
                requested_sr,
                trampoline,
                raw_ctx,
                &mut sr,
                &mut buf,
                &mut min_hw,
                err_buf.as_mut_ptr(),
                256,
            )
        };

        if dev.is_null() {
            unsafe {
                drop(Box::from_raw(
                    ctx_addr as *mut Box<dyn FnMut(&mut [f32], &mut [f32], u32) + Send>,
                ));
            }
            let msg = unsafe { CStr::from_ptr(err_buf.as_ptr()) }
                .to_string_lossy()
                .into_owned();
            return Err(if msg.is_empty() {
                "Failed to start Aura WASAPI render".into()
            } else {
                msg
            });
        }

        let drop_fn = move || unsafe {
            drop(Box::from_raw(
                ctx_addr as *mut Box<dyn FnMut(&mut [f32], &mut [f32], u32) + Send>,
            ));
        };

        Ok(Self {
            dev,
            _ctx_drop: Box::new(drop_fn),
            sample_rate: sr,
            buffer_frames: buf,
            min_hw_frames: min_hw,
        })
    }
}

impl Drop for RawRenderStream {
    fn drop(&mut self) {
        if !self.dev.is_null() {
            unsafe { aura_wasapi_stop_and_destroy(self.dev) };
            self.dev = std::ptr::null_mut();
        }
        let dummy: Box<dyn FnOnce() + Send> = Box::new(|| {});
        let drop_cb = std::mem::replace(&mut self._ctx_drop, dummy);
        drop_cb();
    }
}

pub struct RawCaptureStream {
    dev: *mut AuraWasapiDevice,
    _ctx_drop: Box<dyn FnOnce() + Send>,
    pub sample_rate: u32,
    pub buffer_frames: u32,
    pub min_hw_frames: u32,
}

unsafe impl Send for RawCaptureStream {}

impl RawCaptureStream {
    pub fn start<F>(
        device_id: &str,
        exclusive: bool,
        loopback: bool,
        requested_frames: u32,
        requested_sr: u32,
        callback: F,
    ) -> Result<Self, String>
    where
        F: FnMut(&[f32], &[f32], u32) + Send + 'static,
    {
        let boxed: Box<Box<dyn FnMut(&[f32], &[f32], u32) + Send>> = Box::new(Box::new(callback));
        let raw_ctx = Box::into_raw(boxed) as *mut c_void;
        let ctx_addr = raw_ctx as usize;

        unsafe extern "C" fn trampoline(
            ctx: *mut c_void,
            in_l: *const f32,
            in_r: *const f32,
            frames: u32,
            sample_rate: u32,
        ) {
            if ctx.is_null() {
                return;
            }
            unsafe {
                let cb = &mut *(ctx as *mut Box<dyn FnMut(&[f32], &[f32], u32) + Send>);
                let sl = std::slice::from_raw_parts(in_l, frames as usize);
                let sr = std::slice::from_raw_parts(in_r, frames as usize);
                cb(sl, sr, sample_rate);
            }
        }

        let c_id = CString::new(device_id).unwrap_or_default();
        let mut sr = 0u32;
        let mut buf = 0u32;
        let mut min_hw = 0u32;
        let mut err_buf = [0 as c_char; 256];

        let dev = unsafe {
            aura_wasapi_start_capture(
                c_id.as_ptr(),
                exclusive,
                loopback,
                requested_frames,
                requested_sr,
                trampoline,
                raw_ctx,
                &mut sr,
                &mut buf,
                &mut min_hw,
                err_buf.as_mut_ptr(),
                256,
            )
        };

        if dev.is_null() {
            unsafe {
                drop(Box::from_raw(
                    ctx_addr as *mut Box<dyn FnMut(&[f32], &[f32], u32) + Send>,
                ));
            }
            let msg = unsafe { CStr::from_ptr(err_buf.as_ptr()) }
                .to_string_lossy()
                .into_owned();
            return Err(if msg.is_empty() {
                "Failed to start Aura WASAPI capture".into()
            } else {
                msg
            });
        }

        let drop_fn = move || unsafe {
            drop(Box::from_raw(
                ctx_addr as *mut Box<dyn FnMut(&[f32], &[f32], u32) + Send>,
            ));
        };

        Ok(Self {
            dev,
            _ctx_drop: Box::new(drop_fn),
            sample_rate: sr,
            buffer_frames: buf,
            min_hw_frames: min_hw,
        })
    }
}

impl Drop for RawCaptureStream {
    fn drop(&mut self) {
        if !self.dev.is_null() {
            unsafe { aura_wasapi_stop_and_destroy(self.dev) };
            self.dev = std::ptr::null_mut();
        }
        let dummy: Box<dyn FnOnce() + Send> = Box::new(|| {});
        let drop_cb = std::mem::replace(&mut self._ctx_drop, dummy);
        drop_cb();
    }
}
