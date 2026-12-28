// Lectura por trozos de audio -> PCM mono 16 kHz (hilo principal: necesita Web Audio).
const SR = 16000;
const MAX_OTRO = 200 * 1024 * 1024;
const cache = new WeakMap();

const fail = (msg) => { const e = new Error(msg); e.name = 'AudioError'; return e; };
const bytes = async (file, from, to) => new Uint8Array(await file.slice(from, to).arrayBuffer());
const ascii = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));

export function openAudio(file) {
  let p = cache.get(file);
  if (!p) {
    p = open(file);
    cache.set(file, p);
    p.catch(() => cache.delete(file));
  }
  return p;
}

async function open(file) {
  if (!file || !file.size) throw fail('El archivo está vacío.');
  const head = await bytes(file, 0, 12);
  let src = null;
  const tag = ascii(head, 0, 4);
  if (tag === 'RIFF' && ascii(head, 8, 4) === 'WAVE') src = await openWav(file);
  else if (!['OggS', 'fLaC', 'FORM', 'RF64'].includes(tag) && ascii(head, 4, 4) !== 'ftyp' && head[0] !== 0x1a)
    src = await openMp3(file);
  if (!src) src = await openOther(file);
  if (!(src.duration > 0)) throw fail('El archivo no contiene audio.');
  return src;
}

// ---------- WAV ----------
async function openWav(file) {
  let pos = 12, fmt = null, data = null;
  while (pos + 8 <= file.size && !(fmt && data)) {
    const h = await bytes(file, pos, pos + 8);
    const id = ascii(h, 0, 4), size = new DataView(h.buffer).getUint32(4, true);
    if (id === 'fmt ') {
      const b = await bytes(file, pos + 8, pos + 8 + Math.min(size, 40));
      if (b.length < 16) break;
      const v = new DataView(b.buffer);
      fmt = { tag: v.getUint16(0, true), ch: v.getUint16(2, true), sr: v.getUint32(4, true),
        align: v.getUint16(12, true), bits: v.getUint16(14, true) };
      if (fmt.tag === 0xfffe && b.length >= 26) fmt.tag = v.getUint16(24, true);
    } else if (id === 'data') {
      const rest = file.size - pos - 8;
      data = { off: pos + 8, size: size === 0 || size > rest ? rest : size };
    }
    pos += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw fail('El archivo WAV está dañado o incompleto.');
  const { tag, ch, sr, bits } = fmt;
  const pcm = tag === 1 && [8, 16, 24, 32].includes(bits);
  const flt = tag === 3 && (bits === 32 || bits === 64);
  if (!pcm && !flt) return null; // ADPCM, µ-law…: lo intenta el navegador
  const bps = bits / 8, align = fmt.align || ch * bps;
  if (!ch || sr < 1000 || sr > 768000 || align < ch * bps) throw fail('El archivo WAV tiene una cabecera no válida.');
  const frames = Math.floor(data.size / align);
  const total = Math.floor(frames * SR / sr);

  // muestras [a, b) del origen, mezcladas a mono
  async function mono(a, b) {
    const buf = await file.slice(data.off + a * align, data.off + b * align).arrayBuffer();
    const n = Math.floor(buf.byteLength / align), out = new Float32Array(n), v = new DataView(buf);
    const get = flt
      ? (bits === 32 ? (o) => v.getFloat32(o, true) : (o) => v.getFloat64(o, true))
      : bits === 16 ? (o) => v.getInt16(o, true) / 32768
      : bits === 8 ? (o) => (v.getUint8(o) - 128) / 128
      : bits === 24 ? (o) => (v.getUint8(o) | (v.getUint8(o + 1) << 8) | (v.getInt8(o + 2) << 16)) / 8388608
      : (o) => v.getInt32(o, true) / 2147483648;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let c = 0; c < ch; c++) s += get(i * align + c * bps);
      s /= ch;
      out[i] = Number.isFinite(s) ? s : 0;
    }
    return out;
  }

  const resample = sr === SR ? null : makeResampler(sr / SR);
  return {
    kind: 'wav', duration: frames / sr,
    async read(start, len) {
      const n0 = Math.max(0, Math.round(start * SR));
      const n = Math.max(0, Math.min(total - n0, Math.round(len * SR)));
      if (!n) return new Float32Array(0);
      if (!resample) return mono(n0, n0 + n);
      const a = Math.max(0, Math.floor(n0 * sr / SR) - resample.half);
      const b = Math.min(frames, Math.ceil((n0 + n) * sr / SR) + resample.half + 1);
      return resample.run(await mono(a, b), a, n0, n);
    },
    async peaks(count) {
      const out = new Float32Array(count), step = frames / count;
      const span = Math.max(1, Math.min(2048, Math.ceil(step)));
      for (let i = 0; i < count; i++) {
        const a = Math.floor(i * step + Math.max(0, step - span) / 2);
        const x = await mono(a, Math.min(frames, a + span));
        for (const s of x) out[i] = Math.max(out[i], Math.abs(s));
      }
      return out;
    },
  };
}

