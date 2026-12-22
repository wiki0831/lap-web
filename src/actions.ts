// Placement edits that depend on the current map view (nudge distance,
// "bring here", zoom to overlay). Shared by the panel and keyboard shortcuts.

import maplibregl, { type LngLat, type Map as MLMap } from 'maplibre-gl';
import { lngLatCorners, metersPerPixel, offsetMeters, type Placement } from './geo';
import { store, type MapImage } from './state';

/** Fraction of the view's short side a newly opened map covers. */
const INITIAL_VIEW_FRACTION = 0.6;
const PHONE_MAX_WIDTH = 640;

export type Actions = ReturnType<typeof createActions>;

export function createActions(map: MLMap) {
  const viewMetersPerPixel = () => metersPerPixel(map.getCenter().lat, map.getZoom());

  return {
    /** Move by a number of screen pixels' worth of ground distance. */
    nudge(east: number, north: number, pixels = 1) {
      const doc = store.doc;
      if (!doc) return;
      const m = viewMetersPerPixel() * pixels;
      store.setPlacement(offsetMeters(doc.placement, east * m, north * m), 'nudge');
    },

    rotateBy(degrees: number) {
      const doc = store.doc;
      if (doc) store.updatePlacement({ rotation: doc.placement.rotation + degrees }, 'rotate');
    },

    scaleBy(factor: number) {
      const doc = store.doc;
      if (!doc) return;
      const { widthM, heightM } = doc.placement;
      store.updatePlacement({ widthM: widthM * factor, heightM: heightM * factor }, 'scale');
    },

    bringToCenter() {
      const { lng, lat } = map.getCenter();
      store.updatePlacement({ lng, lat });
    },

    fitToOverlay() {
      const doc = store.doc;
      if (!doc) return;
      const corners = lngLatCorners(doc.placement);
      const bounds = new maplibregl.LngLatBounds(corners[0], corners[0]);
      corners.forEach((c) => bounds.extend(c));
      map.fitBounds(bounds, { padding: viewPadding(), maxZoom: 19, duration: 600 });
    },
  };
}

/** A placement that centers the image in the view at a comfortable size. */
export function placementInView(
  map: MLMap,
  image: MapImage,
  center: LngLat = map.getCenter(),
  zoom = map.getZoom(),
): Placement {
  const canvas = map.getCanvas();
  const longPx = Math.min(canvas.clientWidth, canvas.clientHeight) * INITIAL_VIEW_FRACTION;
  const longM = longPx * metersPerPixel(center.lat, zoom);
  const ratio = image.width / image.height;
  return {
    lng: center.lng,
    lat: center.lat,
    widthM: ratio >= 1 ? longM : longM * ratio,
    heightM: ratio >= 1 ? longM / ratio : longM,
    rotation: 0,
  };
}

/** Keep the overlay clear of the side panel (desktop) or bottom sheet (phone). */
function viewPadding() {
  return window.innerWidth <= PHONE_MAX_WIDTH
    ? { top: 70, bottom: window.innerHeight * 0.45, left: 30, right: 30 }
    : { top: 80, bottom: 40, left: 40, right: 380 };
}
