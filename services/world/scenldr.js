// scenldr is the level/scene flow service; tracks loaded entities for clean unload
// owns the loaded-key map used for clean unload

// CONTRACT: createSceneLoader(options) -> { load, unload, dispose, stats }

// INVARIANTS
// unloading skips entities already removed; that is expected cleanup and stays silent
// requires scene.createEntity
// load is idempotent per key and returns the same id list
// a builder may push ids directly or return an array
// unload removes tracked entities and tolerates already-missing ones
// unload or dispose during a build cancels it: the build's entities are removed when it finishes and it resolves to []
// dispose unloads every key; load after dispose rejects
// stats reports the loaded key count

import { defineFactory, finishApi } from "../../control/factory.js";

// create the keyed scene loader
export function createSceneLoader(options) {

  options ??= {};

  const scene = options.scene;
  if (!scene || typeof scene.createEntity !== "function") throw new TypeError("scene is required");
  const assets = options.assets ?? null;
  const loaded = new Map();              // key -> array of entity ids

  const pending = new Map();             // key -> in-flight load promise
  const cancelled = new Set();           // in-flight loads unloaded before they finished

  let gone = false;

  // remove a list of entity ids from the scene
  function removeAll(ids) {
    for (const id of ids) {
      try { scene.removeEntity(id); } catch {}
    }
  }

  // build and track one scene key; concurrent loads of one key share one build -> Promise<string[]>
  function load(key, builder) {
    if (gone) return Promise.reject(new Error("scene loader is disposed"));
    if (loaded.has(key)) return Promise.resolve(loaded.get(key));
    if (pending.has(key)) return pending.get(key);
    const ids = [];

    // build once, then remember the ids
    const run = (async () => {
      if (typeof builder === "function") {
        const result = await builder({ scene, assets, ids });
        if (Array.isArray(result)) ids.push(...result);
      }

      // unloaded or disposed while building: what the build made comes straight back out
      if (cancelled.delete(run) || gone) {
        removeAll(ids);
        return [];
      }

      loaded.set(key, ids);
      return ids;
    })();
    pending.set(key, run);

    // a failed build is forgotten so the next load retries
    const settle = () => { if (pending.get(key) === run) pending.delete(key); };
    run.then(settle, settle);
    return run;
  }

  // remove every entity tracked under one key
  function unload(key) {
    // a build in flight is cancelled and forgotten, so a later load of the key starts fresh
    if (pending.has(key)) { cancelled.add(pending.get(key)); pending.delete(key); }
    const ids = loaded.get(key);
    if (!ids) return;
    removeAll(ids);
    loaded.delete(key);
  }

  // unload every tracked key
  function dispose() {
    gone = true;
    for (const key of [...loaded.keys(), ...pending.keys()]) unload(key);
  }

  // return the loaded key count
  function stats() { return { loaded: loaded.size }; }

  const api = { load, unload, dispose, stats };
  return finishApi(api, options.signal);

}

defineFactory(createSceneLoader, {
  name:    "scenldr",
  tier:    "service",
  summary: "idempotent keyed loading and unloading of entity groups",
  options: {
    scene: {
      kind: "capability",
      of: "scene",
      doc: "scene the builders fill"
    },
    assets: {
      kind: "capability",
      of: "assets",
      doc: "handed to builders"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "load",
    "unload",
    "dispose",
    "stats"
  ],
  values: [
    "disposed"
  ]
});