// Small DOM helpers shared by the UI modules.

export function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;

export function toast(message: string, ms = 3200) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}

/** Full-screen spinner; pass null to hide. With onCancel, shows a Cancel button. */
export function setBusy(text: string | null, onCancel?: () => void) {
  $('busy').hidden = text === null;
  if (text) $('busy-text').textContent = text;
  const cancel = $('busy-cancel');
  cancel.hidden = !onCancel || text === null;
  cancel.onclick = onCancel ?? null;
}

export function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (...args: A) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

/** Run an action on press, then repeat (accelerating) while held. */
export function holdRepeat(el: HTMLElement, action: (e: PointerEvent) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    clearTimeout(timer); // never orphan a running loop (e.g. a second finger)
    // Capture guarantees `lostpointercapture` on release or cancel, wherever it happens.
    el.setPointerCapture(e.pointerId);
    action(e);
    let delay = 380;
    const tick = () => {
      action(e);
      delay = Math.max(40, delay * 0.8);
      timer = setTimeout(tick, delay);
    };
    timer = setTimeout(tick, delay);
  });
  el.addEventListener('lostpointercapture', () => clearTimeout(timer));
}

/** True while focus is in a text field, so shortcuts should stand down. */
export function isTyping(target: EventTarget | null) {
  return target instanceof HTMLElement && !!target.closest('input, select, textarea');
}

/** ⌘Z / Ctrl+Z is undo; ⇧⌘Z (Mac) or Ctrl+Y (Windows/Linux) is redo. */
export function undoKey(e: KeyboardEvent): 'undo' | 'redo' | undefined {
  if (!(e.metaKey || e.ctrlKey)) return undefined;
  const key = e.key.toLowerCase();
  if (key === 'y' || (key === 'z' && e.shiftKey)) return 'redo';
  if (key === 'z') return 'undo';
  return undefined;
}

/** `fn`, run at most once per frame however often the result is called. */
export function perFrame(fn: () => void) {
  let pending = false;
  return () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      fn();
    });
  };
}

/**
 * Send a worker one request. Messages of type `interim` go to `onInterim`; the first
 * other one resolves `result` and ends the worker. `cancel` ends it early, resolving
 * `result` with undefined. A worker that fails to run resolves an 'error' message.
 */
export function runWorker<M extends { type: string }>(
  worker: Worker,
  request: unknown,
  o: { interim: M['type']; onInterim?: (m: M) => void; transfer?: Transferable[] },
): { result: Promise<M | undefined>; cancel: () => void } {
  let finish!: (m: M | undefined) => void;
  const result = new Promise<M | undefined>((resolve) => {
    finish = (m) => {
      worker.terminate();
      resolve(m);
    };
  });
  worker.onmessage = (e: MessageEvent<M>) => (e.data.type === o.interim ? o.onInterim?.(e.data) : finish(e.data));
  worker.onerror = (e) => finish({ type: 'error', message: e.message || 'the worker failed to start' } as unknown as M);
  worker.postMessage(request, o.transfer ?? []);
  return { result, cancel: () => finish(undefined) };
}
