// Placement edits that depend on the current map view (nudge distance,
// "bring here", zoom to overlay). Shared by the panel and keyboard shortcuts.

import maplibregl, { type LngLat, type Map as MLMap } from 'maplibre-gl';
import { lngLatCorners, metersPerPixel, offsetMeters, type Placement } from './geo';
import { store, type MapImage } from './state';

/** Fraction of the view's short side a newly opened map covers. */
const INITIAL_VIEW_FRACTION = 0.6;
const PHONE_MAX_WIDTH = 640;

/** Step sizes of the panel buttons and keyboard shortcuts; Shift picks the fast one. */
export const STEPS = {
  rotateDeg: { slow: 0.2, fast: 5 },
  scale: { slow: 0.005, fast: 0.05 },
  nudgePx: { slow: 1, fast: 10 },
} as const;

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

    /** Move to the center of the view and resize to fit it, as when first opened. */
    bringToCenter() {
      const doc = store.doc;
      if (!doc) return;
      const { lng, lat } = map.getCenter();
      // Same size as a newly opened map, keeping its rotation and width:height ratio.
      const fit = viewLongSideMeters(map);
      const { widthM, heightM } = doc.placement;
      const k = fit / Math.max(widthM, heightM);
      store.updatePlacement({ lng, lat, widthM: widthM * k, heightM: heightM * k });
    },

    /** Frame the overlay (or the given placement) in the view. */
    fitToOverlay(placement?: Placement, duration = 600) {
      const p = placement ?? store.doc?.placement;
      if (p) map.fitBounds(placementBounds(p), { padding: viewPadding(), maxZoom: 19, duration });
    },
  };
}

/** The lng/lat box around a (possibly rotated) placement. */
export function placementBounds(p: Placement) {
  const corners = lngLatCorners(p);
  const bounds = new maplibregl.LngLatBounds(corners[0], corners[0]);
  for (const c of corners) bounds.extend(c);
  return bounds;
}

/** A placement that centers the image in the view at a comfortable size. */
export function placementInView(
  map: MLMap,
  image: MapImage,
  center: LngLat = map.getCenter(),
  zoom = map.getZoom(),
): Placement {
  const longM = viewLongSideMeters(map, center.lat, zoom);
  const ratio = image.width / image.height;
  return {
    lng: center.lng,
    lat: center.lat,
    widthM: ratio >= 1 ? longM : longM * ratio,
    heightM: ratio >= 1 ? longM / ratio : longM,
    rotation: 0,
  };
}

/** Ground length of a newly placed map's long side: a share of the view's short side. */
function viewLongSideMeters(map: MLMap, lat = map.getCenter().lat, zoom = map.getZoom()) {
  const canvas = map.getCanvas();
  return Math.min(canvas.clientWidth, canvas.clientHeight) * INITIAL_VIEW_FRACTION * metersPerPixel(lat, zoom);
}

/** Keep the overlay clear of the side panel (desktop) or bottom sheet (phone). */
function viewPadding() {
  return window.innerWidth <= PHONE_MAX_WIDTH
    ? { top: 70, bottom: window.innerHeight * 0.45, left: 30, right: 30 }
    : { top: 80, bottom: 40, left: 40, right: 380 };
}
