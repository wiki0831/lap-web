// "Auto-align": choose what to match (the Alignment Mask: a crop and exclusions,
// used only here, never changing the image), then match it against satellite
// imagery in a worker (align.ts) and apply the fit as one undoable edit.
// Works for maps drawn over aerial imagery, within ±30° of north-up (or of the
// overlay's current rotation, if it was turned by hand first).

import { afterLayout, type Actions } from './actions';
import type { AlignMessage, AlignRequest } from './align-worker';
import { isDefaultMask, usableBounds, type AlignmentMask, type WorkingFrame } from './alignment-mask';
import { qualityLabel } from './estimate';
import { signedDeg, type Placement } from './geo';
import { decode, displayUrl } from './image';
import { openMaskEditor } from './mask-editor';
import { setPanelCollapsed } from './panel';
import { bindMatcherSettings, matcherRequest, remoteDestination } from './matcher-settings';
import { remoteHost } from './remote';
import { store } from './state';
import { $, runWorker, setBusy, toast } from './ui';

/** Long edge of the copy of the map the worker analyzes. */
const WORK_LONG_EDGE = 1600;
/** Imagery searched around the photo's GPS or the overlay's position. */
const SEARCH_RADIUS_M = 6000;
/** Without GPS, an overlay wider than this means the view is too far out to search. */
const MAX_UNGUIDED_SIZE_M = 15_000;

export function bindAutoAlign(actions: Actions) {
  let running = false;
  $('auto-align').addEventListener('click', async () => {
    if (running) return; // e.g. a second tap while the image is still decoding
    running = true;
    try {
      await run(actions);
    } catch (err) {
      console.error(err);
      setBusy(null);
      toast(`Auto-align failed: ${(err as Error).message || 'unexpected error'}`, 6000);
    } finally {
      running = false;
    }
  });
  const describe = () => {
    const dest = remoteDestination();
    $('auto-align').title = dest
      ? `Experimental: choose what to match, then match it with ${dest}`
      : 'Experimental (US only): choose what to match, then match it to aerial imagery';
  };
  bindMatcherSettings(describe);
  describe();
}

