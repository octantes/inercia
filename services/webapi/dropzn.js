// dropzn is the file intake service; dropped or pasted files arrive as typed entries for the game's loaders
// owns the drag listeners, the dragging flag, and the entry wrappers

// CONTRACT: createDropzone(options) -> { dragging, onDrop, stats, onReport, reports, dispose, disposed }

// INVARIANTS
// a listener that throws is isolated, so the others still run, and reported as callback
// an entry is { name, type, size, extension, file, text(), bytes(), url() }; url() is an object url revoked on dispose
// accept, when given, is a list of lowercase extensions without dots; other files are dropped and counted as rejected
// dragging is true from the first dragenter until drop or the matching dragleave; the target's data-dragging mirrors it
// dragover always prevents default so the browser never navigates to a dropped file
// onDrop(callback) receives (entries, { source }) with source "drop" or "paste"; callbacks that throw never break the others
// dragging survives nested enter and leave; dragover always prevents navigation

import { defineFactory, finishApi, reporter } from "../../control/factory.js";

// create a drop target over an element or window
export function createDropzone(options) {

  options ??= {};

  const report = reporter("dropzn");
  const target = options.target ?? (typeof window !== "undefined" ? window : null);
  if (!target?.addEventListener) throw new TypeError("a drop target is required");

  const accept = options.accept ? options.accept.map((e) => e.toLowerCase().replace(/^\./, "")) : null;
  const listeners = new Set();
  const urls = [];

  let depth = 0;
  let accepted = 0, rejected = 0;

  if (typeof options.onDrop === "function") listeners.add(options.onDrop);

  // mirror the dragging flag onto the target
  function mark(on) {
    if (target.dataset) {
      if (on) target.dataset.dragging = "true";
      else delete target.dataset.dragging;
    }
  }

  // wrap one file as an entry
  function entry(file) {
    const name = file.name ?? "";
    const dot = name.lastIndexOf(".");

    return {
      name,
      type: file.type ?? "",
      size: file.size ?? 0,
      extension: dot >= 0 ? name.slice(dot + 1).toLowerCase() : "",
      file,
      text: () => file.text(),
      bytes: () => file.arrayBuffer(),
      url() {
        const url = URL.createObjectURL(file);
        urls.push(url);
        return url;
      },
    };
  }

  // hand a file list to the listeners
  function deliver(files, source) {
    const entries = [];

    for (const file of files ?? []) {
      const e = entry(file);
      if (accept && !accept.includes(e.extension)) { rejected += 1; continue; }
      entries.push(e);
    }

    accepted += entries.length;

    if (!entries.length) return;

    for (const listener of [...listeners]) {
      try { listener(entries, { source }); } catch (error) { report.error("callback", error, { source, files: entries.length }); }
    }
  }

  // drag events: count nesting so child elements do not flicker the flag
  const handlers = {
    dragenter: (e) => { e.preventDefault?.(); depth += 1; mark(true); },                // entering
    dragover: (e) => { e.preventDefault?.(); if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; }, // keep the drop ours
    dragleave: () => { depth = Math.max(0, depth - 1); if (depth === 0) mark(false); }, // leaving
    drop: (e) => { e.preventDefault?.(); depth = 0; mark(false); deliver(e.dataTransfer?.files, "drop"); }, // files arrive
    paste: (e) => { if (e.clipboardData?.files?.length) deliver(e.clipboardData.files, "paste"); }, // pasted files
  };

  for (const [type, handler] of Object.entries(handlers)) target.addEventListener(type, handler);

  // subscribe to drops; returns an unsubscribe -> () => void
  function onDrop(callback) {
    if (typeof callback !== "function") throw new TypeError("onDrop needs a function");
    listeners.add(callback);
    return () => listeners.delete(callback);
  }

  // report intake counts
  function stats() {
    return { dragging: depth > 0, accepted, rejected, urls: urls.length };
  }

  // remove listeners and revoke object urls
  function dispose() {
    for (const [type, handler] of Object.entries(handlers)) target.removeEventListener?.(type, handler);
    for (const url of urls.splice(0)) URL.revokeObjectURL?.(url);
    listeners.clear();
    depth = 0;
    mark(false);
  }

  const api = {
    get dragging() { return depth > 0; }, // a drag is over the target
    onDrop,                               // subscribe to drops
    stats,                                // intake counts
    dispose,                              // remove listeners
  };

  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createDropzone, {
  name:    "dropzn",
  tier:    "service",
  summary: "files dropped or pasted onto the page, wrapped as typed entries",
  options: {
    target: {
      kind: "value",
      type: "EventTarget",
      doc: "element or window that takes drops; default window"
    },
    accept: {
      kind: "value",
      type: "array",
      doc: "allowed extensions without dots"
    },
    onDrop: {
      kind: "hook",
      doc: "(entries, { source }) after each drop or paste"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "onReport",
    "onDrop",
    "stats",
    "dispose"
  ],
  values: [
    "reports",
    "dragging",
    "disposed"
  ],
  reports: [
    "callback"
  ]
});