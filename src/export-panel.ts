// The GeoTIFF section: resolution, "Download GeoTIFF" (renders, then saves at
// once), download-again / share, and the equivalent GDAL command.

import { exportGeoTiff, previewExport } from './export';
import { gdalCommand } from './gdal-command';
import { store } from './state';
import { $, toast } from './ui';

export function bindExportPanel() {
  const exportButton = $<HTMLButtonElement>('export');
  const progress = $('progress');
  const progressFill = progress.firstElementChild as HTMLElement;
  const result = $('export-result');
  const shareButton = $('share');
  const resolution = $<HTMLSelectElement>('resolution');
  const command = $('gdal-command');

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
    command.textContent = gdalCommand(doc, plan);
  };

  store.subscribe((change) => {
    if (change === 'lock' || change === 'opacity') return;
    invalidate();
    showInfo();
  });
  resolution.addEventListener('change', () => {
    invalidate();
    showInfo();
  });

  $('copy-gdal').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(command.textContent ?? '');
      toast('GDAL command copied');
    } catch {
      getSelection()?.selectAllChildren(command); // fall back to manual copy
      toast('Select-all done — press ⌘C / Ctrl-C to copy');
    }
  });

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
        onProgress: (f) => (progressFill.style.width = `${Math.round(f * 100)}%`),
      });
      download(exported);
      // Kept for a second copy (or if the browser blocked the save), and for the
      // share sheet, which needs a fresh tap.
      result.hidden = false;
      shareButton.hidden = !navigator.canShare?.({ files: [exported] });
      toast(`Downloaded ${exported.name} · ${(exported.size / 1e6).toFixed(1)} MB`);
    } catch (err) {
      console.error(err);
      toast(`Export failed: ${(err as Error).message}`, 6000);
    } finally {
      progress.hidden = true;
      showInfo();
    }
  });

  $('download').addEventListener('click', () => exported && download(exported));

  // On phones, the share sheet can hand the file straight to a map app.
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