// Sinc con ventana de Blackman. Cada salida depende solo de su posición absoluta: no hay costuras.
function makeResampler(ratio) {
  const cut = Math.min(1, 1 / ratio) * 0.94;
  const half = Math.ceil(16 / cut), width = 2 * half, PH = 512;
  const table = new Float32Array((PH + 1) * width);
  for (let p = 0; p <= PH; p++) {
    let sum = 0;
    for (let k = 0; k < width; k++) {
      const x = k - half + 1 - p / PH;
      const s = x === 0 ? cut : Math.sin(Math.PI * cut * x) / (Math.PI * x);
      const r = x / half;
      const w = Math.abs(r) >= 1 ? 0 : 0.42 + 0.5 * Math.cos(Math.PI * r) + 0.08 * Math.cos(2 * Math.PI * r);
      sum += (table[p * width + k] = s * w);
    }
    for (let k = 0; k < width; k++) table[p * width + k] /= sum;
  }
  return {
    half,
    run(src, srcStart, n0, n) {
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = (n0 + i) * ratio;
        const base = Math.floor(t);
        const row = Math.round((t - base) * PH) * width;
        const first = base - half + 1 - srcStart;
        let s = 0;
        const k1 = Math.min(width, src.length - first);
        for (let k = Math.max(0, -first); k < k1; k++) s += src[first + k] * table[row + k];
        out[i] = s;
      }
      return out;
    },
  };
}

// ---------- MP3 ----------
const BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

// cabecera de cuadro MPEG capa III, o null
function header(b, i) {
  if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
  const ver = (b[i + 1] >> 3) & 3, layer = (b[i + 1] >> 1) & 3;
  const bi = b[i + 2] >> 4, si = (b[i + 2] >> 2) & 3;
  if (ver === 1 || layer !== 1 || bi === 0 || bi === 15 || si === 3) return null;
  const sr = [44100, 48000, 32000][si] >> (ver === 3 ? 0 : ver === 2 ? 1 : 2);
  const br = (ver === 3 ? BR1 : BR2)[bi] * 1000;
  const mono = (b[i + 3] >> 6) === 3;
  return {
    ver, sr, mono, crc: !(b[i + 1] & 1), spf: ver === 3 ? 1152 : 576,
    len: Math.floor((ver === 3 ? 144 : 72) * br / sr) + ((b[i + 2] >> 1) & 1),
    side: ver === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17),
  };
}
const same = (a, b) => a && b && a.ver === b.ver && a.sr === b.sr;

async function id3End(file) {
  let pos = 0;
  for (;;) {
    const h = await bytes(file, pos, pos + 10);
    if (h.length < 10 || ascii(h, 0, 3) !== 'ID3') return pos;
    pos += 10 + ((h[6] & 127) << 21 | (h[7] & 127) << 14 | (h[8] & 127) << 7 | (h[9] & 127))
      + (h[5] & 16 ? 10 : 0);
  }
}

// ¿hay `count` cuadros seguidos y coherentes desde i? (o hasta el final del archivo)
function chain(b, i, count, atEof) {
  const first = header(b, i);
  if (!first) return false;
  let j = i;
  for (let k = 0; k < count; k++) {
    if (j + 4 > b.length) return atEof && k > 0;
    const h = header(b, j);
    if (!same(first, h)) return false;
    j += h.len;
  }
  return true;
}

