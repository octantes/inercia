// startup is the renderer boot: it tries the preferred backend, then the ones below it, until one is ready
// owns the backend order, the ready timeout, and swapping in a clean canvas when a failed backend claimed the first

// CONTRACT: createRendererFor(options) -> Promise<{ renderer, canvas, backend, fallback, failures }>

// INVARIANTS
// createRendererFor tries preferred, then webgl2, then 2d when fallback is set; strict throws instead
// timeout (ms) abandons a stalled init
// a canvas a failed backend left clean goes to the next; a claimed one is swapped for a fresh canvas
// the fresh canvas copies every attribute but its size (id, class, style, aria, data); listeners stay with the old one
// use the canvas it returns for input and listeners
// strict boot throws instead of falling back
// onFallback reports the backend it settled on, and the error that moved it there
// settling on 2d means nothing will be drawn; the result says so through backend and fallback
// each backend that failed first is kept as { backend, error } in failures and handed to the renderer
// the renderer reports each as a fallback, so the reason never disappears
// abandoning a failed attempt may throw on a half-built backend; that is expected and stays silent
// a software webgpu adapter fails the webgpu boot unless allowFallbackAdapter: hardware webgl2 beats software webgpu

import { createRenderer } from "./render.js";
import { VALID_BACKENDS } from "../bcknds/common.js";

// boot a renderer with optional fallback and strict mode
export async function createRendererFor(options) {

  options ??= {};

  // the backend asked for, and the order to try
  const preferred = options.preferred ?? options.backend ?? "webgl2";
  if (!VALID_BACKENDS.includes(preferred)) throw new Error("invalid backend: " + preferred);

  const strict = options.strict === true;
  const fallbackEnabled = options.fallback === true || preferred === "webgpu";
  const order = strict
    ? [preferred]
    : fallbackEnabled
      ? (preferred === "webgpu" ? ["webgpu", "webgl2", "2d"] : [preferred, "2d"])
      : [preferred];

  // each in turn, on a clean canvas when one is left
  let lastError = null;
  let clean = options.canvas ?? makeCanvas(options);

  const failures = [];
  const original = options.canvas ?? null;

  for (const backendName of order) {
    const canvas = clean ?? makeCanvas(options);

    if (!canvas) {
      lastError = new Error("no canvas available for backend " + backendName);
      failures.push({ backend: backendName, error: lastError });
      if (strict) throw lastError;
      continue;
    }

    clean = null;

    let renderer = null;

    // make it and wait; a fresh canvas takes the original's place
    try {
      renderer = createRenderer({ ...options, canvas, backend: backendName, failures: [...failures] });
      const ready = await waitForReady(renderer.ready, options.timeout, renderer);
      if (ready === false) throw new Error(backendName + " init failed");
      if (ready && ready.error) throw ready.error;

      if (original && canvas !== original) {
        takePlace(original, canvas);

        // the fresh canvas measured 0x0 while detached; size it now that it is in the page
        if (canvas.clientWidth > 0 && canvas.clientHeight > 0) renderer.resize(canvas.clientWidth, canvas.clientHeight);
      }

      if (backendName !== preferred && typeof options.onFallback === "function") {
        options.onFallback({ from: preferred, to: backendName, canvas, error: lastError });
      }

      return { renderer, canvas, backend: backendName, fallback: backendName !== preferred, failures };
    } catch (e) {
      lastError = e;

      failures.push({ backend: backendName, error: e });

      if (renderer) {
        let claimed = true;
        try { claimed = renderer.stats().canvasClaimed !== false; } catch {}
        try { renderer.abandon(); } catch {}
        if (!claimed) clean = canvas;
      }

      if (strict) throw e;
    }
  }

  // every backend failed
  throw lastError ?? new Error("no renderer backend available");

}

// create a fresh canvas for a fallback attempt
function makeCanvas(options) {
  if (typeof options.createCanvas === "function") return options.createCanvas();
  if (typeof document !== "undefined" && typeof document.createElement === "function") return document.createElement("canvas");
  return null;
}

// put a fresh canvas where a claimed one stood in the document, carrying its attributes; the backing size is the renderer's
function takePlace(original, fresh) {
  if (original.attributes && typeof fresh.setAttribute === "function") {
    for (const { name, value } of Array.from(original.attributes)) if (name !== "width" && name !== "height") fresh.setAttribute(name, value);
    if (original.parentNode && typeof original.replaceWith === "function") original.replaceWith(fresh);
    return;
  }

  if (original.id) fresh.id = original.id;
  if (original.className) fresh.className = original.className;
  if (original.style?.cssText) fresh.style.cssText = original.style.cssText;
  if (original.tabIndex != null && original.getAttribute?.("tabindex") != null) fresh.tabIndex = original.tabIndex;
  if (original.parentNode && typeof original.replaceWith === "function") original.replaceWith(fresh);
}

// wait for a backend ready promise with an optional timeout
async function waitForReady(ready, timeout, renderer) {
  if (!ready) return true;
  if (!(timeout > 0) || typeof setTimeout !== "function") return ready;

  return new Promise((resolve) => {
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ error: new Error("renderer ready timeout") });
      if (renderer) renderer.abandon();
    }, timeout);

    Promise.resolve(ready).then(
      (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); },
      (error) => { if (settled) return; settled = true; clearTimeout(timer); resolve({ error }); },
    );
  });
}