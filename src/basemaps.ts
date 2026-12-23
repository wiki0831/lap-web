import type { StyleSpecification } from 'maplibre-gl';

// Free basemaps that need no API key. Tiles viewed online are cached by the
// service worker (see vite.config.ts) for offline use.

export type BasemapId = 'topo' | 'streets' | 'satellite' | 'sentinel' | 'usgs';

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
  // Sentinel-2 cloudless 2016, global ~10 m mosaic. The 2016 edition is CC-BY 4.0;
  // later years are CC-BY-NC-SA, so don't bump the year without checking use.
  sentinel: rasterStyle(
    ['https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg'],
    '<a href="https://s2maps.eu">Sentinel-2 cloudless</a> by EOX IT Services GmbH ' +
      '(contains modified Copernicus Sentinel data 2016)',
    15,
  ),
  // USGS National Map orthoimagery (NAIP), US only, public domain. Cached to z16.
  usgs: rasterStyle(
    ['https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}'],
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
