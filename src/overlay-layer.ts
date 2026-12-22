// Draws the open map image on the MapLibre map and keeps it in sync with the store.

import type { ImageSource, Map as MLMap } from 'maplibre-gl';
import { lngLatCorners } from './geo';
import { decode, displayUrl } from './image';
import { store } from './state';

const SOURCE = 'overlay';
const LAYER = 'overlay';

export function bindOverlayLayer(map: MLMap) {
  let url: string | undefined;
  let loadToken = 0;
  // Whether layers can be added. Not map.isStyleLoaded(): that stays false
  // while basemap tiles download, and 'style.load' won't fire again.
  let styleReady = false;

  const remove = () => {
    if (!styleReady) return;
    if (map.getLayer(LAYER)) map.removeLayer(LAYER);
    if (map.getSource(SOURCE)) map.removeSource(SOURCE);
  };

  const add = () => {
    const doc = store.doc;
    if (!doc || !url || !styleReady) return;
    remove();
    map.addSource(SOURCE, { type: 'image', url, coordinates: lngLatCorners(doc.placement) });
    map.addLayer({
      id: LAYER,
      type: 'raster',
      source: SOURCE,
      paint: { 'raster-opacity': doc.opacity, 'raster-fade-duration': 0 },
    });
  };

  const setImage = async (blob: Blob | undefined) => {
    const token = ++loadToken;
    if (url) URL.revokeObjectURL(url);
    url = undefined;
    remove();
    if (!blob) return;
    const bitmap = await decode(blob);
    const next = await displayUrl(bitmap);
    bitmap.close();
    if (token !== loadToken) return URL.revokeObjectURL(next); // superseded
    url = next;
    add();
  };

  // A basemap switch replaces the style, which drops our layer; re-add it.
  map.on('styledataloading', () => (styleReady = false));
  map.on('style.load', () => {
    styleReady = true;
    add();
  });

  store.subscribe((change) => {
    const doc = store.doc;
    switch (change) {
      case 'open':
      case 'close':
        void setImage(doc?.blob);
        break;
      case 'placement':
        if (doc) map.getSource<ImageSource>(SOURCE)?.setCoordinates(lngLatCorners(doc.placement));
        break;
      case 'opacity':
        if (doc && map.getLayer(LAYER)) map.setPaintProperty(LAYER, 'raster-opacity', doc.opacity);
        break;
    }
  });
}