async function openMp3(file) {
  const start = await id3End(file);
  const probe = await bytes(file, start, start + 256 * 1024);
  const eof = start + probe.length >= file.size;
  let s = 0;
  while (s + 4 <= probe.length && !chain(probe, s, 4, eof)) s++;
  if (s + 4 > probe.length) {
    if (start > 0) throw fail('El archivo MP3 está dañado: no se encontró audio.');
    return null;
  }

  // índice de cuadros, leyendo por bloques
  let off = new Uint32Array(1 << 14), len = new Uint16Array(1 << 14), ggain = new Uint8Array(1 << 14), nf = 0;
  const BLOCK = 1 << 20;
  let base = start + s, first = null, delay = 0, padding = 0, lost = false;
  while (base < file.size) {
    const b = await bytes(file, base, base + BLOCK + 8192);
    const last = base + b.length >= file.size;
    const limit = last ? b.length : BLOCK;
    let i = 0;
    while (i < limit) {
      if (i + 4 > b.length) { i = b.length; break; }
      let h = header(b, i);
      if (h && first && !same(first, h)) h = null;
      if (h && lost && !chain(b, i, 2, last)) h = null;
      if (!h) { lost = true; i++; continue; }
      if (i + h.len > b.length) { i = b.length; break; } // último cuadro truncado
      lost = false;
      if (!first) {
        first = h;
        const info = infoTag(b, i, h);
        if (info) { delay = info.delay; padding = info.padding; i += h.len; continue; }
      }
      if (nf === off.length) {
        const o = new Uint32Array(nf * 2), l = new Uint16Array(nf * 2), g = new Uint8Array(nf * 2);
        o.set(off); l.set(len); g.set(ggain); off = o; len = l; ggain = g;
      }
      off[nf] = base + i; len[nf] = h.len; ggain[nf] = gain(b, i, h); nf++;
      i += h.len;
    }
    if (last) break;
    base += i;
  }
  if (!nf) throw fail('El archivo MP3 no contiene audio.');
  return mp3Source(file, { off, len, ggain, nf, sr: first.sr, spf: first.spf, delay, padding });
}

// cuadro Xing/Info/VBRI: no lleva audio; LAME anota ahí el retardo del codificador
function infoTag(b, i, h) {
  let p = i + 4 + (h.crc ? 2 : 0) + h.side;
  const tag = ascii(b, p, 4);
  if (ascii(b, i + 36, 4) === 'VBRI') return { delay: 0, padding: 0 };
  if (tag !== 'Xing' && tag !== 'Info') return null;
  const flags = b[p + 7];
  p += 8 + (flags & 1 ? 4 : 0) + (flags & 2 ? 4 : 0) + (flags & 4 ? 100 : 0) + (flags & 8 ? 4 : 0);
  const enc = ascii(b, p, 4);
  if (enc !== 'LAME' && enc !== 'Lavc' && enc !== 'Lavf') return { delay: 0, padding: 0 };
  const d = (b[p + 21] << 4) | (b[p + 22] >> 4), pad = ((b[p + 22] & 15) << 8) | b[p + 23];
  return { delay: d + 529, padding: Math.max(0, pad - 529) };
}

// global_gain máximo del cuadro (información lateral): volumen aproximado sin decodificar
function gain(b, i, h) {
  let bit = (i + 4 + (h.crc ? 2 : 0)) * 8;
  const get = (n) => {
    let v = 0;
    for (let k = 0; k < n; k++, bit++) v = (v << 1) | ((b[bit >> 3] >> (7 - (bit & 7))) & 1);
    return v;
  };
  const ch = h.mono ? 1 : 2, v1 = h.ver === 3;
  bit += v1 ? 9 + (h.mono ? 5 : 3) + 4 * ch : 8 + ch;
  let max = 0;
  for (let g = 0; g < (v1 ? 2 : 1) * ch; g++) {
    const end = bit + (v1 ? 59 : 63);
    const part = get(12), big = get(9), gg = get(8);
    if (part && big) max = Math.max(max, gg);
    bit = end;
  }
  return max;
}

const PRE = 10, POST = 3; // cuadros de solape: depósito de bits (antes) y filtro del decodificador (después)

