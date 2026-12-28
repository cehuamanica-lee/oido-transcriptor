// Worker del motor: modelos, mel, tokenizador, Whisper y separación de hablantes.
import * as ort from './vendor/ort.js';
import { logMel, fbank } from './dsp.js';

const SR = 16000;
const EOT = 50257, SOT = 50258, TRANSCRIBE = 50359, SOT_PREV = 50361, TS = 50364, VOCAB = 51865;
const url = (p) => new URL(p, import.meta.url);

class Friendly extends Error {}

// ---------- comunicación ----------
let waitingAudio = null;
const post = (type, extra) => self.postMessage({ type, ...extra });
const progress = (phase, ratio, more = {}) =>
  post('progress', { info: { phase, ratio: Math.max(0, Math.min(1, ratio)), etaSec: null, ...more } });
const readAudio = (start, len) => new Promise((res) => { waitingAudio = res; post('need', { start, len }); });

self.onmessage = async ({ data }) => {
  if (data.type === 'audio') return waitingAudio?.(data.samples);
  if (data.type !== 'job') return;
  try {
    post('done', { result: await transcribe(data.opts, data.duration) });
  } catch (e) {
    const detail = String(e?.message || e);
    const message = e instanceof Friendly ? e.message
      : /memory|alloc|OOM/i.test(detail) ? 'No hay memoria suficiente para este modelo. Cierra otras pestañas o usa el modo Rápido.'
      : `Falló la transcripción (${detail.slice(0, 200)}).`;
    post('error', { message, detail });
  }
};

// ---------- descarga y caché de modelos ----------
const idb = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
let dbPromise;
function db() {
  dbPromise ||= (async () => {
    const r = indexedDB.open('oido-modelos', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('partes');
    return idb(r);
  })().catch(() => null);
  return dbPromise;
}
async function cacheGet(key) {
  try { return await idb((await db()).transaction('partes').objectStore('partes').get(key)); } catch { return null; }
}
async function cachePut(key, value) {
  try {
    const tx = (await db()).transaction('partes', 'readwrite');
    tx.objectStore('partes').put(value, key);
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = tx.onabort = () => rej(tx.error); });
  } catch { /* sin caché (cuota o modo privado) */ }
}

async function cacheDelete(key) {
  try { (await db()).transaction('partes', 'readwrite').objectStore('partes').delete(key); } catch { /* sin caché */ }
}

async function download(part, onBytes) {
  for (let attempt = 0; ; attempt++) {
    let got = 0;
    try {
      const res = await fetch(url(`models/${part.file}`));
      if (res.status === 403 || res.status === 415) {
        throw new Friendly('Este enlace no tiene permiso para descargar los modelos; abre la página con tu cuenta.');
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const out = new Uint8Array(part.bytes);
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (got + value.length > part.bytes) throw new Error('tamaño incorrecto');
        out.set(value, got);
        got += value.length;
        onBytes(value.length);
      }
      if (got !== part.bytes) throw new Error('descarga incompleta');
      return out;
    } catch (e) {
      onBytes(-got);
      if (e instanceof Friendly) throw e;
      if (attempt >= 2) throw new Friendly(`No se pudo descargar el modelo (${part.file}: ${e.message}). Revisa tu conexión e inténtalo de nuevo.`);
    }
  }
}

let manifest;
async function loadManifest() {
  if (manifest) return manifest;
  const res = await fetch(url('models/manifest.json'));
  if (!res.ok) throw new Friendly('No se pudo cargar la lista de modelos.');
  return (manifest = await res.json());
}

