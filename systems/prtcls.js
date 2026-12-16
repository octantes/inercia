// prtcls is the particle system service; cpu-simulated pools drawn as one instanced sprite batch
// owns emitters, their particle pools, a seeded random stream, and the sprite batch they draw through

// CONTRACT: createParticles(options) -> { id, createEmitter, update, tick, getDrawList, drawItems, dispose, stats, phase,
//   order, disposed }

// RETURNS: emitter -> { position, velocity, spread, gravity, rate, lifetime, size, endSize, color, endColor, max,
//   particles, burst(n), remove() }

// INVARIANTS
// requires renderer.createMesh at construction; instancing is only needed once drawItems is called
// emitters spawn at rate per second and never exceed max live particles; burst(n) spawns at once, still capped
// a spawned particle ages and moves in the same step; it dies when age reaches lifetime
// spread jitters velocity per axis from a seeded stream, so the same seed and steps give the same particles
// size and color blend linearly from start to end over each particle's life
// tick(ctx) advances by ctx.stepTime, so particles live on the fixed timestep like every other system
// getDrawList returns Float32Array positions/colors plus a count; drawItems(camera?) returns sprite draw entries
// dispose drops all emitters and releases the batch

import { defineFactory, finishApi, vec3Arg } from "../control/factory.js";
import { createRandom } from "../control/random.js";
import { createSprites } from "../services/render/sprites.js";

// create the cpu particle service
export function createParticles(options) {

  options ??= {};

  const renderer = options.renderer;
  if (!renderer || typeof renderer.createMesh !== "function") throw new TypeError("renderer is required");

  const random = options.random ?? createRandom({ seed: options.seed ?? "particles" });
  const capacity = options.capacity ?? 4096;
  const emitters = [];

  let totalParticles = 0;
  let batch = null;

  // spawn one particle from an emitter
  function spawn(e) {
    // velocity jitter on one axis
    const jitter = (axis) => e.spread[axis] === 0 ? 0 : random.range(-e.spread[axis], e.spread[axis]);
    e.particles.push({
      position: [...e.position],
      velocity: [e.velocity[0] + jitter(0), e.velocity[1] + jitter(1), e.velocity[2] + jitter(2)],
      age: 0,
      lifetime: e.lifetime,
      size: e.size,
      color: [...e.color],
    });
  }

  // create an emitter and return its mutable handle -> emitter
  function createEmitter(desc = {}) {
    desc ??= {};

    // the emitter
    const color = desc.color ? [...desc.color] : [1, 1, 1, 1];
    const emitter = {
      position: desc.position ? [...desc.position] : [0, 0, 0],
      velocity: desc.velocity ? [...desc.velocity] : [0, 0, 0],
      spread: typeof desc.spread === "number" ? [desc.spread, desc.spread, desc.spread] : (desc.spread ? [...desc.spread] : [0, 0, 0]),
      gravity: desc.gravity ? [...desc.gravity] : [0, 0, 0],
      rate: desc.rate ?? 10,
      lifetime: desc.lifetime ?? 1,
      size: desc.size ?? 0.1,
      endSize: desc.endSize ?? desc.size ?? 0.1,
      color,
      endColor: desc.endColor ? [...desc.endColor] : [...color],
      frame: desc.frame ?? null,
      particles: [],
      accumulator: 0,
      max: desc.max ?? 1000,
      burst(n) {
        for (let i = 0; i < n && emitter.particles.length < emitter.max; i += 1) spawn(emitter);
      },
      remove() {
        const at = emitters.indexOf(emitter);
        if (at >= 0) emitters.splice(at, 1);
      },
    };

    // registered
    emitters.push(emitter);

    return emitter;
  }

  // spawn, age, move, and retire particles for one step
  function update(dt) {
    if (!(dt > 0)) return;

    for (const e of emitters) {
      // spawn at the rate, up to max
      e.accumulator += dt * e.rate;

      while (e.accumulator >= 1 && e.particles.length < e.max) {
        e.accumulator -= 1;
        spawn(e);
      }

      if (e.particles.length >= e.max) e.accumulator = Math.min(e.accumulator, 1);

      // age, move and fade each particle
      for (let i = e.particles.length - 1; i >= 0; i--) {
        const p = e.particles[i];
        p.age += dt;

        if (p.age >= p.lifetime) { e.particles.splice(i, 1); continue; }

        p.velocity[0] += e.gravity[0] * dt;
        p.velocity[1] += e.gravity[1] * dt;
        p.velocity[2] += e.gravity[2] * dt;
        p.position[0] += p.velocity[0] * dt;
        p.position[1] += p.velocity[1] * dt;
        p.position[2] += p.velocity[2] * dt;

        const t = p.age / p.lifetime;
        p.size = e.size + (e.endSize - e.size) * t;

        for (let k = 0; k < 4; k += 1) p.color[k] = (e.color[k] ?? 1) + ((e.endColor[k] ?? 1) - (e.color[k] ?? 1)) * t;
      }
    }

    // counted
    totalParticles = emitters.reduce((s, e) => s + e.particles.length, 0);
  }

  // advance by the kernel's fixed step
  function tick(ctx) {
    update(ctx?.stepTime ?? 1 / 60);
  }

  // flatten live particles into position and color arrays -> { positions, colors, count }
  function getDrawList() {
    const positions = [];
    const colors = [];

    for (const e of emitters) {
      for (const p of e.particles) {
        positions.push(p.position[0], p.position[1], p.position[2]);
        colors.push(p.color[0], p.color[1], p.color[2], p.color[3]);
      }
    }

    return { positions: new Float32Array(positions), colors: new Float32Array(colors), count: positions.length / 3 };
  }

  // sprite draw entries for every live particle -> drawItem[]
  function drawItems(camera = null) {
    if (camera != null) vec3Arg(camera.renderPosition ?? camera.position, "camera position");
    if (!batch) batch = createSprites({ renderer, capacity, atlas: options.atlas ?? null,
      texture: options.texture ?? null, alphaMode: options.alphaMode ?? "blend" });

    batch.clear();

    for (const e of emitters) {
      for (const p of e.particles) {
        if (batch.sprites >= capacity) break;
        batch.add({ position: p.position, size: p.size, color: p.color, frame: e.frame });
      }
    }

    return batch.drawItems(camera);
  }

  // drop every emitter and the batch
  function dispose() {
    emitters.length = 0;
    totalParticles = 0;
    if (batch) batch.dispose();
    batch = null;
  }

  // return emitter and live-particle counts
  function stats() {
    totalParticles = emitters.reduce((s, e) => s + e.particles.length, 0);
    return { emitters: emitters.length, particles: totalParticles };
  }

  const api = {
    id: options.id ?? "particles", // system id
    phase: "update",               // runs in the update phase
    order: options.order ?? 30,    // after physics and scene
    createEmitter,                 // create an emitter
    update,                        // advance by dt seconds
    tick,                          // advance by the kernel step
    getDrawList,                   // flat positions and colors
    drawItems,                     // sprite draw entries
    dispose,                       // drop every emitter
    stats,                         // emitter and particle counts
  };

  return finishApi(api, options.signal);

}