async function run(actions: Actions) {
  const doc = store.doc;
  if (!doc) return;
  if (!doc.gps && Math.max(doc.placement.widthM, doc.placement.heightM) > MAX_UNGUIDED_SIZE_M) {
    toast('Zoom in to the map’s area and place the image roughly there first.', 5000);
    return;
  }

  const matcher = matcherRequest();
  const dest = matcher.remote && remoteHost(matcher.remote);

  // 1. What to match: the crop and exclusions, kept with the map for next time.
  setBusy('Preparing image…');
  const bitmap = await decode(doc.blob);
  let work: ImageBitmap;
  let frame: WorkingFrame;
  let saved: AlignmentMask | undefined;
  try {
    const preview = await displayUrl(bitmap, true);
    setBusy(null);
    const mask = await openMaskEditor(
      preview,
      doc.alignmentMask,
      dest
        ? `Uploads the usable part and imagery around the overlay to ${dest}. Place the map roughly first.`
        : doc.gps
          ? 'Searches around where the photo was taken.'
          : 'No GPS in this image: searches within ~6 km of where the overlay is now.',
    );
    URL.revokeObjectURL(preview);
    const bounds = mask && usableBounds(mask);
    if (!mask || !bounds || store.doc !== doc) return;
    saved = isDefaultMask(mask) ? undefined : mask;
    store.setAlignmentMask(saved);
    // Only the usable area's bounding box is analyzed: in the decoded bitmap's pixels,
    // which can be fewer than doc.width × doc.height.
    frame = frameOf(bounds, bitmap.width, bitmap.height);
    work = await workingCopy(bitmap, frame);
  } finally {
    bitmap.close();
  }

  // 2. Match against aerial imagery in a worker.
  const request: AlignRequest = {
    bitmap: work,
    frame,
    mask: saved,
    // The user's placement is the baseline: refined first, then searched around.
    placement: doc.placement,
    gps: doc.gps,
    radiusM: SEARCH_RADIUS_M,
    ...matcher,
  };
  const job = runWorker<AlignMessage>(new Worker(new URL('./align-worker.ts', import.meta.url), { type: 'module' }), request, {
    interim: 'progress',
    onInterim: (m) => m.type === 'progress' && setBusy(Number.isFinite(m.fraction) ? `${m.stage} ${Math.round(m.fraction * 100)}%` : m.stage, cancel),
    transfer: [work],
  });
  const cancel = () => {
    job.cancel();
    toast('Auto-align canceled.');
  };
  setBusy(dest ? `Matching with ${dest}…` : 'Matching to aerial imagery…', cancel);
  const message = await job.result;
  setBusy(null);
  if (!message || store.doc !== doc) return;

  // 3. Apply (one undo step) or explain.
  switch (message.type) {
    case 'result': {
      const quality = qualityLabel(message.score);
      const apply =
        message.confident ||
        confirm(`Found a possible match, but it’s uncertain (match quality: ${quality}). Apply it anyway? (You can undo it.)`);
      if (!apply) return;
      // Show the result: pan mode so dragging the map can't nudge it, and (on phones)
      // fold the bottom sheet away before framing it. The grip and the pan button bring both back.
      store.setPanMode(true);
      await setPanelCollapsed(true);
      await animateTo(message.placement, actions);
      // The residual says how well the matches agree with the fit, not how accurate the
      // map is on the ground: it is called a residual and paired with a check-it reminder.
      toast(
        message.confident
          ? `Aligned · ${quality} match\n` +
              `${message.inliers} points · ${Math.max(1, Math.round(message.medianErrorM))} m residual\n` +
              `Check it before navigating. ✋ to adjust.`
          : `Uncertain match applied (${quality})\n` +
              `Check it before navigating. ✋ to adjust.`,
        8000,
      );
      break;
    }
    case 'none':
      toast(
        dest
          ? `No consistent match from ${dest}. Place the map roughly over its area (only the area around it is searched), or exclude legends and borders.`
          : doc.gps
          ? 'No match found. Auto-align works for maps drawn over aerial imagery, within ±30° of north-up. Rotate it roughly upright first if needed.'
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
async function animateTo(target: Placement, actions: Actions): Promise<void> {
  const start = store.doc?.placement;
  if (!start) return;
  store.setPlacement(start, 'auto-align'); // records the undo step; frames below skip it
  // Let the folded panel reach the camera padding first, so it doesn't cut the framing short.
  await afterLayout();
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    store.setPlacement(target, null);
    actions.fitToOverlay(target, 0);
    return;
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

/** A box in image fractions as whole pixels of a w × h image. */
function frameOf(r: { x: number; y: number; w: number; h: number }, w: number, h: number): WorkingFrame {
  const x = Math.min(w - 1, Math.floor(r.x * w));
  const y = Math.min(h - 1, Math.floor(r.y * h));
  return {
    x,
    y,
    w: Math.max(1, Math.min(w, Math.ceil((r.x + r.w) * w)) - x),
    h: Math.max(1, Math.min(h, Math.ceil((r.y + r.h) * h)) - y),
    imageWidth: w,
    imageHeight: h,
  };
}

/** The usable part of the map, scaled for analysis, as a transferable bitmap. */
function workingCopy(bitmap: ImageBitmap, r: WorkingFrame): Promise<ImageBitmap> {
  const s = Math.min(1, WORK_LONG_EDGE / Math.max(r.w, r.h));
  return createImageBitmap(bitmap, r.x, r.y, r.w, r.h, {
    resizeWidth: Math.max(1, Math.round(r.w * s)),
    resizeHeight: Math.max(1, Math.round(r.h * s)),
    resizeQuality: 'high',
  });
}