// Los trozos son un único flujo gzip partido: se encadenan por DecompressionStream.
async function gunzipParts(file, onBytes) {
  let next = 0;
  const source = new ReadableStream({
    async pull(controller) {
      if (next === file.parts.length) return controller.close();
      const part = file.parts[next++];
      const key = `${manifest.version}/${part.file}`;
      let data = await cacheGet(key); // en la caché van comprimidos
      if (data && data.byteLength === part.bytes) {
        data = new Uint8Array(data);
        onBytes(part.bytes);
      } else {
        data = await download(part, onBytes);
        await cachePut(key, data.buffer);
      }
      controller.enqueue(data);
    },
  });
  const out = new Uint8Array(file.raw);
  const reader = source.pipeThrough(new DecompressionStream('gzip')).getReader();
  let at = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (at + value.length > file.raw) throw new Error('tamaño descomprimido incorrecto');
    out.set(value, at);
    at += value.length;
  }
  if (at !== file.raw) throw new Error('tamaño descomprimido incorrecto');
  return out;
}

async function loadFile(name, onBytes) {
  const file = manifest.files[name];
  let counted = 0;
  const count = (n) => { counted += n; onBytes(n); };
  for (let attempt = 0; ; attempt++) {
    try {
      return await gunzipParts(file, count);
    } catch (e) {
      if (e instanceof Friendly) throw e;
      // caché o descarga corrupta: se borra y se baja de nuevo una vez
      for (const part of file.parts) await cacheDelete(`${manifest.version}/${part.file}`);
      onBytes(-counted);
      counted = 0;
      if (attempt >= 1) throw new Friendly(`El modelo descargado está dañado (${name}). Inténtalo de nuevo.`);
    }
  }
}

// ---------- sesiones ----------
const sessions = {};
let ortReady = false;

async function ensureModels(model, wantSpeaker) {
  await loadManifest();
  for (const key of Object.keys(sessions)) {
    if (key !== 'speaker' && !key.startsWith(model)) { await sessions[key].release(); delete sessions[key]; }
  }
  const names = [`${model}-enc`, `${model}-dec`, ...(wantSpeaker ? ['speaker'] : [])].filter((n) => !sessions[n]);
  if (!ortReady) names.unshift('ort-wasm');
  if (!names.length) return;
  const total = names.reduce((s, n) => s + manifest.files[n].bytes, 0);
  let loaded = 0, last = 0;
  const onBytes = (n) => {
    loaded += n;
    const now = performance.now();
    if (now - last > 100 || loaded === total) {
      last = now;
      progress('modelo', loaded / total, { loaded, total });
    }
  };
  onBytes(0);
  for (const name of names) {
    let data = await loadFile(name, onBytes);
    if (name === 'ort-wasm') {
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;
      ort.env.wasm.wasmBinary = data.buffer;
      ortReady = true;
    } else {
      sessions[name] = await ort.InferenceSession.create(data, { executionProviders: ['wasm'], logSeverityLevel: 3 });
    }
    data = null;
  }
}

// ---------- tokenizador ----------
let tokenBytes, ranks;
async function loadTokens() {
  if (tokenBytes) return;
  const res = await fetch(url('models/tokens.json'));
  if (!res.ok) throw new Friendly('No se pudo cargar el vocabulario del modelo.');
  const list = await res.json();
  // el token vacío viene marcado como "=", que atob no admite
  tokenBytes = list.map((b64) => Uint8Array.from(atob(b64.length % 4 ? '' : b64), (c) => c.charCodeAt(0)));
}

