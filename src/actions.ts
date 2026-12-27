// Placement edits that depend on the current map view (nudge distance,
// "bring here", zoom to overlay). Shared by the panel and keyboard shortcuts.

import maplibregl, { type LngLat, type Map as MLMap } from 'maplibre-gl';
import { lngLatCorners, metersPerPixel, offsetMeters, type Placement } from './geo';
import { store, type MapImage } from './state';

/** Fraction of the view's short side a newly opened map covers. */
const INITIAL_VIEW_FRACTION = 0.6;
/** Margin around the framed overlay, inside the map's visible area. */
const FIT_MARGIN = 30;

/** Step sizes of the panel buttons and keyboard shortcuts; Shift picks the fast one. */
export const STEPS = {
  rotateDeg: { slow: 0.2, fast: 5 },
  scale: { slow: 0.005, fast: 0.05 },
  nudgePx: { slow: 1, fast: 10 },
} as const;

export type Actions = ReturnType<typeof createActions>;

export function createActions(map: MLMap) {
  const viewMetersPerPixel = () => metersPerPixel(map.getCenter().lat, map.getZoom());
  const fitToOverlay = (placement?: Placement, duration = 600) => {
    const p = placement ?? store.doc?.placement;
    if (p) map.fitBounds(placementBounds(p), { padding: FIT_MARGIN, maxZoom: 19, duration });
  };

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
    fitToOverlay,

    /** Frame the overlay once a layout change (the panel shown, hidden or folded) has
     *  reached the camera padding, so it is framed in the visible area. */
    async fitToOverlayAfterLayout(placement?: Placement, duration = 600) {
      await afterLayout();
      fitToOverlay(placement, duration);
    },
  };
}

/** Resolves after the next layout, once bindViewPadding's ResizeObserver has run:
 *  observers fire after the first frame's callbacks, before the second frame. */
export function afterLayout() {
  return new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

/** The lng/lat box around a (possibly rotated) placement. */
function placementBounds(p: Placement) {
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

/** Keep the map's camera padding equal to the part of the map the top bar and the
 *  panel cover (side panel on desktop, bottom sheet of any height on phones), so
 *  fitBounds, flyTo and getCenter all work on the visible area. */
export function bindViewPadding(map: MLMap) {
  const panel = document.getElementById('panel')!;
  const bar = document.querySelector<HTMLElement>('.topbar')!;
  let first = true;

  const update = () => {
    const view = map.getContainer().getBoundingClientRect();
    const padding = { top: Math.max(0, bar.getBoundingClientRect().bottom - view.top), bottom: 0, left: 0, right: 0 };
    if (!panel.hidden) {
      const r = panel.getBoundingClientRect();
      // Full width means the bottom sheet; otherwise it is the side panel.
      if (r.width >= view.width * 0.9) padding.bottom = Math.max(0, view.bottom - r.top);
      else padding.right = Math.max(0, view.right - r.left);
    }
    if (first) {
      first = false;
      map.setPadding(padding);
      return;
    }
    // Keep what is on screen still: re-center on the point that is the middle of the new visible area.
    const x = (padding.left + view.width - padding.right) / 2;
    const y = (padding.top + view.height - padding.bottom) / 2;
    map.jumpTo({ center: map.unproject([x, y]), padding });
  };

  const observer = new ResizeObserver(update);
  observer.observe(panel);
  observer.observe(bar);
  observer.observe(map.getContainer());
}
