# Georeferencer

Line up a trail map (photo, scan or PDF) on a real map and export a GeoTIFF
for QGIS or any GIS app, or open an existing GeoTIFF to view it on the map. Runs entirely in the browser — no
server, no account, nothing uploaded — and works offline once installed.

## Using it

1. Search for the area (or paste `lat, lon`), or tap the location button. Not needed
   for photos with GPS EXIF or GeoTIFFs, which open where they belong.
2. Open the map image, PDF or GeoTIFF (or drop / paste it). Photos with GPS EXIF are
   placed where they were taken.
3. **Auto-align** (for maps drawn over satellite imagery): crop to just the map, and it
   is matched to Esri World Imagery around the photo's GPS position, or around where the
   overlay sits if there is no GPS. The fit (position, rotation, and separate width and
   height scale) is one undo step. It assumes the map is roughly north-up.
4. Align or fine-tune by hand:
   - drag the image to move; on touch, pinch to scale and twist to rotate
   - corner handles scale (hold Shift, or untick **Lock ratio**, to stretch freely)
   - side handles stretch one axis
   - the round handle rotates (Shift snaps to 15°)
   - fine controls: opacity, rotation, size in meters, center lat/lon, nudge pad
   - keys: arrows nudge · `[` `]` rotate · `-` `=` scale · Shift ×10 · `F` zoom to map ·
     `L` turn on-map drag & move off/on (the panel controls still work) ·
     ⌘/Ctrl-Z undo · ⇧⌘Z / Ctrl-Y redo
5. Pick a resolution and **Download GeoTIFF**: it renders and saves in one step. **Download again**
   and, on phones, **Share / Open in…** (to hand it to a map app) stay available until the next edit.
   **GDAL command** shows the equivalent `gdal_translate` + `gdalwarp` to run on the original file.

Work is saved on the device automatically and restored on the next visit.

## Viewing GeoTIFFs

Open a `.tif` and it is placed from its own georeferencing, fully opaque, with on-map
drag & move off (press `L` to edit it like any other map). Supported coordinate systems:
Web Mercator (EPSG:3857), lat/lon (WGS 84, NAD83, ETRS89) and UTM zones on those datums;
for anything else the app shows the `gdalwarp` command to reproject. Any TIFF compression
GDAL commonly writes works (JPEG, LZW, Deflate, PackBits, uncompressed), as do GDAL
internal masks, alpha bands, nodata and overviews. Large rasters are opened at up to
40 MP (16 MP on iPhone). Decoding is by [geotiff.js](https://geotiffjs.github.io/).

## The GeoTIFF

- EPSG:3857 (Web Mercator), north-up, square pixels at the image's native resolution
  (or ½ / ¼), so it opens anywhere without special rotation support
- JPEG tiles (quality 90, 512×512, ~5× smaller than lossless on photos/scans), with the area
  outside the map transparent via a GDAL internal mask — the layout of `gdal_translate -mask 4`
- written by a small in-browser encoder ([src/geotiff.ts](src/geotiff.ts), [src/tiff.ts](src/tiff.ts));
  no GDAL/WASM needed. Its output matches the shown GDAL command (same extent and mask)

## Offline on iPhone

The site is a Progressive Web App. Open it in Safari → Share → **Add to Home Screen**.
It then launches full-screen and runs without internet:

- the app itself is cached on install
- map tiles you've viewed are cached as you browse (up to ~4000 per basemap, 60 days), so
  pan and zoom around the area **while online** before heading out
- search needs internet; pasting coordinates works offline
- export is fully local

## Develop

```sh
npm install
npm run dev       # http://localhost:5173, also on your LAN IP
npm run build     # static site in dist/
npm run preview   # serve dist/ (service worker active)
npm run icons     # re-render PNG icons from public/icon.svg (needs Chrome)
```

Dev and preview servers listen on the network, so a phone on the same Wi-Fi can open the
printed `Network:` URL. Geolocation and offline mode need HTTPS on a real device, so for full
testing deploy it.

## Deploy (free)

`dist/` is a plain static site with relative paths, so any static host works:

- **GitHub Pages** — push to `main` with Pages set to "GitHub Actions"; the
  [workflow](.github/workflows/deploy.yml) builds and deploys
- **Cloudflare Pages / Netlify / Vercel** — build command `npm run build`, output `dist`

## Code map

| File | Role |
| --- | --- |
| [src/main.ts](src/main.ts) | Creates the map and wires the modules together |
| [src/state.ts](src/state.ts) | The store: open map, placement, opacity, undo |
| [src/geo.ts](src/geo.ts) | Placement model, Web Mercator math, export plan |
| [src/editor.ts](src/editor.ts) | On-map handles: move, scale, stretch, rotate, pinch |
| [src/overlay-layer.ts](src/overlay-layer.ts) | Draws the image on the map |
| [src/panel.ts](src/panel.ts), [src/export-panel.ts](src/export-panel.ts) | Fine controls and export UI |
| [src/export.ts](src/export.ts), [src/geotiff.ts](src/geotiff.ts), [src/tiff.ts](src/tiff.ts) | Rendering, GeoTIFF encoding, TIFF layout |
| [src/gdal-command.ts](src/gdal-command.ts) | The equivalent GDAL CLI command |
| [src/image.ts](src/image.ts) | Loading images / PDFs / TIFFs, EXIF GPS |
| [src/geotiff-read.ts](src/geotiff-read.ts) | Reading GeoTIFFs: pixels, masks, CRS → placement |
| [src/auto-align.ts](src/auto-align.ts), [src/crop.ts](src/crop.ts) | Auto-align flow and the crop dialog |
| [src/align.ts](src/align.ts), [src/align-worker.ts](src/align-worker.ts), [src/fft.ts](src/fft.ts) | Matching the map to satellite imagery (worker): FFT scale/position search, then patch refinement |
| [src/storage.ts](src/storage.ts) | IndexedDB autosave |
| [src/search.ts](src/search.ts), [src/keyboard.ts](src/keyboard.ts), [src/files.ts](src/files.ts), [src/actions.ts](src/actions.ts) | Search & location, shortcuts, file open, view-relative edits |

## Credits & terms

Basemaps: [OpenTopoMap](https://opentopomap.org), [OpenFreeMap](https://openfreemap.org)
(OpenStreetMap data), and Esri World Imagery. Search: OpenStreetMap
[Nominatim](https://operations.osmfoundation.org/policies/nominatim/) (on submit only, per its
usage policy). Keep attribution visible, and if traffic grows, consider your own tile/geocoder
keys (e.g. MapTiler, Stadia) in [src/basemaps.ts](src/basemaps.ts).
