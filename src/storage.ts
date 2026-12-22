// Persists the open map in IndexedDB so a reload — or iOS closing the
// home-screen app — doesn't lose work. The image blob and the small, often
// changing state are stored separately so edits don't rewrite the image.

import { store, type Doc } from './state';
import { debounce } from './ui';

type DocState = Omit<Doc, 'blob'>;

const DB_NAME = 'lap-web';
const STORE_NAME = 'session';
const IMAGE_KEY = 'image';
const STATE_KEY = 'state';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE_NAME);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function transact(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => void): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode);
      fn(tx.objectStore(STORE_NAME));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function saveDoc(doc: Doc) {
  const { blob, ...state } = doc;
  await transact('readwrite', (s) => {
    s.put(blob, IMAGE_KEY);
    s.put(state, STATE_KEY);
  });
}

async function saveDocState(doc: Doc) {
  const { blob: _blob, ...state } = doc;
  await transact('readwrite', (s) => s.put(state, STATE_KEY));
}

export async function loadDoc(): Promise<Doc | undefined> {
  let blob: Blob | undefined;
  let state: DocState | undefined;
  await transact('readonly', (s) => {
    const b = s.get(IMAGE_KEY);
    const st = s.get(STATE_KEY);
    b.onsuccess = () => (blob = b.result);
    st.onsuccess = () => (state = st.result);
  });
  return blob && state ? { ...state, blob } : undefined;
}

async function clearDoc() {
  await transact('readwrite', (s) => s.clear());
}

/** Mirror store changes into IndexedDB. */
export function bindPersistence() {
  const saveState = debounce(() => store.doc && saveDocState(store.doc).catch(warn), 400);
  store.subscribe((change) => {
    if (change === 'open' && store.doc) saveDoc(store.doc).catch(warn);
    else if (change === 'close') clearDoc().catch(warn);
    else if (change !== 'lock') saveState();
  });
}

function warn(err: unknown) {
  console.warn('Could not save your map on this device', err);
}