// BPE para el vocabulario del usuario (el índice del token es su rango)
function encodeText(text) {
  if (!ranks) {
    ranks = new Map();
    tokenBytes.forEach((b, i) => { if (b.length) ranks.set(String.fromCharCode(...b), i); });
  }
  const words = text.match(/'(?:s|t|re|ve|m|ll|d)| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+/gu) || [];
  const out = [];
  for (const word of words) {
    const parts = Array.from(new TextEncoder().encode(word), (b) => String.fromCharCode(b));
    for (;;) {
      let best = Infinity, at = -1;
      for (let i = 0; i + 1 < parts.length; i++) {
        const r = ranks.get(parts[i] + parts[i + 1]);
        if (r !== undefined && r < best) { best = r; at = i; }
      }
      if (at < 0) break;
      parts.splice(at, 2, parts[at] + parts[at + 1]);
    }
    for (const p of parts) out.push(ranks.get(p));
  }
  return out;
}

function decodeText(tokens) {
  const bytes = [];
  for (const t of tokens) bytes.push(...tokenBytes[t]);
  return new TextDecoder().decode(new Uint8Array(bytes)).replace(/\uFFFD/g, '').replace(/\s+/g, ' ').trim();
}

// ---------- decodificador ----------
const int64 = (values, dims) => new ort.Tensor('int64', BigInt64Array.from(values, (v) => BigInt(v)), dims);
const noBias = new Float32Array(VOCAB);

async function runDecoder(model, cross, prompt, { max, maxts, rules = true, temp = 0, bias = noBias }) {
  const out = await sessions[`${model}-dec`].run({
    prompt: int64(prompt, [1, prompt.length]),
    cross_k: cross.n_layer_cross_k,
    cross_v: cross.n_layer_cross_v,
    max: int64([max], []),
    maxts: int64([maxts], []),
    rules: new ort.Tensor('bool', Uint8Array.of(rules ? 1 : 0), []),
    temp: new ort.Tensor('float32', Float32Array.of(temp), []),
    bias: new ort.Tensor('float32', bias, [VOCAB]),
  });
  return { tokens: Array.from(out.tokens.data, Number), logprobs: Array.from(out.logprobs.data) };
}

async function detectLanguage(model, cross) {
  const bias = new Float32Array(VOCAB).fill(-1e9);
  for (const id of Object.values(manifest.languages)) bias[id] = 0;
  const { tokens } = await runDecoder(model, cross, [SOT], { max: 1, maxts: TS, rules: false, bias });
  return Object.keys(manifest.languages).find((k) => manifest.languages[k] === tokens[0]) || 'es';
}

// tokens -> segmentos con tiempos relativos a la ventana
function parse(tokens, logprobs, dur) {
  const segs = [];
  let start = null, lastEnd = 0, text = [], lps = [];
  const close = (end, closed) => {
    const str = decodeText(text);
    const s = Math.min(start ?? lastEnd, dur), e = Math.min(end, dur);
    if (/[\p{L}\p{N}]/u.test(str)) {
      segs.push({ start: s, end: Math.max(e, s + 0.02), text: str, closed,
        lp: lps.reduce((a, b) => a + b, 0) / lps.length, n: lps.length });
    }
    lastEnd = e;
    start = null;
    text = [];
    lps = [];
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === EOT) break;
    if (t >= TS) {
      const time = (t - TS) * 0.02;
      if (text.length) close(time, true); else start = time;
    } else if (t < EOT) {
      text.push(t);
      lps.push(logprobs[i]);
    }
  }
  if (text.length) close(dur, false);
  return segs;
}

async function compressionRatio(text) {
  const raw = new TextEncoder().encode(text);
  if (raw.length < 40 || typeof CompressionStream === 'undefined') return 1;
  const packed = new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'));
  return raw.length / (await new Response(packed).arrayBuffer()).byteLength;
}

async function decodeWindow(model, cross, prompt, dur) {
  const max = Math.min(224, 440 - prompt.length);
  const maxts = TS + Math.round(dur / 0.02);
  let best = null;
  for (const temp of [0, 0.2, 0.4, 0.6]) {
    const { tokens, logprobs } = await runDecoder(model, cross, prompt, { max, maxts, temp });
    const segs = parse(tokens, logprobs, dur);
    const n = segs.reduce((s, x) => s + x.n, 0);
    const lp = n ? segs.reduce((s, x) => s + x.lp * x.n, 0) / n : 0;
    const repeats = (await compressionRatio(segs.map((s) => s.text).join(' '))) > 2.4;
    const result = { segs, lp, repeats, truncated: tokens[tokens.length - 1] !== EOT };
    const score = (r) => r.lp - (r.repeats ? 100 : 0);
    if (!best || score(result) > score(best)) best = result;
    if (!repeats && lp >= -1.0) break;
  }
  return best;
}

