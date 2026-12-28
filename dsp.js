// Espectrogramas: log-mel de Whisper y fbank estilo Kaldi (modelo de hablantes).

// FFT compleja de base mixta para cualquier tamaño (400 = 4·4·5·5, 512 = 4^4·2)
function makeFFT(n) {
  const factors = [];
  for (let m = n, p = 4; m > 1;) {
    if (m % p === 0) { factors.push(p); m /= p; } else p = p === 4 ? 2 : p === 2 ? 3 : p + 2;
  }
  const cos = new Float64Array(n), sin = new Float64Array(n);
  for (let i = 0; i < n; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = -Math.sin(2 * Math.PI * i / n); }
  const re = new Float64Array(n), im = new Float64Array(n);
  const tr = new Float64Array(8), ti = new Float64Array(8);

  // decimación en tiempo, recursiva
  function rec(x, off, stride, out, len, depth) {
    const p = factors[depth], m = len / p;
    if (m === 1) {
      for (let q = 0; q < p; q++) { re[out + q] = x[off + q * stride]; im[out + q] = 0; }
    } else {
      for (let q = 0; q < p; q++) rec(x, off + q * stride, stride * p, out + q * m, m, depth + 1);
    }
    const step = n / len;
    for (let k = 0; k < m; k++) {
      for (let q = 0; q < p; q++) {
        const i = out + q * m + k, w = q * k * step;
        tr[q] = re[i] * cos[w] - im[i] * sin[w];
        ti[q] = re[i] * sin[w] + im[i] * cos[w];
      }
      for (let r = 0; r < p; r++) {
        let sr = 0, si = 0;
        for (let q = 0; q < p; q++) {
          const w = ((q * r) % p) * (n / p);
          sr += tr[q] * cos[w] - ti[q] * sin[w];
          si += tr[q] * sin[w] + ti[q] * cos[w];
        }
        re[out + r * m + k] = sr;
        im[out + r * m + k] = si;
      }
    }
  }
  // potencia de una señal real de n muestras, bins 0..n/2
  return (x, power) => {
    rec(x, 0, 1, 0, n, 0);
    for (let k = 0; k <= n / 2; k++) power[k] = re[k] * re[k] + im[k] * im[k];
  };
}

// ---------- log-mel de Whisper (30 s, 80 bandas, escala slaney) ----------
const hzToMel = (f) => (f < 1000 ? f * 3 / 200 : 15 + Math.log(f / 1000) / (Math.log(6.4) / 27));
const melToHz = (m) => (m < 15 ? m * 200 / 3 : 1000 * Math.exp((Math.log(6.4) / 27) * (m - 15)));

function sparse(weights) {
  const from = weights.findIndex((w) => w > 0);
  let to = weights.length;
  while (to > 0 && weights[to - 1] <= 0) to--;
  return { from: Math.max(0, from), w: weights.slice(Math.max(0, from), to) };
}

let whisper;
function setupWhisper() {
  const points = Array.from({ length: 82 }, (_, i) => melToHz(hzToMel(8000) * i / 81));
  const filters = Array.from({ length: 80 }, (_, i) => {
    const [lo, mid, hi] = [points[i], points[i + 1], points[i + 2]];
    return sparse(Array.from({ length: 201 }, (_, k) => {
      const f = k * 40;
      return Math.max(0, Math.min((f - lo) / (mid - lo), (hi - f) / (hi - mid))) * 2 / (hi - lo);
    }));
  });
  const window = Float64Array.from({ length: 400 }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / 400));
  return { filters, window, fft: makeFFT(400) };
}

// muestras 16 kHz (≤30 s) -> Float32Array [80 × 3000]
export function logMel(audio) {
  const { filters, window, fft } = (whisper ||= setupWhisper());
  const N = 480000, len = Math.min(audio.length, N);
  const x = new Float32Array(N + 400); // relleno por reflexión de 200 a cada lado
  x.set(audio.subarray(0, len), 200);
  for (let i = 1; i <= 200; i++) { x[200 - i] = x[200 + i]; x[199 + N + i] = x[199 + N - i]; }
  const out = new Float32Array(80 * 3000).fill(-10);
  const frame = new Float64Array(400), power = new Float64Array(201);
  let max = -10;
  for (let t = 0; t < 3000; t++) {
    const at = t * 160;
    if (at >= len + 400 && at + 400 < N) continue; // relleno: silencio puro
    for (let i = 0; i < 400; i++) frame[i] = x[at + i] * window[i];
    fft(frame, power);
    for (let m = 0; m < 80; m++) {
      const { from, w } = filters[m];
      let s = 0;
      for (let k = 0; k < w.length; k++) s += w[k] * power[from + k];
      const v = Math.log10(Math.max(s, 1e-10));
      out[m * 3000 + t] = v;
      if (v > max) max = v;
    }
  }
  for (let i = 0; i < out.length; i++) out[i] = (Math.max(out[i], max - 8) + 4) / 4;
  return out;
}

// ---------- fbank Kaldi (povey, preénfasis 0.97, 80 bandas HTK 20–8000 Hz) ----------
const htk = (f) => 1127 * Math.log(1 + f / 700);

let kaldi;
function setupKaldi() {
  const lo = htk(20), step = (htk(8000) - lo) / 81;
  const filters = Array.from({ length: 80 }, (_, i) => {
    const left = lo + i * step, center = left + step, right = center + step;
    return sparse(Array.from({ length: 256 }, (_, k) => {
      const m = htk(k * 16000 / 512);
      return m <= left || m >= right ? 0 : m <= center ? (m - left) / step : (right - m) / step;
    }));
  });
  const window = Float64Array.from({ length: 400 }, (_, i) => (0.5 - 0.5 * Math.cos(2 * Math.PI * i / 399)) ** 0.85);
  return { filters, window, fft: makeFFT(512) };
}

// -> {data: Float32Array [frames × 80] sin la media por banda, frames}
export function fbank(audio) {
  const { filters, window, fft } = (kaldi ||= setupKaldi());
  const frames = audio.length < 400 ? 0 : 1 + Math.floor((audio.length - 400) / 160);
  const data = new Float32Array(frames * 80), mean = new Float64Array(80);
  const frame = new Float64Array(512), power = new Float64Array(257);
  for (let t = 0; t < frames; t++) {
    let dc = 0;
    for (let i = 0; i < 400; i++) dc += audio[t * 160 + i];
    dc /= 400;
    for (let i = 0; i < 400; i++) frame[i] = audio[t * 160 + i] - dc;
    for (let i = 399; i > 0; i--) frame[i] -= 0.97 * frame[i - 1];
    frame[0] -= 0.97 * frame[0];
    for (let i = 0; i < 400; i++) frame[i] *= window[i];
    fft(frame, power);
    for (let m = 0; m < 80; m++) {
      const { from, w } = filters[m];
      let s = 0;
      for (let k = 0; k < w.length; k++) s += w[k] * power[from + k];
      const v = Math.log(Math.max(s, 1.1920928955078125e-7));
      data[t * 80 + m] = v;
      mean[m] += v;
    }
  }
  for (let t = 0; t < frames; t++) for (let m = 0; m < 80; m++) data[t * 80 + m] -= mean[m] / frames;
  return { data, frames };
}
