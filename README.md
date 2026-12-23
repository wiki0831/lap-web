<p align="left"><img src="public/icon.svg" width="96" alt="LAP logo"></p>

# LAP · Locate, Align, Project

**Locate** the area, **align** your map to it, **project** it into real coordinates.
LAP is a georeferencer that runs in your browser. It works on any map image: a trail map,
drone image, historical map or scanned paper map (photo, scan, PDF or HEIC). Line it up
on a real map and export a Cloud Optimized GeoTIFF (COG) for QGIS or any GIS app.

It is also a lightweight paper-map tracker: with your map placed, **My location** shows
where you are on it, offline. A GeoTIFF is already georeferenced, so it opens in place and
there is nothing to align. Everything runs on the device (no server, nothing uploaded), and
it works offline as an installed PWA.

**Try it:** <https://wiki0831.github.io/lap-web/>

## Usage

<!-- usage:start (generated from index.html by `npm run readme`; edit it there) -->
1. 🔍 **Find the area** — Search a place or tap My location. Geotagged photos and GeoTIFFs skip this step.
2. 🗺️ **Open your map** — Trail map, drone image, historical or paper map: a photo, scan, PDF or GeoTIFF.
3. 📐 **Line it up** — Drag, scale and rotate by hand, or try Auto-align (experimental). GeoTIFFs are already aligned.
4. 📍 **Track or export** — Tap My location to see where you are on your map, or download a Cloud Optimized GeoTIFF (COG) for QGIS and other GIS apps.
<!-- usage:end -->

More detail: search also takes `lat, lon`; a map can be opened, dropped or pasted.
**Auto-align** (experimental) matches the map against satellite imagery, so it suits maps that follow
aerial photos and are roughly north-up. By hand you have drag, the corner and side handles,
the rotate handle, pinch and twist, and the fine controls in the panel. Next to **Download
GeoTIFF** you can copy the equivalent **GDAL command**.

Keys: arrows nudge · `[` `]` rotate · `-` `=` scale · Shift ×10 · `F` zoom to map ·
`L` lock on-map editing · ⌘Z / ⇧⌘Z undo/redo.

Work autosaves to the device. For offline use on iPhone: Safari → Share → **Add to Home
Screen**, then browse the area while online so its tiles are cached.

## How it works

**Stack.** TypeScript + Vite, no framework. [MapLibre GL](https://maplibre.org) renders the
basemaps; the overlay is a MapLibre `image` source whose four corners are recomputed on
every edit. `vite-plugin-pwa` (Workbox) precaches the app and caches map tiles cache-first
(4000 per basemap, 60 days).

**Placement model** ([geo.ts](src/geo.ts)). A map is placed by center lat/lon, ground
width and height in meters, and clockwise rotation. All geometry runs in Web Mercator
(EPSG:3857), the space the map draws in and the GeoTIFF is written in. A single store
([state.ts](src/state.ts)) holds the placement and undo/redo history; the layer, editor,
panel and autosave subscribe to it. Autosave writes to IndexedDB, with the image blob
stored apart from the small state so edits don't rewrite the image.

**Loading** ([image.ts](src/image.ts)). PDFs render via pdf.js, HEIC is converted to
JPEG outside Safari (`heic-to`), and GPS comes from EXIF (`exifr`). TIFFs are detected by
magic bytes before the browser decoder sees them, then read with
[geotiff.js](https://geotiffjs.github.io/) ([geotiff-read.ts](src/geotiff-read.ts)):
EPSG:3857, WGS 84/NAD83/ETRS89 lat/lon and UTM are converted to a placement; masks,
alpha, nodata and overviews are honored; size is capped at 40 MP (16 MP on iPhone).

**Auto-align, experimental** ([align.ts](src/align.ts), run in [align-worker.ts](src/align-worker.ts)).
The worker fetches Esri World Imagery tiles around the photo's GPS position (or the
current placement) and registers the map against them as image registration:

0. *Prepare:* both images go to grayscale with local contrast normalization
   (`(g − local mean) / local std`), so a printed, photographed map is comparable to
   imagery despite color and exposure. A weight mask zeroes the map's drawn trails and
   labels (saturated, near-black, near-white pixels), so only the imagery under them is matched.
1. *Coarse:* masked normalized cross-correlation (NCC) via FFT ([fft.ts](src/fft.ts)),
   assuming north-up: every scale (6% steps) at ~55 m/px, then the best few at ~28 m/px.
   If that fails, rotations ±10°, ±20°, ±30° are tried.
2. *Refine:* the map is warped by the current fit and split into patches, and each patch
   is matched locally. RANSAC (3-point affine) rejects outliers, then the app's own model
   (move, rotate, separate X/Y scale) is fitted to the inliers, at ~8 m/px and then ~4 m/px.
   Separate scales absorb the ~10% stretch of a poster photographed at an angle.

The result comes with a confidence score (inlier count, median error, spread) and is
applied as one undo step.

**Export** ([export.ts](src/export.ts), [geotiff.ts](src/geotiff.ts), [tiff.ts](src/tiff.ts)).
No GDAL/WASM. The output is a Cloud Optimized GeoTIFF. The rotated image is drawn into a
north-up EPSG:3857 raster with square pixels at native resolution (or ½ / ¼), tile by tile
on an OffscreenCanvas. Tiles are 512×512 YCbCr JPEG (q90), and a 1-bit GDAL-style internal
mask marks pixels outside the map, the same layout `gdal_translate -mask 4` writes.
Internal overviews halve the size down to a single tile; each is drawn from the source image
at its own scale, with its own mask. All IFDs come before the tile data, which runs from the
smallest overview to full resolution, the order GDAL's COG driver uses, so a viewer can read
a zoomed-out view or one area with a few range requests. Georeferencing is `ModelPixelScale` +
`ModelTiepoint`, so any reader works without rotation support. Output is capped at 600 MP.
[gdal-command.ts](src/gdal-command.ts) prints the matching `gdal_translate` + `gdalwarp -of COG`
commands.

To check an export with GDAL (`brew install gdal`, or the QGIS/OSGeo4W shell):

```sh
gdalinfo map.tif | grep -E "LAYOUT|Overviews"      # LAYOUT=COG, Overviews: …
python3 -m osgeo_utils.samples.validate_cloud_optimized_geotiff --full-check=yes map.tif
```

## Develop

```sh
npm install
npm run dev       # http://localhost:5173, also on your LAN IP
npm run build     # type-check + static site in dist/
npm run preview   # serve dist/ with the service worker
npm run icons     # re-render PNG icons from public/icon.svg (needs Chrome)
```

Geolocation and offline mode need HTTPS on a real phone, so deploy to test them fully.
`dist/` uses relative paths and runs on any static host: pushing to `main` deploys to GitHub
Pages via [the workflow](.github/workflows/deploy.yml), and Cloudflare Pages, Netlify or
Vercel work with `npm run build` → `dist`.

## Credits

Basemaps: [OpenTopoMap](https://opentopomap.org), [OpenFreeMap](https://openfreemap.org)
(OpenStreetMap data), Esri World Imagery. Search: OSM
[Nominatim](https://operations.osmfoundation.org/policies/nominatim/), queried on submit only.
Keep attribution visible; for heavier traffic, add your own tile/geocoder keys in
[basemaps.ts](src/basemaps.ts).

---

<sub>LAP officially stands for Locate, Align, Project. Unofficially: Literally A Papermap.</sub>
