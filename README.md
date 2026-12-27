<p align="left"><img src="public/icon.svg" width="96" alt="LAP logo"></p>

# LAP · Locate, Align, Project

A browser georeferencer for any map image (trail map, drone image, historical or scanned
map; photo or PDF). Line it up on a real map, then see your location on it
offline or export a Cloud Optimized GeoTIFF for QGIS or any GIS app. Everything runs on the
device and works offline as a PWA; nothing is uploaded unless you opt into a remote matcher.

**Try it:** <https://wiki0831.github.io/lap-web/>

**Use it offline on iPhone:** open it in Safari → Share → **Add to Home Screen**, then
browse your area while online so its map tiles are cached.

> **Not for navigation.** Your position on the map is only as good as its alignment, the
> map and your GPS. Carry a proper map and compass where a mistake could be dangerous.

## Usage

<!-- usage:start (generated from index.html by `npm run readme`; edit it there) -->
1. 📍 **Locate** — Open a photo, PDF or GeoTIFF of your map. Geotagged photos start where they were taken.
2. 📐 **Align** — Drag, pinch and twist it onto the real world, or try Auto-align.
3. 🗺️ **Project** — See your live position on it, or export a GeoTIFF to share.
<!-- usage:end -->

**Auto-align** matches against USGS aerial imagery, so it works in the US only and suits
roughly north-up maps that follow aerial photos. You first mark what to match (crop,
cover legends and insets); this affects alignment only, never the image or export. For
drawn maps, the gear switches to your own matching endpoint, such as
[server/minima](server/minima). LAP then sends the masked map and reference imagery only
to that endpoint, with a token kept for the session.

Keys: arrows nudge · `[` `]` rotate · `-` `=` scale · Shift ×10 · `F` zoom to map ·
`H` pan only · `L` lock · ⌘Z / ⇧⌘Z undo/redo.

## How it works

TypeScript + Vite + [MapLibre GL](https://maplibre.org), no framework.

- **Placement** ([geo.ts](src/geo.ts), [state.ts](src/state.ts)): center, ground size and
  rotation in Web Mercator; one store with undo/redo, autosaved to IndexedDB.
- **Loading** ([image.ts](src/image.ts), [geotiff-read.ts](src/geotiff-read.ts)): pdf.js,
  EXIF GPS via `exifr`, GeoTIFFs via geotiff.js (EPSG:3857, lat/lon, UTM).
- **Auto-align** ([align.ts](src/align.ts)): masked FFT cross-correlation over scales
  (and ±30° if needed), then patch matching + RANSAC to fit move, rotate and X/Y scale.
  Matchers are pluggable ([matching.ts](src/matching.ts)): built-in NCC or a remote
  endpoint ([match-remote.ts](src/match-remote.ts)); see [server/minima](server/minima)
  for the contract.
- **Export** ([export.ts](src/export.ts), [geotiff.ts](src/geotiff.ts)): no GDAL/WASM.
  A COG with 512² JPEG tiles, an internal mask and overviews, in EPSG:3857. The equivalent
  GDAL command is available to copy ([gdal-command.ts](src/gdal-command.ts)).

## Develop

```sh
npm install
npm run dev       # http://localhost:5173, also on your LAN IP
npm run build     # type-check + license notices + static site in dist/
npm run preview   # serve dist/ with the service worker
npm run icons     # re-render PNG icons from public/icon.svg (needs Chrome)
```

Geolocation and offline mode need HTTPS on a phone. `dist/` runs on any static host;
pushing to `main` deploys to GitHub Pages ([workflow](.github/workflows/deploy.yml)).

## Credits

Basemaps: [OpenTopoMap](https://opentopomap.org), [OpenFreeMap](https://openfreemap.org)
(OpenStreetMap data), USGS The National Map. Search: OSM
[Nominatim](https://operations.osmfoundation.org/policies/nominatim/). For heavier traffic,
swap providers in [basemaps.ts](src/basemaps.ts) and [search.ts](src/search.ts). Privacy:
[legal.html](public/legal.html).

## License

[MIT](LICENSE). Dependency notices ship in `THIRD_PARTY_LICENSES.txt`.

---

<sub>LAP officially stands for Locate, Align, Project. Unofficially: Literally A Papermap.</sub>
