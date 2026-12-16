// animate is the keyframe animation service; applies TRS channels to scene entities
// owns clips, playback state, and interpolation

// CONTRACT: createAnimation(options) -> { id, phase, order, createClip, removeClip, play, stop, update, tick, dispose,
//   stats, clips, disposed }

// INVARIANTS
// scene is optional; channel targets resolve through scene.getEntity
// clips own duration, channels, and loop; createClip never mutates the description and refuses malformed channels
// play and removeClip take a clip this service created or its id; any other object plays nothing
// sampleChannel clamps time to the keyframe range and blends translation/scale linearly
// rotation blends with hemisphere alignment and renormalizes the quaternion
// weight in [0, 1] blends from the entity's current local transform
// play(clipOrId, { startTime?, speed?, weight? }) returns a player or null; stop(player) removes that player only
// looping wraps at duration; non-looping clamps and stops at the end
// update applies each playing player in insertion order
// dispose drops players and clips
// a channel with interpolation "step" holds each key until the next one
// tick(ctx) advances by ctx.stepTime before the scene composes world matrices

import { defineFactory, finishApi } from "../control/factory.js";

// create the keyframe animation service
export function createAnimation(options) {

  options ??= {};

  const scene = options.scene;
  const clips = new Map();
  const players = [];

  let nextClipId = 1;

  // register a clip and return its handle -> clip
  function createClip(desc = {}) {
    desc ??= {};

    if (desc.channels != null && !Array.isArray(desc.channels)) throw new TypeError("clip channels must be an array");

    for (const ch of desc.channels ?? []) {
      if (!ch || typeof ch !== "object" || !Array.isArray(ch.keyframes) || ch.target == null || ch.target === ""
        || !["translation", "rotation",
        "scale"].includes(ch.path)) throw new TypeError("each clip channel needs a target, a path (translation, rotation or scale) and a keyframes array");
    }

    const id = nextClipId++;
    const clip = {
      id,
      name: desc.name ?? `clip_${id}`,
      duration: desc.duration ?? 0,

      // a deep copy: changing the description later never changes the live clip
      channels: (desc.channels
        ?? []).map((ch) => ({ ...ch,
        keyframes: ch.keyframes.map((k) => ({ ...k, value: Array.isArray(k.value) || ArrayBuffer.isView(k.value) ? [...k.value] : k.value })) })),
      loop: desc.loop ?? true,
    };
    clips.set(id, clip);

    return clip;
  }

  const scratch = [0, 0, 0, 0];

  // sample one channel at a time, clamping to the keyframe range
  function sampleChannel(ch, t) {
    const keys = ch.keyframes;
    if (!keys || keys.length === 0) return null;

    // clamped to the clip
    let time = t;

    if (keys.length === 1) time = keys[0].time;
    if (time < keys[0].time) time = keys[0].time;
    if (time > keys[keys.length - 1].time) time = keys[keys.length - 1].time;

    // the keyframes around it; step channels hold
    let i = 0;
    while (i < keys.length - 2 && time > keys[i + 1].time) i++;

    const a = keys[i];
    const b = keys[Math.min(i + 1, keys.length - 1)];
    if (a === b || b.time - a.time === 0) return a.value;
    if (ch.interpolation === "step") return time >= b.time ? b.value : a.value;

    // interpolated: rotations along the short arc, normalized
    const u = (time - a.time) / (b.time - a.time);

    if (ch.path === "rotation") {
      // hemisphere fix
      let dot = 0;
      for (let k = 0; k < 4; k++) dot += a.value[k] * b.value[k];
      const sign = dot < 0 ? -1 : 1;
      for (let k = 0; k < 4; k++) scratch[k] = a.value[k] + (b.value[k] * sign - a.value[k]) * u;
      const len = Math.sqrt(scratch.reduce((s, x) => s + x * x, 0)) || 1;
      return scratch.map((x) => x / len);
    }

    for (let k = 0; k < 3; k++) scratch[k] = a.value[k] + (b.value[k] - a.value[k]) * u;

    return [scratch[0], scratch[1], scratch[2]];
  }

  // blend every channel of a clip into its target entities
  function applyClip(clip, t, weight = 1) {
    const w = Math.max(0, Math.min(1, weight ?? 1));

    // each channel blended into its entity by weight
    for (const ch of clip.channels) {
      const entity = scene?.getEntity?.(ch.target);
      if (!entity) continue;

      const val = sampleChannel(ch, t);
      if (!val) continue;

      if (ch.path === "translation") {
        for (let k = 0; k < 3; k++) entity.local.position[k] = entity.local.position[k] + (val[k] - entity.local.position[k]) * w;
      } else if (ch.path === "rotation") {
        // hemisphere alignment
        let dot = 0;

        for (let k = 0; k < 4; k++) dot += entity.local.rotation[k] * val[k];

        const sign = dot < 0 ? -1 : 1;
        const blended = [0,0,0,0];

        for (let k = 0; k < 4; k++) blended[k] = entity.local.rotation[k] + (val[k]*sign - entity.local.rotation[k]) * w;

        const len = Math.sqrt(blended.reduce((s,x)=>s+x*x,0)) || 1;

        for (let k = 0; k < 4; k++) entity.local.rotation[k] = blended[k] / len;
      } else if (ch.path === "scale") {
        for (let k = 0; k < 3; k++) entity.local.scale[k] = entity.local.scale[k] + (val[k] - entity.local.scale[k]) * w;
      }
    }
  }

  // start a clip and return its player -> player | null
  function play(clipOrId, options = {}) {
    const clip = clips.get(clipOrId && typeof clipOrId === "object" ? clipOrId.id : clipOrId);
    if (!clip || (typeof clipOrId === "object" && clip !== clipOrId)) return null;

    options ??= {};

    const player = {
      clip,
      time: options.startTime ?? 0,
      speed: options.speed ?? 1,
      weight: options.weight ?? 1,
      playing: true,
    };
    players.push(player);

    return player;
  }

  // remove one player from the active list
  function stop(player) {
    const idx = players.indexOf(player);
    if (idx >= 0) players.splice(idx, 1);
  }

  // advance every playing player and apply its clip
  function update(dt) {
    for (const p of players) {
      if (!p.playing) continue;
      p.time += dt * p.speed;
      const dur = p.clip.duration || 0;

      // a one-shot clip ends when it reaches its duration, a zero-length one at once
      if (!p.clip.loop && p.time >= dur) { p.time = dur; p.playing = false; }
      else if (p.clip.loop && dur > 0 && p.time > dur) p.time = p.time % dur;
      applyClip(p.clip, p.time, p.weight);
    }
  }

  // advance by the kernel's fixed step
  function tick(ctx) {
    update(ctx?.stepTime ?? 1 / 60);
  }

  // forget a clip and stop its players -> boolean
  function removeClip(clipOrId) {
    const clip = clips.get(clipOrId && typeof clipOrId === "object" ? clipOrId.id : clipOrId);
    if (!clip || (typeof clipOrId === "object" && clip !== clipOrId)) return false;
    for (let i = players.length - 1; i >= 0; i -= 1) if (players[i].clip === clip) players.splice(i, 1);
    return clips.delete(clip.id);
  }

  // drop players and clips
  function dispose() {
    players.length = 0;
    clips.clear();
  }

  // return clip and player counts
  function stats() {
    return { clips: clips.size, players: players.length };
  }

  const api = {
    id: options.id ?? "animation", // system id
    phase: "update",               // runs in the update phase
    order: options.order ?? 4,     // before character, physics and the scene world pass
    createClip,                    // register a clip
    removeClip,                    // forget a clip and stop its players
    play,                          // start a clip
    stop,                          // stop one player
    update,                        // advance by dt seconds
    tick,                          // advance by the kernel step
    dispose,                       // drop players and clips
    stats,                         // clip and player counts
    clips,                         // registered clips by id
  };

  return finishApi(api, options.signal);

}

defineFactory(createAnimation, {
  name:    "animate",
  tier:    "system",
  summary: "keyframe trs clips played onto scene entities with weights and loops",
  options: {
    id: {
      kind: "value",
      type: "string",
      doc: "system id",
      default: "animation"
    },
    scene: {
      kind: "capability",
      of: "scene",
      doc: "scene whose entities clips target"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "createClip",
    "removeClip",
    "play",
    "stop",
    "update",
    "tick",
    "dispose",
    "stats"
  ],
  values: [
    "id",
    "phase",
    "order",
    "clips",
    "disposed"
  ],
  system: {
    phase: "update",
    order: 4
  }
});