// Persists the open map in IndexedDB so a reload — or iOS closing the
// home-screen app — doesn't lose work. The image blob and the small, often
// changing state are stored separately so edits don't rewrite the image.

import { isDefaultMask, sanitizeMask } from './alignment-mask';
import { store, type Doc } from './state';
import { debounce } from './ui';

type DocState = Omit<Doc, 'blob'>;

const DB_NAME = 'lap-web';
const STORE_NAME = 'session';
const IMAGE_KEY = 'image';
const STATE_KEY = 'state';
/** localStorage: lock, pan mode and the folded panel, small and read before the map shows. */
const UI_KEY = 'ui';

export interface UiState {
  locked: boolean;
  panMode: boolean;
  collapsed: boolean;
}

/** One connection for the page's lifetime, reopened if the browser closes it. */
let db: Promise<IDBDatabase> | undefined;

function openDb(): Promise<IDBDatabase> {
  db ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE_NAME);
    req.onsuccess = () => {
      const conn = req.result;
      const forget = () => {
        conn.close();
        db = undefined;
      };
      conn.onclose = forget;
      conn.onversionchange = forget;
      resolve(conn);
    };
    req.onerror = () => reject(req.error);
  }).catch((err) => {
    db = undefined;
    throw err;
  });
  return db;
}

async function transact(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => void): Promise<void> {
  const conn = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = conn.transaction(STORE_NAME, mode);
    fn(tx.objectStore(STORE_NAME));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** The state alone by default: edits mustn't rewrite the image. */
async function saveDoc(doc: Doc, withImage = false) {
  const { blob, ...state } = doc;
  await transact('readwrite', (s) => {
    if (withImage) s.put(blob, IMAGE_KEY);
    s.put(state, STATE_KEY);
  });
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
  if (!blob || !state) return undefined;
  const mask = state.alignmentMask && sanitizeMask(state.alignmentMask);
  return { ...state, alignmentMask: mask && !isDefaultMask(mask) ? mask : undefined, blob };
}

/** A value saved in localStorage as JSON; undefined if missing or unreadable. */
export function readJson<T>(key: string): T | undefined {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') ?? undefined;
  } catch {
    return undefined;
  }
}

/** How the controls were left on the last visit, if saved. */
export function loadUiState(): UiState | undefined {
  const ui = readJson<UiState>(UI_KEY);
  return typeof ui?.locked === 'boolean' ? ui : undefined;
}

function saveUiState() {
  const ui: UiState = {
    locked: store.locked,
    panMode: store.panMode,
    collapsed: document.getElementById('panel')!.classList.contains('collapsed'),
  };
  localStorage.setItem(UI_KEY, JSON.stringify(ui));
}

async function clearDoc() {
  await transact('readwrite', (s) => s.clear());
}

/** Mirror store changes into IndexedDB, and the controls' state into localStorage. */
export function bindPersistence() {
  const saveState = debounce(() => store.doc && saveDoc(store.doc).catch(warn), 400);
  store.subscribe((change) => {
    if (change === 'open' || change === 'mode') saveUiState();
    if (change === 'open' && store.doc) saveDoc(store.doc, true).catch(warn);
    else if (change === 'close') clearDoc().catch(warn);
    else if (change !== 'mode') saveState();
  });
  // The panel folds from several places (grip, auto-align, opening a GeoTIFF).
  new MutationObserver(saveUiState).observe(document.getElementById('panel')!, { attributeFilter: ['class'] });
}

function warn(err: unknown) {
  console.warn('Could not save your map on this device', err);
}
