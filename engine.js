// Fachada del motor en el hilo principal: es lo único que usa la interfaz.
import { openAudio } from './audio.js';

export const MODES = {
  rapido: { label: 'Rápido', model: 'base', mb: 60, speakerMb: 26 },
  preciso: { label: 'Preciso', model: 'small', mb: 177, speakerMb: 26 },
};

export async function probe(file) {
  const a = await openAudio(file);
  return { duration: a.duration, kind: a.kind };
}

export async function peaks(file, n) {
  const a = await openAudio(file);
  const p = await a.peaks(n);
  let max = 0;
  for (const v of p) max = Math.max(max, v);
  if (max > 0) for (let i = 0; i < n; i++) p[i] /= max;
  return p;
}

// speakers distinto de 0: también tiene que estar el modelo de hablantes
export async function modelReady(mode, speakers = 0) {
  try {
    const man = await (await fetch(new URL('models/manifest.json', import.meta.url))).json();
    const m = MODES[mode].model;
    const need = ['ort-wasm', `${m}-enc`, `${m}-dec`, ...(speakers && speakers !== '0' ? ['speaker'] : [])]
      .flatMap((k) => man.files[k].parts.map((p) => `${man.version}/${p.file}`));
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('oido-modelos', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('partes');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const store = db.transaction('partes').objectStore('partes');
    const counts = await Promise.all(need.map((k) => new Promise((res, rej) => {
      const r = store.count(k);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    })));
    db.close();
    return counts.every((c) => c > 0);
  } catch {
    return false;
  }
}

let worker = null;  // se conserva entre trabajos (con las sesiones cargadas)
let running = null; // trabajo en curso

function killWorker() {
  worker?.terminate();
  worker = null;
}

export function transcribe(file, opts = {}) {
  let settle;
  const job = {};
  const promise = new Promise((resolve, reject) => {
    const end = (fn, value) => {
      if (running !== job) return;
      running = null;
      fn(value);
    };
    settle = { resolve: (v) => end(resolve, v), reject: (e) => end(reject, e) };
  });
  const cancel = () => {
    if (running !== job) return;
    killWorker();
    const e = new Error('Transcripción cancelada.');
    e.name = 'AbortError';
    settle.reject(e);
  };
  if (running) return { promise: Promise.reject(new Error('Ya hay una transcripción en curso.')), cancel() {} };
  running = job;
  run(file, opts, job, settle).catch((e) => {
    if (running !== job) return;
    killWorker();
    settle.reject(e);
  });
  return { promise, cancel };
}

async function run(file, opts, job, settle) {
  const { onProgress, onSegment, ...rest } = opts;
  const started = performance.now();
  onProgress?.({ phase: 'audio', ratio: 0, etaSec: null });
  const audio = await openAudio(file);
  if (running !== job) return;

  worker ||= new Worker(new URL('worker.js', import.meta.url), { type: 'module' });
  const w = worker;
  w.onerror = (ev) => {
    ev.preventDefault();
    if (running !== job) return;
    killWorker();
    settle.reject(new Error('El motor de transcripción se detuvo. Puede que falte memoria: prueba el modo Rápido.'));
  };
  w.onmessage = async ({ data: m }) => {
    if (running !== job) return;
    if (m.type === 'need') {
      try {
        const samples = await audio.read(m.start, m.len);
        const copy = samples.slice();
        if (running === job) w.postMessage({ type: 'audio', samples: copy }, [copy.buffer]);
      } catch (e) {
        if (running !== job) return;
        killWorker();
        settle.reject(e);
      }
    } else if (m.type === 'progress') onProgress?.(m.info);
    else if (m.type === 'segment') onSegment?.(m.segment);
    else if (m.type === 'done') {
      settle.resolve({ ...m.result, elapsedSec: (performance.now() - started) / 1000 });
    } else if (m.type === 'error') {
      killWorker();
      const e = new Error(m.message);
      e.detail = m.detail;
      settle.reject(e);
    }
  };
  w.postMessage({
    type: 'job',
    duration: audio.duration,
    opts: {
      mode: MODES[rest.mode] ? rest.mode : 'rapido',
      model: (MODES[rest.mode] || MODES.rapido).model,
      language: rest.language || 'es',
      speakers: rest.speakers === 'auto' ? 'auto' : Number(rest.speakers) || 0,
      vocabulary: String(rest.vocabulary || ''),
    },
  });
}
