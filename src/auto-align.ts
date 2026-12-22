// "Auto-align": crop the image to the map, then match it against satellite
// imagery in a worker (align.ts) and apply the fit as one undoable edit.
// Works for maps drawn over aerial imagery, within ±30° of north-up (or of the
// overlay's current rotation, if it was turned by hand first).

import type { Actions } from './actions';
import type { AlignMessage, AlignRequest } from './align-worker';
import { openCrop, type CropRect } from './crop';
import { cropPlacement, signedDeg, type Placement } from './geo';
import { canvasToBlob, decode, displayUrl } from './image';
import { store } from './state';
import { $, setBusy, toast } from './ui';

/** Long edge of the copy of the map the worker analyzes. */
const WORK_LONG_EDGE = 1600;
/** Imagery searched around the photo's GPS or the overlay's position. */
const SEARCH_RADIUS_M = 6000;
/** Without GPS, an overlay wider than this means the view is too far out to search. */
const MAX_UNGUIDED_SIZE_M = 15_000;
/** Largest canvas we write a crop into (iOS canvas limit is ~16.7 MP). */
const MAX_CROP_PIXELS = 16_000_000;

export function bindAutoAlign(actions: Actions) {
  $('auto-align').addEventListener('click', () => void run(actions));
}

async function run(actions: Actions) {
  const doc = store.doc;
  if (!doc) return;
  if (!doc.gps && Math.max(doc.placement.widthM, doc.placement.heightM) > MAX_UNGUIDED_SIZE_M) {
    toast('Zoom in to the map’s area and place the image roughly there first.', 5000);
    return;
  }

  // 1. Crop to the map itself (titles and legends can't be matched).
  let t = performance.now();
  const lap = (what: string) => {
    console.debug('[auto-align]', `${what}: ${Math.round(performance.now() - t)} ms`);
    t = performance.now();
  };
  const bitmap = await decode(doc.blob);
  lap('decode photo');
  const preview = await displayUrl(bitmap, true);
  lap('crop preview');
  const crop = await openCrop(
    preview,
    bitmap.width,
    bitmap.height,
    doc.gps
      ? 'Searches around where the photo was taken.'
      : 'No GPS in this image: searches within ~6 km of where the overlay is now.',
  );
  URL.revokeObjectURL(preview);
  t = performance.now();
  if (!crop) {
    bitmap.close();
    return;
  }
  // The analysis copy comes straight from this bitmap, so the crop needn't be decoded again.
  const work = await workingCopy(bitmap, crop);
  lap('working copy');
  const whole = crop.x === 0 && crop.y === 0 && crop.w === bitmap.width && crop.h === bitmap.height;
  if (!whole) {
    setBusy('Cropping…');
    try {
      const { blob, width, height } = await cropBlob(bitmap, crop, doc.blob.type);
      store.replaceImage(
        { blob, name: doc.name, width, height, gps: doc.gps },
        // Same spot, size and rotation on the map as that part had before. The crop is in
        // the decoded bitmap's pixels, which can be fewer than doc.width × doc.height.
        cropPlacement(doc.placement, {
          x: crop.x / bitmap.width,
          y: crop.y / bitmap.height,
          w: crop.w / bitmap.width,
          h: crop.h / bitmap.height,
        }),
      );
    } catch (err) {
      bitmap.close();
      work.close();
      setBusy(null);
      toast(`Couldn’t crop the image: ${(err as Error).message}`, 5000);
      return;
    }
    lap('crop');
  }
  bitmap.close();

  // 2. Match against satellite imagery in a worker.
  const current = store.doc!;
  const worker = new Worker(new URL('./align-worker.ts', import.meta.url), { type: 'module' });
  const cancel = () => {
    worker.terminate();
    setBusy(null);
    toast('Auto-align canceled.');
  };
  setBusy('Matching to satellite imagery…', cancel);

  const message = await new Promise<AlignMessage>((resolve) => {
    worker.onmessage = (e: MessageEvent<AlignMessage>) => {
      if (e.data.type === 'log') console.debug('[auto-align]', e.data.message);
      else if (e.data.type === 'progress') {
        setBusy(`${e.data.stage} ${Math.round(e.data.fraction * 100)}%`, cancel);
      } else resolve(e.data);
    };
    worker.onerror = (e) => resolve({ type: 'error', message: e.message || 'worker failed' });
    const request: AlignRequest = {
      bitmap: work,
      // The user's placement is the baseline: refined first, then searched around.
      placement: current.placement,
      gps: current.gps,
      radiusM: SEARCH_RADIUS_M,
    };
    worker.postMessage(request, [work]);
  });
  worker.terminate();
  lap('worker');
  setBusy(null);

  // 3. Apply (one undo step) or explain.
  switch (message.type) {
    case 'result': {
      const confidence = `${Math.round(message.score * 100)}% confidence`;
      const apply =
        message.confident ||
        confirm(`Found a possible match, but it’s uncertain (${confidence}). Apply it anyway? (You can undo.)`);
      if (!apply) return;
      await animateTo(message.placement, actions);
      // Show the result: lock it so panning the map can't nudge it, and (on phones)
      // fold the bottom sheet away. The grip and the lock button bring both back.
      store.setLocked(true);
      $('panel').classList.add('collapsed');
      toast(
        message.confident
          ? `Aligned · ${confidence} · ±${Math.max(1, Math.round(message.medianErrorM))} m typical (${message.inliers} matching spots). Locked; tap 🔒 to adjust, ⌘Z undoes.`
          : `Applied an uncertain match (${confidence}). Locked; check it carefully, tap 🔒 to adjust, ⌘Z undoes.`,
        7000,
      );
      break;
    }
    case 'none':
      toast(
        current.gps
          ? 'No match found. Auto-align works for maps drawn over satellite imagery, within ±30° of north-up. Rotate it roughly upright first if needed.'
          : 'No match found. Place the image roughly over its area first, or use a photo with GPS.',
        6000,
      );
      break;
    case 'error':
      toast(`Auto-align failed: ${message.message}`, 6000);
      break;
  }
}

