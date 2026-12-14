use std::f32::consts::TAU;

use super::protocol::EqBandDto;

#[derive(Clone, Copy)]
pub enum BandKind {
    LowShelf,
    Peak,
    HighShelf,
}

#[derive(Clone, Copy)]
struct BiquadChannel {
    z1: f32,
    z2: f32,
}

impl BiquadChannel {
    const fn new() -> Self {
        Self { z1: 0.0, z2: 0.0 }
    }

    #[inline]
    fn process(&mut self, x: f32, b0: f32, b1: f32, b2: f32, a1: f32, a2: f32) -> f32 {
        let y = b0 * x + self.z1;
        let mut nz1 = b1 * x - a1 * y + self.z2;
        let mut nz2 = b2 * x - a2 * y;
        if nz1.abs() < 1e-20 {
            nz1 = 0.0;
        }
        if nz2.abs() < 1e-20 {
            nz2 = 0.0;
        }
        self.z1 = nz1;
        self.z2 = nz2;
        y
    }
}

pub struct EqBandDsp {
    kind: BandKind,
    pub params: EqBandDto,
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    ch_l: BiquadChannel,
    ch_r: BiquadChannel,
}

impl EqBandDsp {
    fn new(kind: BandKind, params: EqBandDto, sample_rate: f32) -> Self {
        let mut band = Self {
            kind,
            params,
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
            ch_l: BiquadChannel::new(),
            ch_r: BiquadChannel::new(),
        };
        band.update_coeffs(sample_rate);
        band
    }

    pub fn update_coeffs(&mut self, sample_rate: f32) {
        let sr = sample_rate.max(44100.0);
        let freq = self.params.freq.clamp(20.0, sr * 0.45);
        let gain_db = self.params.gain_db.clamp(-18.0, 18.0);
        let q = self.params.q.clamp(0.25, 10.0);

        let omega = TAU * freq / sr;
        let sin_w = omega.sin();
        let cos_w = omega.cos();
        let a = 10.0_f32.powf(gain_db / 40.0);

        let (b0, b1, b2, a0, a1, a2) = match self.kind {
            BandKind::Peak => {
                let alpha = sin_w / (2.0 * q);
                (
                    1.0 + alpha * a,
                    -2.0 * cos_w,
                    1.0 - alpha * a,
                    1.0 + alpha / a,
                    -2.0 * cos_w,
                    1.0 - alpha / a,
                )
            }
            BandKind::LowShelf => {
                let slope = 0.85_f32;
                let alpha = (sin_w * 0.5) * ((a + 1.0 / a) * (1.0 / slope - 1.0) + 2.0).max(0.01).sqrt();
                let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
                (
                    a * ((a + 1.0) - (a - 1.0) * cos_w + two_sqrt_a_alpha),
                    2.0 * a * ((a - 1.0) - (a + 1.0) * cos_w),
                    a * ((a + 1.0) - (a - 1.0) * cos_w - two_sqrt_a_alpha),
                    (a + 1.0) + (a - 1.0) * cos_w + two_sqrt_a_alpha,
                    -2.0 * ((a - 1.0) + (a + 1.0) * cos_w),
                    (a + 1.0) + (a - 1.0) * cos_w - two_sqrt_a_alpha,
                )
            }
            BandKind::HighShelf => {
                let slope = 0.85_f32;
                let alpha = (sin_w * 0.5) * ((a + 1.0 / a) * (1.0 / slope - 1.0) + 2.0).max(0.01).sqrt();
                let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
                (
                    a * ((a + 1.0) + (a - 1.0) * cos_w + two_sqrt_a_alpha),
                    -2.0 * a * ((a - 1.0) + (a + 1.0) * cos_w),
                    a * ((a + 1.0) + (a - 1.0) * cos_w - two_sqrt_a_alpha),
                    (a + 1.0) - (a - 1.0) * cos_w + two_sqrt_a_alpha,
                    2.0 * ((a - 1.0) - (a + 1.0) * cos_w),
                    (a + 1.0) - (a - 1.0) * cos_w - two_sqrt_a_alpha,
                )
            }
        };

        self.b0 = b0 / a0;
        self.b1 = b1 / a0;
        self.b2 = b2 / a0;
        self.a1 = a1 / a0;
        self.a2 = a2 / a0;
    }
}

pub struct ParametricEqDsp {
    pub instance_id: u64,
    pub bypass: bool,
    pub bands: [EqBandDsp; 4],
    pub sample_rate: f32,
}

impl ParametricEqDsp {
    pub fn new(instance_id: u64, bands: [EqBandDto; 4], sample_rate: f32) -> Self {
        Self {
            instance_id,
            bypass: false,
            sample_rate,
            bands: [
                EqBandDsp::new(BandKind::LowShelf, bands[0], sample_rate),
                EqBandDsp::new(BandKind::Peak, bands[1], sample_rate),
                EqBandDsp::new(BandKind::Peak, bands[2], sample_rate),
                EqBandDsp::new(BandKind::HighShelf, bands[3], sample_rate),
            ],
        }
    }

