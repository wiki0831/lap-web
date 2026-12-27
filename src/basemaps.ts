import type { StyleSpecification } from 'maplibre-gl';

// Free basemaps that need no API key. Tiles viewed online are cached by the
// service worker (see vite.config.ts) for offline use.

export type BasemapId = 'topo' | 'streets' | 'usgs';

// USGS first: public-domain imagery to line maps up on (US only; elsewhere pick Streets or Topo).
export const DEFAULT_BASEMAP: BasemapId = 'usgs';

/**
 * What auto-align matches against (locally) or sends to a remote matcher: USGS imagery,
 * public domain, US only. Tile URL and the deepest zoom with detail.
 */
export const REFERENCE_IMAGERY = {
  tiles: 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}',
  maxZoom: 16,
};

export const BASEMAPS: Record<BasemapId, string | StyleSpecification> = {
  topo: rasterStyle(
    ['a', 'b', 'c'].map((s) => `https://${s}.tile.opentopomap.org/{z}/{x}/{y}.png`),
    '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, SRTM · ' +
      'Style © <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
    17,
  ),
  streets: 'https://tiles.openfreemap.org/styles/liberty',
  // USGS National Map orthoimagery (NAIP), US only, public domain. Cached to z16.
  usgs: rasterStyle(
    [REFERENCE_IMAGERY.tiles],
    'Imagery: USDA, USGS The National Map',
    16,
  ),
};

export function isBasemapId(id: string | null): id is BasemapId {
  return !!id && id in BASEMAPS;
}

function rasterStyle(tiles: string[], attribution: string, maxzoom: number): StyleSpecification {
  return {
    version: 8,
    sources: { base: { type: 'raster', tiles, tileSize: 256, maxzoom, attribution } },
    layers: [{ id: 'base', type: 'raster', source: 'base' }],
  };
}
