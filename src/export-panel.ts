// The "Export GeoTIFF" section: options, progress, download and share.

import { exportGeoTiff, previewExport, type Background } from './export';
import { store } from './state';
import { $, toast } from './ui';

export function bindExportPanel() {
  const exportButton = $<HTMLButtonElement>('export');
  const progress = $('progress');
  const progressFill = progress.firstElementChild as HTMLElement;
  const result = $('export-result');
  const shareButton = $('share');
  const resolution = $<HTMLSelectElement>('resolution');
  const background = $<HTMLSelectElement>('background');

  let exported: File | undefined;

  /** Any edit makes a finished export stale. */
  const invalidate = () => {
    exported = undefined;
    result.hidden = true;
  };

  const showInfo = () => {
    const doc = store.doc;
    if (!doc) return;
    const plan = previewExport(doc, Number(resolution.value));
    const meters = formatResolution(plan.groundRes);
    $('export-info').textContent =
      `${plan.width.toLocaleString()} × ${plan.height.toLocaleString()} px · ${meters} m/px · EPSG:3857` +
      (plan.tooLarge ? ' — too large, pick a lower resolution' : '');
    exportButton.disabled = plan.tooLarge;
  };

  store.subscribe((change) => {
    if (change === 'lock' || change === 'opacity') return;
    invalidate();
    showInfo();
  });
  for (const select of [resolution, background]) {
    select.addEventListener('change', () => {
      invalidate();
      showInfo();
    });
  }

  exportButton.addEventListener('click', async () => {
    const doc = store.doc;
    if (!doc) return;
    invalidate();
    exportButton.disabled = true;
    progress.hidden = false;
    progressFill.style.width = '0%';
    try {
      exported = await exportGeoTiff(doc, {
        scale: Number(resolution.value),
        background: background.value as Background,
        onProgress: (f) => (progressFill.style.width = `${Math.round(f * 100)}%`),
      });
      result.hidden = false;
      shareButton.hidden = !navigator.canShare?.({ files: [exported] });
      toast(`GeoTIFF ready · ${(exported.size / 1e6).toFixed(1)} MB`);
    } catch (err) {
      console.error(err);
      toast(`Export failed: ${(err as Error).message}`, 6000);
    } finally {
      progress.hidden = true;
      showInfo();
    }
  });

  $('download').addEventListener('click', () => exported && download(exported));

  // On iPhone, the share sheet can hand the file straight to Avenza Maps.
  shareButton.addEventListener('click', async () => {
    if (!exported) return;
    try {
      await navigator.share({ files: [exported], title: exported.name });
    } catch (err) {
      if ((err as Error).name !== 'AbortError') toast('Sharing failed — try Download instead.');
    }
  });
}

function download(file: File) {
  const url = URL.createObjectURL(file);
  const a = Object.assign(document.createElement('a'), { href: url, download: file.name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function formatResolution(m: number) {
  if (m >= 10) return m.toFixed(0);
  if (m >= 1) return m.toFixed(1);
  return m.toFixed(2);
}