    pub fn set_bands(&mut self, bands: [EqBandDto; 4]) {
        for i in 0..4 {
            self.bands[i].params = bands[i];
            self.bands[i].update_coeffs(self.sample_rate);
        }
    }

    #[inline]
    pub fn process_in_place(&mut self, buf_l: &mut [f32], buf_r: &mut [f32]) {
        if self.bypass {
            return;
        }
        for band in &mut self.bands {
            if !band.params.enabled || band.params.gain_db.abs() < 0.02 {
                continue;
            }
            for i in 0..buf_l.len() {
                buf_l[i] = band.ch_l.process(buf_l[i], band.b0, band.b1, band.b2, band.a1, band.a2);
                buf_r[i] = band.ch_r.process(buf_r[i], band.b0, band.b1, band.b2, band.a1, band.a2);
            }
        }
    }
}

struct CombFilter {
    buf: Vec<f32>,
    idx: usize,
    damp_state: f32,
}

impl CombFilter {
    fn new(size: usize) -> Self {
        Self {
            buf: vec![0.0; size.max(16)],
            idx: 0,
            damp_state: 0.0,
        }
    }

    #[inline]
    fn process(&mut self, input: f32, feedback: f32, damp: f32) -> f32 {
        let output = self.buf[self.idx];
        self.damp_state = output * (1.0 - damp) + self.damp_state * damp;
        if self.damp_state.abs() < 1e-20 {
            self.damp_state = 0.0;
        }
        self.buf[self.idx] = input + self.damp_state * feedback;
        self.idx = (self.idx + 1) % self.buf.len();
        output
    }
}

struct AllpassFilter {
    buf: Vec<f32>,
    idx: usize,
}

impl AllpassFilter {
    fn new(size: usize) -> Self {
        Self {
            buf: vec![0.0; size.max(16)],
            idx: 0,
        }
    }

    #[inline]
    fn process(&mut self, input: f32) -> f32 {
        let buf_out = self.buf[self.idx];
        let out = -input + buf_out;
        self.buf[self.idx] = input + buf_out * 0.5;
        if self.buf[self.idx].abs() < 1e-20 {
            self.buf[self.idx] = 0.0;
        }
        self.idx = (self.idx + 1) % self.buf.len();
        out
    }
}

pub struct SpatialReverbDsp {
    pub instance_id: u64,
    pub bypass: bool,
    pub size: f32,
    pub mix: f32,
    pub damp: f32,
    combs_l: Vec<CombFilter>,
    combs_r: Vec<CombFilter>,
    allpass_l: Vec<AllpassFilter>,
    allpass_r: Vec<AllpassFilter>,
}

impl SpatialReverbDsp {
    pub fn new(instance_id: u64, size: f32, mix: f32, damp: f32, sample_rate: f32) -> Self {
        let scale = (sample_rate / 44100.0).max(0.5);
        const COMB_TUNING: [usize; 6] = [1116, 1188, 1277, 1356, 1422, 1491];
        const ALLPASS_TUNING: [usize; 2] = [556, 441];

        let combs_l = COMB_TUNING
            .iter()
            .map(|&n| CombFilter::new((n as f32 * scale) as usize))
            .collect();
        let combs_r = COMB_TUNING
            .iter()
            .map(|&n| CombFilter::new(((n + 23) as f32 * scale) as usize))
            .collect();
        let allpass_l = ALLPASS_TUNING
            .iter()
            .map(|&n| AllpassFilter::new((n as f32 * scale) as usize))
            .collect();
        let allpass_r = ALLPASS_TUNING
            .iter()
            .map(|&n| AllpassFilter::new(((n + 23) as f32 * scale) as usize))
            .collect();

        Self {
            instance_id,
            bypass: false,
            size,
            mix,
            damp,
            combs_l,
            combs_r,
            allpass_l,
            allpass_r,
        }
    }

    #[inline]
    pub fn process_in_place(&mut self, buf_l: &mut [f32], buf_r: &mut [f32]) {
        if self.bypass {
            return;
        }
        let feedback = (0.66 + self.size.clamp(0.0, 1.0) * 0.28).clamp(0.5, 0.95);
        let damp = (0.1 + self.damp.clamp(0.0, 1.0) * 0.65).clamp(0.05, 0.85);
        let wet = self.mix.clamp(0.0, 1.0);
        let dry_gain = 1.0 - wet * 0.55;
        let wet_gain = wet * 0.28;

        for i in 0..buf_l.len() {
            let in_l = buf_l[i];
            let in_r = buf_r[i];
            let mono_in = (in_l + in_r) * 0.5;

            let mut out_l = 0.0_f32;
            let mut out_r = 0.0_f32;
            for c in &mut self.combs_l {
                out_l += c.process(mono_in, feedback, damp);
            }
            for c in &mut self.combs_r {
                out_r += c.process(mono_in, feedback, damp);
            }

            for ap in &mut self.allpass_l {
                out_l = ap.process(out_l);
            }
            for ap in &mut self.allpass_r {
                out_r = ap.process(out_r);
            }

            buf_l[i] = in_l * dry_gain + out_l * wet_gain;
            buf_r[i] = in_r * dry_gain + out_r * wet_gain;
        }
    }
}