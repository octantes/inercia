// slots is the save/load system; versioned slots on top of storage with validation and atomic apply
// owns slot naming, payload shape, migration, validation, and rollback

// CONTRACT: createSaveLoad(options) -> { save, load, hasSlot, listSlots, deleteSlot, dispose }

// INVARIANTS
// when a failed apply can't even restore the snapshot, the first failure is reported; the second is expected, silent
// save returns { ok, state, error }; a validation failure writes nothing
// load returns { ok, state, error }; a missing slot is an error, not a throw
// payload shape is { version, timestamp, state }; the state may be any JSON value
// a version mismatch requires options.migrate; without it the load fails
// options.validate(state) may return false or throw; either way nothing is applied
// when store or apply is supplied, a failed apply restores the store snapshot taken before applying
// load never mutates the stored payload
// listSlots returns unprefixed slot names only
// now() is injectable so timestamps are deterministic in tests
// load(slot, options) reads, migrates on version mismatch, validates, then applies; it returns { ok, state, error }
// a missing slot or migrator, a failed validation or a failed apply returns { ok: false, error }, never throws

// run a validator and normalize the outcome
import { defineFactory, finishApi } from "../../control/factory.js";

// run a validator and normalize its verdict
function validateWith(validate, state) {
  if (typeof validate !== "function") return { ok: true, error: null };
  try {
    const result = validate(state);
    if (result === false) return { ok: false, error: new Error("save validation failed") };
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error };
  }
}

// create the save/load service over one storage backend
export function createSaveLoad(options) {

  options ??= {};

  const storage = options.storage;
  if (!storage || typeof storage.set !== "function") throw new TypeError("storage is required");
  const version = options.version ?? 1;
  const slotPrefix = options.slotPrefix ?? "slot_";
  const now = options.now ?? (() => Date.now());

  // apply the slot prefix
  function keyOf(slot) {
    return slotPrefix + slot;
  }

  // write a versioned payload after validation -> Promise<{ ok, state, error }>
  async function save(slot, state) {
    if (slot === undefined || slot === null || slot === "") {
      return { ok: false, state, error: new Error("slot is required") };
    }

    const validation = validateWith(options.validate, state);
    if (!validation.ok) return { ok: false, state, error: validation.error };

    const payload = { version, timestamp: now(), state };

    try {
      await storage.set(keyOf(slot), payload);
    } catch (error) {
      return { ok: false, state, error };
    }

    return { ok: true, state, error: null };
  }

  // read, migrate, validate, then optionally apply a payload -> Promise<{ ok, state, error }>
  async function load(slot, loadOptions = {}) {
    loadOptions ??= {};

    // read the slot from storage
    if (slot === undefined || slot === null || slot === "") {
      return { ok: false, state: null, error: new Error("slot is required") };
    }

    let payload;

    try {
      payload = await storage.get(keyOf(slot));
    } catch (error) {
      return { ok: false, state: null, error };
    }

    if (payload === undefined || payload === null) {
      return { ok: false, state: null, error: new Error("slot not found") };
    }

    // the state, migrated when its version differs
    let state;

    if (payload.version !== version) {
      if (typeof options.migrate !== "function") {
        return { ok: false, state: null, error: new Error("save version mismatch") };
      }
      try {
        const migrated = options.migrate(payload);
        const wrapped = migrated && typeof migrated === "object" && "state" in migrated;
        state = wrapped ? migrated.state : migrated;
      } catch (error) {
        return { ok: false, state: null, error };
      }
    } else {
      state = payload && typeof payload === "object" && "state" in payload ? payload.state : payload;
    }

    // validated
    const validation = validateWith(loadOptions.validate ?? options.validate, state);
    if (!validation.ok) return { ok: false, state: null, error: validation.error };

    // applied only when there is a store or a hook
    const apply = loadOptions.apply ?? options.apply;
    const store = loadOptions.store ?? options.store;
    const shouldApply = typeof apply === "function" || !!store;
    if (!shouldApply) return { ok: true, state, error: null };

    // a failed apply restores the store as it was
    const snapshot = store && typeof store.snapshot === "function" ? store.snapshot() : null;

    try {
      if (store && typeof store.restore === "function") store.restore(state);
      if (typeof apply === "function") apply(state);
    } catch (error) {
      if (snapshot && store && typeof store.restore === "function") {
        try { store.restore(snapshot); } catch {}
      }
      return { ok: false, state, error };
    }

    return { ok: true, state, error: null };
  }

  // report whether a slot exists without loading it -> Promise<boolean>
  async function hasSlot(slot) {
    if (typeof storage.has === "function") return storage.has(keyOf(slot));
    const payload = await storage.get(keyOf(slot));
    return payload !== undefined && payload !== null;
  }

  // return every slot name in the namespace -> Promise<string[]>
  async function listSlots() {
    const keys = await storage.keys();
    return keys.filter((k) => k.startsWith(slotPrefix)).map((k) => k.slice(slotPrefix.length));
  }

  // remove one slot
  async function deleteSlot(slot) {
    await storage.remove(keyOf(slot));
  }

  // release resources (none held beyond storage, which the caller owns)
  function dispose() {}

  // return the save format settings
  function stats() {
    return { version, slotPrefix };
  }

  const api = {
    save,       // validate and write a slot
    load,       // read, migrate, validate, apply
    hasSlot,    // report whether a slot exists
    listSlots,  // return every slot name
    deleteSlot, // remove one slot
    dispose,    // release resources
    stats,      // format settings
  };

  return finishApi(api, options.signal);

}

defineFactory(createSaveLoad, {
  name:    "slots",
  tier:    "service",
  summary: "versioned, validated save slots with migration and rollback",
  options: {
    storage: {
      kind: "capability",
      of: "storage",
      doc: "where slots live"
    },
    version: {
      kind: "value",
      type: "number",
      doc: "current save version",
      default: 1
    },
    slotPrefix: {
      kind: "value",
      type: "string",
      doc: "key prefix",
      default: "slot_"
    },
    migrate: {
      kind: "hook",
      doc: "(payload) -> payload for older versions"
    },
    validate: {
      kind: "hook",
      doc: "(state) -> true or error"
    },
    apply: {
      kind: "hook",
      doc: "(state) applies a loaded state"
    },
    store: {
      kind: "capability",
      of: "store",
      doc: "snapshot restored when apply fails"
    },
    now: {
      kind: "hook",
      doc: "timestamp source"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "save",
    "load",
    "hasSlot",
    "listSlots",
    "deleteSlot",
    "dispose",
    "stats"
  ],
  values: [
    "disposed"
  ]
});