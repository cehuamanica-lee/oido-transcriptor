// Biblioteca en IndexedDB. Si IndexedDB falla, todo queda en memoria durante la sesión.
const DB = 'oido';
const MAX_AUDIO = 150 * 1024 * 1024;
const mem = { items: new Map(), audio: new Map() };
let dbp = null;
export let persistent = true;

function open() {
  dbp ??= new Promise(resolve => {
    const fail = () => { persistent = false; resolve(null); };
    try {
      const rq = indexedDB.open(DB, 1);
      rq.onupgradeneeded = () => {
        rq.result.createObjectStore('items', { keyPath: 'id' });
        rq.result.createObjectStore('audio');
      };
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = rq.onblocked = fail;
    } catch { fail(); }
  });
  return dbp;
}

async function run(store, mode, fn) {
  const db = await open();
  if (!db) throw new Error('sin IndexedDB');
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const rq = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(rq?.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

// Devuelve false si solo se pudo guardar en memoria
export async function save(item) {
  try {
    await run('items', 'readwrite', s => s.put(item));
    mem.items.delete(item.id);
    return true;
  } catch {
    mem.items.set(item.id, item);
    return false;
  }
}

export async function get(id) {
  if (mem.items.has(id)) return mem.items.get(id);
  try { return await run('items', 'readonly', s => s.get(id)) || null; } catch { return null; }
}

export async function list() {
  let all = [];
  try { all = await run('items', 'readonly', s => s.getAll()); } catch { /* solo memoria */ }
  const map = new Map(all.map(x => [x.id, x]));
  for (const [k, v] of mem.items) map.set(k, v);
  return [...map.values()].sort((a, b) => b.created - a.created);
}

export async function remove(id) {
  mem.items.delete(id);
  mem.audio.delete(id);
  try {
    await run('items', 'readwrite', s => s.delete(id));
    await run('audio', 'readwrite', s => s.delete(id));
  } catch { /* nada que borrar */ }
}

// El audio queda siempre disponible en la sesión; en disco solo si pesa menos de 150 MB
export async function saveAudio(id, blob) {
  mem.audio.set(id, blob);
  if (blob.size >= MAX_AUDIO) return false;
  try {
    await run('audio', 'readwrite', s => s.put(blob, id));
    return true;
  } catch { return false; }
}

export async function getAudio(id) {
  if (mem.audio.has(id)) return mem.audio.get(id);
  try { return await run('audio', 'readonly', s => s.get(id)) || null; } catch { return null; }
}