const ANIMATION_MS = 1100;

/** Glide the overlay to its aligned placement (one undo step), framing it meanwhile. */
function animateTo(target: Placement, actions: Actions): Promise<void> {
  const start = store.doc?.placement;
  if (!start) return Promise.resolve();
  store.setPlacement(start, 'auto-align'); // records the undo step; frames below skip it
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    store.setPlacement(target, null);
    actions.fitToOverlay(target, 0);
    return Promise.resolve();
  }
  actions.fitToOverlay(target, ANIMATION_MS);
  const turn = signedDeg(target.rotation - start.rotation);
  const t0 = performance.now();
  return new Promise((resolve) => {
    const frame = (now: number) => {
      const t = Math.min(1, (now - t0) / ANIMATION_MS);
      const e = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2; // ease in-out
      store.setPlacement(
        t === 1
          ? target
          : {
              lng: start.lng + (target.lng - start.lng) * e,
              lat: start.lat + (target.lat - start.lat) * e,
              widthM: start.widthM * (target.widthM / start.widthM) ** e,
              heightM: start.heightM * (target.heightM / start.heightM) ** e,
              rotation: start.rotation + turn * e,
            },
        null,
      );
      if (t < 1) requestAnimationFrame(frame);
      else resolve();
    };
    requestAnimationFrame(frame);
  });
}

/** The cropped map, scaled for analysis, as a transferable bitmap. */
function workingCopy(bitmap: ImageBitmap, r: CropRect): Promise<ImageBitmap> {
  const s = Math.min(1, WORK_LONG_EDGE / Math.max(r.w, r.h));
  return createImageBitmap(bitmap, r.x, r.y, r.w, r.h, {
    resizeWidth: Math.max(1, Math.round(r.w * s)),
    resizeHeight: Math.max(1, Math.round(r.h * s)),
    resizeQuality: 'high',
  });
}

async function cropBlob(bitmap: ImageBitmap, r: CropRect, type: string) {
  const s = Math.min(1, Math.sqrt(MAX_CROP_PIXELS / (r.w * r.h)));
  const canvas = document.createElement('canvas');
  const width = (canvas.width = Math.round(r.w * s));
  const height = (canvas.height = Math.round(r.h * s));
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, r.x, r.y, r.w, r.h, 0, 0, width, height);
  const blob = await canvasToBlob(canvas, type === 'image/png' ? 'image/png' : 'image/jpeg', 0.92);
  return { blob, width, height };
}
