// offline is the page half of offline play and install; it registers the worker and holds the install prompt
// owns the registration handle, the deferred install prompt, and the listeners on both

// CONTRACT: createOffline(options?) -> { ready, state, installable, installed, install, update, onChange, stats, onReport,
//   reports, dispose, disposed }

// INVARIANTS
// a listener that throws is isolated, so the others still run, and reported as callback
// state is "unsupported", "registering", "ready", "updated" (a newer worker took over) or "failed"
// ready resolves to the registration, or null when unsupported or failed; it never rejects
// the worker is registered as a module from options.script (default "./sw.js") with options.scope
// installable only while a beforeinstallprompt is held; install() shows it once: "accepted", "dismissed", "unavailable"
// installed turns true on appinstalled, or when the page already runs standalone
// onChange(callback) fires with { state, installable, installed } after each change
// a game's sw.js versions its cache and imports installCache; a web manifest makes it installable

import { defineFactory, finishApi, reporter } from "../../control/factory.js";

// create the offline and install service
export function createOffline(options) {

  options ??= {};

  const report = reporter("offline");
  const view = options.window ?? (typeof window !== "undefined" ? window : null);
  const container = options.serviceWorker ?? view?.navigator?.serviceWorker ?? null;
  const listeners = new Set();

  // registration and install state
  let state = container ? "registering" : "unsupported";
  let prompt = null;
  let registration = null;
  let installed = !!view?.matchMedia?.("(display-mode: standalone)")?.matches;
  let hadController = !!container?.controller;
  let gone = false;

  // tell listeners the current flags
  function emit() {
    const event = { state, installable: !!prompt, installed };
    for (const listener of [...listeners]) {
      try { listener(event); } catch (error) { report.error("callback", error, { state }); }
    }
  }

  // move to a new state
  function to(next) {
    if (state === next) return;
    state = next;
    emit();
  }

  // a newer worker took control of the page
  function onControllerChange() {
    if (hadController) to("updated");
    hadController = true;
  }

  // keep the browser's install prompt for later
  function onBeforeInstall(event) {
    event.preventDefault?.();
    prompt = event;
    emit();
  }

  // the app was installed
  function onInstalled() {
    installed = true;
    prompt = null;
    emit();
  }

  container?.addEventListener?.("controllerchange", onControllerChange);
  view?.addEventListener?.("beforeinstallprompt", onBeforeInstall);
  view?.addEventListener?.("appinstalled", onInstalled);

  const ready = container
    ? Promise.resolve()
      .then(() => container.register(options.script ?? "./sw.js", { type: "module", scope: options.scope }))

      // a registration that settles after dispose changes nothing
      .then((r) => { if (gone) return r; registration = r; to("ready"); return r; }, () => { if (!gone) to("failed"); return null; })
    : Promise.resolve(null);

  // show the held install prompt -> Promise<"accepted" | "dismissed" | "unavailable">
  async function install() {
    if (!prompt) return "unavailable";

    const held = prompt;

    prompt = null;

    emit();
    await held.prompt();

    const choice = await held.userChoice;

    return choice?.outcome ?? "dismissed";
  }

  // ask the browser to check for a newer worker -> Promise<ServiceWorkerRegistration>
  async function update() {
    await ready;
    await registration?.update?.();
    return registration;
  }

  // subscribe to changes; returns an unsubscribe -> () => void
  function onChange(callback) {
    if (typeof callback !== "function") throw new TypeError("onChange needs a function");
    listeners.add(callback);
    return () => listeners.delete(callback);
  }

  // report the flags
  function stats() {
    return { state, installable: !!prompt, installed, scope: registration?.scope ?? null };
  }

  // remove listeners; the worker stays registered
  function dispose() {
    gone = true;
    container?.removeEventListener?.("controllerchange", onControllerChange);
    view?.removeEventListener?.("beforeinstallprompt", onBeforeInstall);
    view?.removeEventListener?.("appinstalled", onInstalled);
    listeners.clear();
    prompt = null;
  }

  const api = {
    ready,                                  // resolves to the registration or null
    get state() { return state; },          // registration state
    get installable() { return !!prompt; }, // an install prompt is held
    get installed() { return installed; },  // running as an installed app
    install,                                // show the install prompt
    update,                                 // check for a newer worker
    onChange,                               // subscribe to changes
    stats,                                  // the flags
    dispose,                                // remove listeners
  };

  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createOffline, {
  name:    "offline",
  tier:    "service",
  summary: "registers the caching service worker and holds the install prompt",
  options: {
    window: {
      kind: "value",
      type: "Window",
      doc: "install events and display mode; default globalThis.window"
    },
    serviceWorker: {
      kind: "value",
      type: "ServiceWorkerContainer",
      doc: "default navigator.serviceWorker"
    },
    script: {
      kind: "value",
      type: "string",
      default: "./sw.js",
      doc: "worker module url"
    },
    scope: {
      kind: "value",
      type: "string",
      doc: "worker scope; default the script's directory"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "onReport",
    "install",
    "update",
    "onChange",
    "stats",
    "dispose"
  ],
  values: [
    "reports",
    "ready",
    "state",
    "installable",
    "installed",
    "disposed"
  ],
  events: [
    "change"
  ],
  reports: [
    "callback"
  ]
});