// Se decodifica a la frecuencia original y se remuestrea aquí: así los tramos encajan muestra a muestra.
function mp3Source(file, { off, len, ggain, nf, sr, spf, delay, padding }) {
  const G = Math.ceil(60 * sr / spf);
  const raw = nf * spf; // muestras decodificadas, a la frecuencia original
  const source = Math.max(0, raw - delay - padding);
  const total = Math.floor(source * SR / sr);
  const resample = sr === SR ? null : makeResampler(sr / SR);
  const groups = new Map();
  let failed = 0;

  async function decodeGroup(k) {
    const a = k * G, b = Math.min(nf, a + G);
    const a0 = Math.max(0, a - PRE), b0 = Math.min(nf, b + POST);
    const out = new Float32Array((b - a) * spf);
    try {
      const buf = await file.slice(off[a0], off[b0 - 1] + len[b0 - 1]).arrayBuffer();
      const pcm = await decode(buf, sr);
      // alineado por el final: si el decodificador omite cuadros, son los primeros
      const from = (a - a0) * spf + pcm.length - (b0 - a0) * spf;
      out.set(pcm.subarray(Math.max(0, from), Math.max(0, from + out.length)), Math.max(0, -from));
    } catch (e) {
      // un tramo dañado queda en silencio; si no se pudo leer nada, es un error
      if (++failed >= Math.ceil(nf / G)) throw fail('No se pudo decodificar el MP3: el archivo está dañado.');
    }
    return out;
  }
  function group(k) {
    let p = groups.get(k);
    if (p) groups.delete(k); else p = decodeGroup(k);
    groups.set(k, p);
    while (groups.size > 2) groups.delete(groups.keys().next().value);
    return p;
  }

  // muestras crudas [a, b)
  async function samples(a, b) {
    const out = new Float32Array(Math.max(0, b - a));
    for (let pos = a; pos < b;) {
      const k = Math.floor(pos / (G * spf));
      const g = await group(k);
      const i = pos - k * G * spf;
      const take = Math.min(b - pos, g.length - i);
      if (take <= 0) break;
      out.set(g.subarray(i, i + take), pos - a);
      pos += take;
    }
    return out;
  }

  return {
    kind: 'mp3', duration: source / sr,
    async read(start, seconds) {
      const n0 = Math.max(0, Math.round(start * SR));
      const n = Math.max(0, Math.min(total - n0, Math.round(seconds * SR)));
      if (!n) return new Float32Array(0);
      if (!resample) return samples(delay + n0, delay + n0 + n);
      const a = Math.max(0, Math.floor(n0 * sr / SR) - resample.half);
      const b = Math.min(source, Math.ceil((n0 + n) * sr / SR) + resample.half + 1);
      return resample.run(await samples(delay + a, delay + b), a, n0, n);
    },
    async peaks(count) {
      const out = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        const a = Math.min(nf - 1, Math.floor(i * nf / count));
        const b = Math.max(a + 1, Math.floor((i + 1) * nf / count));
        let sum = 0;
        for (let f = a; f < b; f++) sum += ggain[f] ? 2 ** ((ggain[f] - 210) / 4) : 0;
        out[i] = sum / (b - a);
      }
      return out;
    },
  };
}

// ---------- otros formatos ----------
async function decode(buffer, rate = SR) {
  const ctx = new OfflineAudioContext(1, 1, rate);
  const a = await ctx.decodeAudioData(buffer);
  if (a.numberOfChannels === 1) return a.getChannelData(0);
  const out = new Float32Array(a.length);
  for (let c = 0; c < a.numberOfChannels; c++) {
    const d = a.getChannelData(c);
    for (let i = 0; i < d.length; i++) out[i] += d[i] / a.numberOfChannels;
  }
  return out;
}

const BAD = 'No se pudo leer el audio: el archivo está dañado o su formato no es compatible. Prueba con MP3 o WAV.';

async function openOther(file) {
  if (file.size > MAX_OTRO) throw fail('Este formato solo admite archivos de hasta 200 MB. Convierte el audio a MP3 o WAV.');
  let pcm = null;
  const load = () => (pcm ||= file.arrayBuffer().then((b) => decode(b)).catch(() => { pcm = null; throw fail(BAD); }));
  // la duración suele salir de los metadatos; si no, se decodifica todo
  let duration = await mediaDuration(file);
  if (!duration) duration = (await load()).length / SR;
  return {
    kind: 'otro', duration,
    async read(start, len) {
      const all = await load();
      const n0 = Math.max(0, Math.round(start * SR));
      return all.slice(n0, n0 + Math.max(0, Math.round(len * SR)));
    },
    async peaks(count) {
      const all = await load(), out = new Float32Array(count), step = all.length / count;
      for (let i = 0; i < count; i++) {
        for (let j = Math.floor(i * step); j < (i + 1) * step; j += 4) out[i] = Math.max(out[i], Math.abs(all[j] || 0));
      }
      return out;
    },
  };
}

function mediaDuration(file) {
  return new Promise((resolve) => {
    const el = document.createElement('audio'), url = URL.createObjectURL(file);
    const done = (d) => { clearTimeout(timer); URL.revokeObjectURL(url); el.removeAttribute('src'); resolve(d); };
    const timer = setTimeout(() => done(0), 8000);
    el.preload = 'metadata';
    el.onloadedmetadata = () => done(Number.isFinite(el.duration) ? el.duration : 0);
    el.onerror = () => done(0);
    el.src = url;
  });
}