defineFactory(createParticles, {
  name:    "prtcls",
  tier:    "system",
  summary: "cpu particle pools with rate, spread, gravity and fades, drawn as instanced sprites",
  options: {
    id: {
      kind: "value",
      type: "string",
      default: "particles",
      doc: "system id"
    },
    renderer: {
      kind: "capability",
      of: "render",
      doc: "renders the particle sprites"
    },
    random: {
      kind: "capability",
      of: "random",
      doc: "seeded stream for spread; one is made from seed when absent"
    },
    seed: {
      kind: "value",
      type: "number|string",
      default: "particles",
      doc: "seed for the owned stream"
    },
    atlas: {
      kind: "capability",
      of: "atlas",
      doc: "resolves emitter frame keys"
    },
    texture: {
      kind: "value",
      type: "texture",
      doc: "particle texture when no atlas is given"
    },
    capacity: {
      kind: "value",
      type: "number",
      default: 4096,
      doc: "most particles drawn"
    },
    alphaMode: {
      kind: "value",
      type: "string",
      default: "blend",
      doc: "blend or mask"
    },
    order: {
      kind: "value",
      type: "number",
      default: 30,
      doc: "order within the update phase"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "createEmitter",
    "update",
    "tick",
    "getDrawList",
    "drawItems",
    "dispose",
    "stats"
  ],
  values: [
    "id",
    "phase",
    "order",
    "disposed"
  ],
  system: {
    phase: "update",
    order: 30
  },
});