use std::f32::consts::TAU;

pub const FFT_SIZE: usize = 1024;
pub const SPECTRUM_BINS: usize = 64;

pub struct SpectrumAnalyzer {
    ring: [f32; FFT_SIZE],
    write_pos: usize,
    re: [f32; FFT_SIZE],
    im: [f32; FFT_SIZE],
    window: [f32; FFT_SIZE],
    pub smoothed_bins: [f32; SPECTRUM_BINS],
}

impl SpectrumAnalyzer {
    pub fn new() -> Self {
        let mut window = [0.0_f32; FFT_SIZE];
        for (i, w) in window.iter_mut().enumerate() {
            *w = 0.5 * (1.0 - (TAU * i as f32 / (FFT_SIZE - 1) as f32).cos());
        }
        Self {
            ring: [0.0; FFT_SIZE],
            write_pos: 0,
            re: [0.0; FFT_SIZE],
            im: [0.0; FFT_SIZE],
            window,
            smoothed_bins: [0.0; SPECTRUM_BINS],
        }
    }

    pub fn push_samples(&mut self, samples: &[f32]) {
        for &s in samples {
            self.ring[self.write_pos] = s;
            self.write_pos = (self.write_pos + 1) % FFT_SIZE;
        }
    }

    pub fn compute_bins(&mut self, sample_rate: f32) -> &[f32; SPECTRUM_BINS] {
        // Копируем кольцо в порядке времени + применяем окно Ханна
        for i in 0..FFT_SIZE {
            let idx = (self.write_pos + i) % FFT_SIZE;
            self.re[i] = self.ring[idx] * self.window[i];
            self.im[i] = 0.0;
        }

        // Bit-reversal перестановка
        let mut j = 0usize;
        for i in 1..FFT_SIZE {
            let mut bit = FFT_SIZE >> 1;
            while j & bit != 0 {
                j ^= bit;
                bit >>= 1;
            }
            j ^= bit;
            if i < j {
                self.re.swap(i, j);
            }
        }

        // Итеративный Cooley-Tukey Radix-2 FFT
        let mut len = 2usize;
        while len <= FFT_SIZE {
            let half = len >> 1;
            let angle = -TAU / len as f32;
            let w_step_re = angle.cos();
            let w_step_im = angle.sin();

            let mut start = 0usize;
            while start < FFT_SIZE {
                let mut w_re = 1.0_f32;
                let mut w_im = 0.0_f32;
                for k in 0..half {
                    let i1 = start + k;
                    let i2 = i1 + half;
                    let t_re = w_re * self.re[i2] - w_im * self.im[i2];
                    let t_im = w_re * self.im[i2] + w_im * self.re[i2];

                    self.re[i2] = self.re[i1] - t_re;
                    self.im[i2] = self.im[i1] - t_im;
                    self.re[i1] += t_re;
                    self.im[i1] += t_im;

                    let next_re = w_re * w_step_re - w_im * w_step_im;
                    w_im = w_re * w_step_im + w_im * w_step_re;
                    w_re = next_re;
                }
                start += len;
            }
            len <<= 1;
        }

        // Группируем бины логарифмически: 20 Hz .. 20 kHz
        let sr = sample_rate.max(44100.0);
        let hz_per_bin = sr / FFT_SIZE as f32;
        let norm = 2.0 / FFT_SIZE as f32;

        for b in 0..SPECTRUM_BINS {
            let t0 = b as f32 / SPECTRUM_BINS as f32;
            let t1 = (b + 1) as f32 / SPECTRUM_BINS as f32;
            let f0 = 20.0 * 1000.0_f32.powf(t0);
            let f1 = 20.0 * 1000.0_f32.powf(t1);

            let bin0 = ((f0 / hz_per_bin).floor() as usize).clamp(1, FFT_SIZE / 2 - 1);
            let bin1 = ((f1 / hz_per_bin).ceil() as usize).clamp(bin0, FFT_SIZE / 2 - 1);

            let mut max_mag = 0.0_f32;
            for bin in bin0..=bin1 {
                let mag = (self.re[bin] * self.re[bin] + self.im[bin] * self.im[bin]).sqrt() * norm;
                if mag > max_mag {
                    max_mag = mag;
                }
            }

            let db = 20.0 * (max_mag + 1e-6).log10();
            let normalized = ((db + 72.0) / 72.0).clamp(0.0, 1.0);
            // Быстрая атака, плавный спад как в Pro-Q
            if normalized > self.smoothed_bins[b] {
                self.smoothed_bins[b] = self.smoothed_bins[b] * 0.35 + normalized * 0.65;
            } else {
                self.smoothed_bins[b] = self.smoothed_bins[b] * 0.82 + normalized * 0.18;
            }
        }

        &self.smoothed_bins
    }
}