const GHOSTS = /^(subtítulos (realizados )?por la comunidad de amara\.org|subtitulado por la comunidad de amara\.org|(muchas )?gracias por ver( el)?( este)? v[ií]deo|(muchas )?gracias por ver|suscríbete( al canal)?|thank you( for watching)?|thanks for watching|legendas pela comunidade amara\.org|sous-titres réalisés par la communauté d'amara\.org)$/i;
const isGhost = (segs) => {
  const all = segs.map((s) => s.text).join(' ').replace(/[¡!¿?"…]/g, '').replace(/\.+$/, '').trim();
  return GHOSTS.test(all);
};

// ---------- energía y ventanas ----------
const HOP = SR / 50; // 20 ms

// RMS en ventanas de 100 ms cada 20 ms
function energy(x) {
  const blocks = Math.ceil(x.length / HOP);
  const sq = new Float64Array(blocks), cnt = new Float64Array(blocks);
  for (let i = 0; i < x.length; i++) { const b = (i / HOP) | 0; sq[b] += x[i] * x[i]; cnt[b]++; }
  const out = new Float32Array(blocks);
  for (let b = 0; b < blocks; b++) {
    let s = 0, c = 0;
    for (let k = Math.max(0, b - 2); k <= Math.min(blocks - 1, b + 2); k++) { s += sq[k]; c += cnt[k]; }
    out[b] = Math.sqrt(s / c);
  }
  return out;
}

function threshold(e) {
  const sorted = Float32Array.from(e).sort();
  const q = (p) => sorted[Math.min(sorted.length - 1, (p * sorted.length) | 0)] || 0;
  return Math.max(0.0012, Math.min(q(0.1) * 3, q(0.95) * 0.15));
}

// punto más silencioso entre 20 y 29 s
function cutPoint(x) {
  const e = energy(x);
  let best = 29 * 50;
  for (let b = 20 * 50; b <= 29 * 50 && b < e.length; b++) if (e[b] < e[best]) best = b;
  return best * HOP;
}

// [inicio, fin) de la voz dentro de x, o null
function voiced(x) {
  const e = energy(x), thr = threshold(e);
  let a = -1, b = -1, count = 0;
  for (let i = 0; i < e.length; i++) {
    if (e[i] > thr) { if (a < 0) a = i; b = i; count++; }
  }
  if (count < 8) return null;
  return [Math.max(0, a * HOP - 0.2 * SR), Math.min(x.length, (b + 1) * HOP + 0.3 * SR)];
}

// acerca las marcas de Whisper a donde de verdad empieza y acaba la voz
function snap(seg, e, thr) {
  let a = Math.max(0, Math.floor(seg.start * 50)), b = Math.min(e.length, Math.ceil(seg.end * 50));
  while (a < b && e[a] <= thr) a++;
  while (b > a && e[b - 1] <= thr) b--;
  if (b - a < 5) return;
  const start = Math.max(seg.start, a / 50 - 0.05), end = Math.min(seg.end, b / 50 + 0.05);
  seg.start = start;
  seg.end = Math.max(end, start + 0.1);
}

// ---------- hablantes ----------
async function embed(x) {
  const { data, frames } = fbank(x);
  if (frames < 10) return null;
  const out = await sessions.speaker.run({ [sessions.speaker.inputNames[0]]: new ort.Tensor('float32', data, [1, frames, 80]) });
  const v = Float32Array.from(out[sessions.speaker.outputNames[0]].data);
  const norm = Math.hypot(...v) || 1;
  return v.map((a) => a / norm);
}

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

// aglomerativo por enlace medio en coseno; devuelve la etiqueta de cada vector
function cluster(vectors, weights, speakers) {
  const n = vectors.length;
  const sim = Array.from({ length: n }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) sim[i][j] = sim[j][i] = dot(vectors[i], vectors[j]);
  const size = new Array(n).fill(1), members = vectors.map((_, i) => [i]), alive = new Array(n).fill(true);
  const near = new Int32Array(n).fill(-1);
  const findNear = (i) => {
    let best = -1;
    for (let j = 0; j < n; j++) if (j !== i && alive[j] && (best < 0 || sim[i][j] > sim[i][best])) best = j;
    near[i] = best;
  };
  for (let i = 0; i < n; i++) findNear(i);
  let count = n;
  while (count > 1) {
    let a = -1;
    for (let i = 0; i < n; i++) if (alive[i] && (a < 0 || sim[i][near[i]] > sim[a][near[a]])) a = i;
    const b = near[a];
    if (speakers === 'auto' ? sim[a][b] < 0.5 && count <= 8 : count <= speakers) break;
    for (let j = 0; j < n; j++) {
      if (alive[j] && j !== a && j !== b) sim[a][j] = sim[j][a] = (sim[a][j] * size[a] + sim[b][j] * size[b]) / (size[a] + size[b]);
    }
    size[a] += size[b];
    members[a].push(...members[b]);
    alive[b] = false;
    count--;
    for (let i = 0; i < n; i++) if (alive[i] && (i === a || near[i] === a || near[i] === b)) findNear(i);
  }
  let groups = members.filter((_, i) => alive[i]);
  if (speakers === 'auto' && groups.length > 1) {
    // grupos con menos del 3 % del tiempo: se absorben en el más parecido
    const time = (g) => g.reduce((s, i) => s + weights[i], 0);
    const total = weights.reduce((a, b) => a + b, 0);
    const big = groups.filter((g) => time(g) >= 0.03 * total);
    if (big.length) {
      const mean = (g) => g.reduce((m, i) => m.map((v, k) => v + vectors[i][k] / g.length), new Float32Array(vectors[0].length));
      const centers = big.map(mean);
      for (const g of groups) {
        if (big.includes(g)) continue;
        const c = mean(g);
        let best = 0;
        for (let k = 1; k < big.length; k++) if (dot(c, centers[k]) > dot(c, centers[best])) best = k;
        big[best].push(...g);
      }
      groups = big;
    }
  }
  const label = new Array(n);
  groups.forEach((g, k) => g.forEach((i) => { label[i] = k; }));
  return label;
}

function assignSpeakers(segs, speakers) {
  let idx = segs.map((_, i) => i).filter((i) => segs[i].emb && segs[i].end - segs[i].start >= 1);
  if (!idx.length) idx = segs.map((_, i) => i).filter((i) => segs[i].emb);
  if (!idx.length) { for (const s of segs) s.speaker = 0; return; }
  const labels = cluster(idx.map((i) => segs[i].emb), idx.map((i) => segs[i].end - segs[i].start), speakers);
  idx.forEach((i, k) => { segs[i].speaker = labels[k]; });
  const done = new Set(idx);
  segs.forEach((s, i) => {
    if (done.has(i)) return;
    let best = idx[0], gap = Infinity; // el vecino más cercano en el tiempo
    for (const j of idx) {
      const d = Math.max(0, segs[j].start - s.end, s.start - segs[j].end);
      if (d < gap) { gap = d; best = j; }
    }
    s.speaker = segs[best].speaker;
  });
  const order = new Map(); // numeración por orden de aparición
  for (const s of segs) {
    if (!order.has(s.speaker)) order.set(s.speaker, order.size);
    s.speaker = order.get(s.speaker);
  }
}

// ---------- unión de frases ----------
function merge(segs) {
  const out = [];
  for (const s of segs) {
    const p = out[out.length - 1];
    if (p && p.window === s.window && p.speaker === s.speaker && s.start - p.end < 0.3
      && !/[.?!…]["»”)]?$/.test(p.text) && s.end - p.start <= 14 && p.text.length + s.text.length + 1 <= 200) {
      p.lp = (p.lp * p.n + s.lp * s.n) / (p.n + s.n);
      p.n += s.n;
      p.text += ` ${s.text}`;
      p.end = s.end;
    } else out.push({ ...s });
  }
  return out;
}

const round = (v) => Math.round(v * 100) / 100;
const publicSegment = (s, id) => ({
  id, start: round(s.start), end: round(s.end), text: s.text,
  speaker: s.speaker ?? null, conf: round(Math.min(1, Math.exp(s.lp))),
});

// ---------- trabajo completo ----------
async function transcribe(opts, duration) {
  const { model, speakers, vocabulary } = opts;
  await ensureModels(model, speakers !== 0);
  await loadTokens();

  let language = opts.language === 'auto' ? null : opts.language;
  if (language && !manifest.languages[language]) language = 'es';
  const vocab = vocabulary.trim() ? encodeText(` ${vocabulary.trim()}`).slice(0, 100) : [];

  const segs = [];
  const started = performance.now();
  let pos = 0, windowId = 0, liveId = 0;
  progress('transcribiendo', 0);

  while (pos < duration - 0.05) {
    let audio = await readAudio(pos, 30);
    if (!audio.length) break;
    let length = audio.length;
    if (length > 29 * SR) length = cutPoint(audio);
    let advance = length / SR;
    const chunk = audio.subarray(0, length);
    const span = voiced(chunk);
    if (span) {
      const offset = span[0] / SR;
      const speech = chunk.subarray(span[0], span[1]);
      const dur = speech.length / SR;
      const cross = await sessions[`${model}-enc`].run({ mel: new ort.Tensor('float32', logMel(speech), [1, 80, 3000]) });
      language ||= await detectLanguage(model, cross);
      const prompt = [...(vocab.length ? [SOT_PREV, ...vocab] : []), SOT, manifest.languages[language], TRANSCRIBE];
      const res = await decodeWindow(model, cross, prompt, dur);
      for (const t of Object.values(cross)) t.dispose();

      let found = res.segs;
      // se llenó el cupo de tokens: se descarta la frase a medias y se retoma desde la última completa
      if (res.truncated && !res.repeats) {
        const done = found.filter((s) => s.closed);
        const last = done[done.length - 1];
        if (last && last.end > 1) { found = done; advance = offset + last.end; }
      }
      const e = energy(speech), thr = threshold(e);
      const rms = Math.sqrt(speech.reduce((s, v) => s + v * v, 0) / speech.length);
      if ((res.lp < -1.5 && rms < 0.01) || (res.lp < -0.5 && isGhost(found))) found = [];

      const fresh = [];
      for (const s of found) {
        snap(s, e, thr);
        const seg = { ...s, start: pos + offset + s.start, end: pos + offset + s.end, window: windowId };
        if (speakers !== 0 && seg.end - seg.start >= 0.4) {
          let a = Math.floor(s.start * SR), b = Math.ceil(s.end * SR);
          if (b - a > 6 * SR) { a = Math.floor((a + b) / 2) - 3 * SR; b = a + 6 * SR; }
          seg.emb = await embed(speech.subarray(a, b));
        }
        fresh.push(seg);
      }
      segs.push(...fresh);
      for (const s of merge(fresh)) post('segment', { segment: publicSegment(s, liveId++) });
    }
    pos += advance;
    windowId++;
    const elapsed = (performance.now() - started) / 1000;
    progress('transcribiendo', pos / duration, { etaSec: Math.max(0, (duration - pos) * elapsed / pos) });
  }

  if (speakers !== 0 && segs.length) {
    progress('hablantes', 0);
    assignSpeakers(segs, speakers);
    progress('hablantes', 1);
  }
  return {
    language: language || 'es',
    duration,
    segments: merge(segs).map(publicSegment),
  };
}
