import type { StyleSpecification } from 'maplibre-gl';

// Free basemaps that need no API key. Tiles viewed online are cached by the
// service worker (see vite.config.ts) for offline use.

export type BasemapId = 'topo' | 'streets' | 'satellite';

export const DEFAULT_BASEMAP: BasemapId = 'satellite';

/** Esri World Imagery tiles; also what auto-align matches maps against. */
export const IMAGERY_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';

export const BASEMAPS: Record<BasemapId, string | StyleSpecification> = {
  topo: rasterStyle(
    ['a', 'b', 'c'].map((s) => `https://${s}.tile.opentopomap.org/{z}/{x}/{y}.png`),
    '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, SRTM · ' +
      'Style © <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
    17,
  ),
  streets: 'https://tiles.openfreemap.org/styles/liberty',
  satellite: rasterStyle(
    [IMAGERY_TILES],
    'Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community',
    19,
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
