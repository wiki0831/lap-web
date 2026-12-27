// Opening, restoring and removing the map image.

import type { Map as MLMap } from 'maplibre-gl';
import { placementInView, type Actions } from './actions';
import type { Placement } from './geo';
import { loadFile, type LoadedImage } from './image';
import { store } from './state';
import { loadDoc, loadUiState } from './storage';
import { $, setBusy, toast } from './ui';

const DEFAULT_OPACITY = 0.6;
/** GeoTIFFs are already aligned: show them as a map layer. */
const GEOTIFF_OPACITY = 1;
/** Below this zoom the view is too wide to be the trail map's area. */
const REGIONAL_ZOOM = 8;
const GPS_ZOOM = 13;

export function bindFiles(map: MLMap, actions: Actions) {
  const picker = $<HTMLInputElement>('file');

  const pick = () => {
    picker.value = '';
    picker.click();
  };

  const open = async (file: File) => {
    setBusy(/\.pdf$/i.test(file.name) ? 'Rendering PDF…' : 'Loading image…');
    try {
      const image = await loadFile(file, setBusy);
      if (image.placement) return openPlaced(image, image.placement);
      if (image.crs === undefined && /\.tiff?$/i.test(file.name)) {
        toast('This TIFF has no georeferencing; place it by hand or use Auto-align.', 5000);
      }
      if (image.gps) {
        map.jumpTo({ center: image.gps, zoom: Math.max(map.getZoom(), GPS_ZOOM) });
        toast('Placed where the photo was taken. Tap Auto-align to match it to aerial imagery (US only).', 5000);
      } else if (map.getZoom() < REGIONAL_ZOOM) {
        toast('Tip: search for the area, then tap Bring here to move the map there.', 5000);
      }
      const placement = placementInView(map, image);
      store.open({ ...image, placement, opacity: DEFAULT_OPACITY });
      // The panel opening shrinks the visible area: frame the map in what is left of it.
      void actions.fitToOverlayAfterLayout(placement, 0);
    } catch (err) {
      console.error(err);
      toast(`Couldn’t open that file: ${(err as Error).message || 'unsupported format'}`, 5000);
    } finally {
      setBusy(null);
    }
  };

  /** A GeoTIFF: open it where it belongs, as a viewer (on-map editing off). */
  const openPlaced = (image: LoadedImage, placement: Placement) => {
    const { placement: _p, crs, ...rest } = image;
    store.open({ ...rest, placement, opacity: GEOTIFF_OPACITY, georeferenced: true });
    void actions.fitToOverlayAfterLayout(placement, 0);
    toast(`Opened GeoTIFF (${crs}). Locked; tap 🔒 or press L to edit it.`, 5000);
  };

  $('open-empty').addEventListener('click', pick);
  $('replace').addEventListener('click', pick);
  picker.addEventListener('change', () => {
    const file = picker.files?.[0];
    if (file) void open(file);
  });

  $('remove').addEventListener('click', () => {
    if (store.doc && confirm('Remove this map? Its alignment will be lost.')) store.close();
  });

  bindDropAndPaste(open);
}

/** Reopen the map from the last visit, if any. */
export async function restoreLastDoc(actions: Actions) {
  const doc = await loadDoc().catch(() => undefined);
  if (!doc) return;
  // Controls as they were left: lock, pan mode and the folded panel.
  const ui = loadUiState();
  store.open(doc, ui);
  if (ui) $('panel').classList.toggle('collapsed', ui.collapsed);
  // Frame it once the panel it opens has taken its place.
  await actions.fitToOverlayAfterLayout(doc.placement, 0);
}

function bindDropAndPaste(open: (file: File) => void) {
  const overlay = $('drop');
  let depth = 0;

  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    depth++;
    overlay.hidden = false;
  });
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) overlay.hidden = true;
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    overlay.hidden = true;
    const file = e.dataTransfer?.files?.[0];
    if (file) open(file);
  });

  window.addEventListener('paste', (e) => {
    const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
    if (file) open(file);
  });
}
