# Georeferencer

Line up a trail map (photo, scan or PDF) on a real map and export a GeoTIFF
for Avenza Maps, QGIS, Gaia, or any GIS app. Runs entirely in the browser — no
server, no account, nothing uploaded — and works offline once installed.

## Using it

1. Search for the area (or paste `lat, lon`), or tap the location button.
2. Open the map image or PDF (or drop / paste it). Photos with GPS EXIF are
   placed at their location automatically.
3. Align it:
   - drag the image to move; on touch, pinch to scale and twist to rotate
   - corner handles scale (hold Shift, or untick **Lock ratio**, to stretch freely)
   - side handles stretch one axis
   - the round handle rotates (Shift snaps to 15°)
   - fine controls: opacity, rotation, size in meters, center lat/lon, nudge pad
   - keys: arrows nudge · `[` `]` rotate · `-` `=` scale · Shift ×10 · `F` zoom to map · `L` lock · ⌘/Ctrl-Z undo
4. Pick a resolution, **Export GeoTIFF**, then **Download** — or on iPhone, **Share / Open in…** → Avenza Maps.
   **GDAL command** shows the equivalent `gdal_translate` + `gdalwarp` to run on the original file.

Work is saved on the device automatically and restored on the next visit.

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
| [src/image.ts](src/image.ts) | Loading images / PDFs, EXIF GPS |
| [src/storage.ts](src/storage.ts) | IndexedDB autosave |
| [src/search.ts](src/search.ts), [src/keyboard.ts](src/keyboard.ts), [src/files.ts](src/files.ts), [src/actions.ts](src/actions.ts) | Search & location, shortcuts, file open, view-relative edits |

## Credits & terms

Basemaps: [OpenTopoMap](https://opentopomap.org), [OpenFreeMap](https://openfreemap.org)
(OpenStreetMap data), and Esri World Imagery. Search: OpenStreetMap
[Nominatim](https://operations.osmfoundation.org/policies/nominatim/) (on submit only, per its
usage policy). Keep attribution visible, and if traffic grows, consider your own tile/geocoder
keys (e.g. MapTiler, Stadia) in [src/basemaps.ts](src/basemaps.ts).
