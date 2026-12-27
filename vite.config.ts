import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const DAY = 24 * 60 * 60;

// Map tiles viewed while online are cached so the app keeps working offline
// (e.g. installed to an iPhone home screen and used in the backcountry).
function tileCache(name: string, urlPattern: RegExp, maxEntries = 4000) {
  return {
    urlPattern,
    handler: 'CacheFirst' as const,
    options: {
      cacheName: name,
      expiration: { maxEntries, maxAgeSeconds: 60 * DAY },
      cacheableResponse: { statuses: [0, 200] },
    },
  };
}

export default defineConfig({
  // Relative base so the build works on GitHub Pages sub-paths and any static host.
  base: './',
  // Listen on all interfaces so phones on the same network can open it.
  server: { host: true },
  preview: { host: true },
  // Auto-align runs in a module worker (src/align-worker.ts).
  worker: { format: 'es' },
  // exifr's lite build still reads GPS from JPEG and HEIC, at ~60% of the full one.
  resolve: { alias: [{ find: /^exifr$/, replacement: 'exifr/dist/lite.esm.mjs' }] },
  build: {
    // MapLibre alone is ~1 MB; give it its own long-cached chunk.
    chunkSizeWarningLimit: 1100,
    rollupOptions: { output: { manualChunks: { maplibre: ['maplibre-gl'] } } },
  },
  plugins: [
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: 'LAP · Locate, Align, Project',
        short_name: 'LAP',
        description: 'Georeference any map image, follow your location on it, and export a Cloud Optimized GeoTIFF.',
        theme_color: '#1f3d2b',
        background_color: '#1f3d2b',
        display: 'standalone',
        start_url: './',
        scope: './',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,mjs,css,html,svg,png,woff2}'],
        // pdf.js (~1.7 MB) is rarely needed: not part of
        // the install, but cached on first use so they then work offline too.
        globIgnores: ['**/assets/pdf-*', '**/assets/pdf.worker*'],
        runtimeCaching: [
          {
            urlPattern: /\/assets\/(pdf-|pdf\.worker)[^/]*$/,
            handler: 'CacheFirst' as const,
            options: { cacheName: 'lazy-modules', expiration: { maxEntries: 10 } },
          },
          tileCache('openfreemap', /^https:\/\/tiles\.openfreemap\.org\/.*/),
          tileCache('opentopomap', /^https:\/\/[abc]\.tile\.opentopomap\.org\/.*/),
          tileCache('usgs-imagery', /^https:\/\/basemap\.nationalmap\.gov\/.*/),
        ],
      },
    }),
  ],
});
