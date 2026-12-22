import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import { registerSW } from 'virtual:pwa-register';

import { createActions } from './actions';
import { bindAutoAlign } from './auto-align';
import { BASEMAPS, DEFAULT_BASEMAP, isBasemapId } from './basemaps';
import { OverlayEditor } from './editor';
import { bindExportPanel } from './export-panel';
import { bindFiles, restoreLastDoc } from './files';
import { bindKeyboard } from './keyboard';
import { bindOverlayLayer } from './overlay-layer';
import { bindPanel } from './panel';
import { bindLocate, bindSearch } from './search';
import { store } from './state';
import { bindPersistence } from './storage';
import { $ } from './ui';
import { bindViewportGap } from './viewport';

// Offline support: caches the app (and viewed map tiles) for use without internet.
registerSW({ immediate: true });
bindViewportGap();

const VIEW_KEY = 'view';
const BASEMAP_KEY = 'basemap';

const map = createMap();

const editor = new OverlayEditor(map, {
  onChange: (p, gesture) => store.setPlacement(p, gesture),
  keepAspect: () => store.keepAspect,
});
store.subscribe((change) => {
  if (change === 'lock' || change === 'open') editor.setLocked(store.locked);
  if (change !== 'lock') editor.set(store.doc?.placement);
});

const actions = createActions(map);
bindOverlayLayer(map);
bindPanel(actions);
bindAutoAlign(actions);
bindExportPanel();
bindKeyboard(map, actions);
bindFiles(map);
bindSearch(map);
bindLocate(map);

// Restore before persisting, so reopening doesn't rewrite the saved image.
restoreLastDoc(map).finally(bindPersistence);

function createMap() {
  const savedView = readJson<{ center: [number, number]; zoom: number }>(VIEW_KEY);
  const savedBasemap = localStorage.getItem(BASEMAP_KEY);
  const basemap = isBasemapId(savedBasemap) ? savedBasemap : DEFAULT_BASEMAP;

  const map = new maplibregl.Map({
    container: 'map',
    style: BASEMAPS[basemap],
    center: savedView?.center ?? [-98.5, 39.5],
    zoom: savedView?.zoom ?? 3,
    // North-up only: keeps the editor math in plain screen space.
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
    maxPitch: 0,
    keyboard: false, // arrows nudge the overlay instead (see keyboard.ts)
    attributionControl: { compact: true },
  });
  map.touchZoomRotate.disableRotation();
  // Compact attribution opens expanded by default; start it collapsed (the ⓘ button shows it).
  map.once('load', () =>
    map.getContainer().querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'),
  );
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-left');
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');

  map.on('moveend', () => {
    const { lng, lat } = map.getCenter();
    localStorage.setItem(VIEW_KEY, JSON.stringify({ center: [lng, lat], zoom: map.getZoom() }));
  });

  const select = $<HTMLSelectElement>('basemap');
  select.value = basemap;
  select.addEventListener('change', () => {
    if (!isBasemapId(select.value)) return;
    localStorage.setItem(BASEMAP_KEY, select.value);
    map.setStyle(BASEMAPS[select.value]);
  });

  return map;
}

function readJson<T>(key: string): T | undefined {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') ?? undefined;
  } catch {
    return undefined;
  }
}
