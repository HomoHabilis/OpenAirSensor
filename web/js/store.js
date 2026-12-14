// Measurement history in IndexedDB. Each record: {t: epoch ms, deviceTs: string|null, values: {key: number}}
const DB = 'airsafe';
const STORE = 'readings';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 't' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const result = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(result?.result ?? result);
    t.onerror = () => reject(t.error);
  });
}

export const addReading = (rec) => tx('readwrite', (s) => s.put(rec));
export const allReadings = () => tx('readonly', (s) => s.getAll());
export const clearReadings = () => tx('readwrite', (s) => s.clear());

export function toCsv(rows, keys) {
  const head = ['time', 'device_time', ...keys];
  const lines = rows.map((r) => [new Date(r.t).toISOString(), r.deviceTs ?? '', ...keys.map((k) => r.values[k] ?? '')].join(','));
  return [head.join(','), ...lines].join('\n') + '\n';
}
