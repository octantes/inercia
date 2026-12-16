// target is the aim service; picks what the viewer is facing within reach and which region of it the aim points at
// owns the candidate registry and the current pick; it reads positions from the scene and sight lines from collision

// CONTRACT: createTargeting(options) -> { id, add, update, tick, target, region, distance, candidates, stats, dispose,
//   phase, order, disposed }

// INVARIANTS
// a candidate is { id, entity?, position?, height?, regions?, data? }; position is a vec3, a function, or the entity's
// tag, when given, also makes every scene entity with that tag a candidate whose id is the entity id
// reach is measured on the ground plane from viewer.body or viewer.position; the cone is the angle off viewer.forward
// a candidate behind a collider is not targetable; the sight line ignores the candidate's own entity
// the pick is the reachable, visible candidate with the lowest distance * (1 + angle), so centred beats nearer
// region is the one whose aim pitch is closest to the viewer's pitch; candidates without regions report null
// update(viewer) and tick() replace the pick every call; no pick reads as null target, region and distance
// region is the named height whose aim pitch is closest to the viewer's (face, torso, hands, feet)

import { defineFactory, finishApi } from "../control/factory.js";

const DEFAULT_REGIONS = Object.freeze([
  { name: "face", height: 1.65 },
  { name: "torso", height: 1.2 },
  { name: "hands", height: 0.85 },
  { name: "feet", height: 0.05 },
]);

// create a targeting service
export function createTargeting(options) {

  options ??= {};

  const scene = options.scene ?? null;
  const collision = options.collision ?? null;

  // what counts as a candidate
  const reach = options.reach ?? 4;
  const cone = (options.cone ?? 60) * Math.PI / 180;
  const tag = options.tag ?? null;
  const defaultRegions = options.regions === undefined ? DEFAULT_REGIONS : options.regions;

  // candidates and the current pick
  const registered = new Map();

  let pick = null;

  // register a candidate and return its remove function -> () => void
  function add(candidate = {}) {
    candidate ??= {};

    if (typeof candidate.id !== "string" || candidate.id === "") throw new TypeError("candidate id must be a non-empty string");
    if (candidate.position == null && candidate.entity == null) throw new TypeError("candidate needs a position or an entity");
    registered.set(candidate.id, { ...candidate });
    return () => registered.delete(candidate.id);
  }

  // every live candidate, registered first, then tagged scene entities -> candidate[]
  function candidates() {
    const out = [...registered.values()];

    if (tag && scene && typeof scene.query === "function") {
      for (const entity of scene.query(tag)) {
        if (!registered.has(entity.id)) out.push({ id: entity.id, entity: entity.id, height: entity.targetHeight, regions: entity.targetRegions, data: entity });
      }
    }

    return out;
  }

  // a candidate's world position, or null when it cannot be resolved
  function positionOf(candidate) {
    if (typeof candidate.position === "function") return candidate.position();
    if (candidate.position) return candidate.position;
    const entity = candidate.entity && typeof candidate.entity === "object" ? candidate.entity : scene?.getEntity?.(candidate.entity);
    if (!entity?.world) return null;
    return [entity.world[12], entity.world[13], entity.world[14]];
  }

  // the region whose aim pitch best matches the viewer's pitch
  function regionOf(candidate, base, viewer, distance) {
    const regions = candidate.regions === undefined ? defaultRegions : candidate.regions;
    if (!regions || regions.length === 0) return null;

    const eye = viewer.position[1];
    const f = viewer.forward;
    const pitch = Math.atan2(f[1], Math.hypot(f[0], f[2]) || 1e-9);
    const scale = (candidate.height ?? 1.8) / 1.8;

    let best = null, bestDelta = Infinity;

    for (const region of regions) {
      const expected = Math.atan2(base[1] + region.height * scale - eye, Math.max(distance, 1e-6));
      const delta = Math.abs(expected - pitch);
      if (delta < bestDelta) { bestDelta = delta; best = region.name; }
    }

    return best;
  }

  // pick the best candidate for a viewer { position, forward, body? } -> candidate | null
  function update(viewer) {
    pick = null;

    if (!viewer?.position || !viewer?.forward) return null;

    // the viewer's flat forward
    const body = viewer.body ?? viewer.position;
    const fx = viewer.forward[0], fz = viewer.forward[2];
    const flen = Math.hypot(fx, fz) || 1;

    // the nearest candidate in reach, inside the cone and in sight
    let bestScore = Infinity;

    for (const candidate of candidates()) {
      const p = positionOf(candidate);
      if (!p) continue;

      const dx = p[0] - body[0], dz = p[2] - body[2];
      const distance = Math.hypot(dx, dz);
      if (distance > reach) continue;

      const angle = distance < 1e-6 ? 0 : Math.acos(Math.max(-1, Math.min(1, (dx * fx + dz * fz) / (distance * flen))));
      if (angle > cone / 2) continue;

      if (collision && typeof collision.lineOfSight === "function") {
        const aim = [p[0], p[1] + (candidate.height ?? 1.8) * 0.5, p[2]];
        const own = (candidate.entity && typeof candidate.entity === "object" ? candidate.entity.id : candidate.entity) ?? candidate.id;
        if (!collision.lineOfSight(viewer.position, aim, (e) => e?.id !== own)) continue;
      }

      const score = distance * (1 + angle);

      if (score < bestScore) {
        bestScore = score;
        pick = { id: candidate.id, candidate, distance, angle, region: regionOf(candidate, p, viewer, distance), data: candidate.data ?? null };
      }
    }

    return pick;
  }

  // pick for the viewer returned by options.viewer
  function tick() {
    if (typeof options.viewer === "function") update(options.viewer());
  }

  // report the registry and the pick
  function stats() {
    return { candidates: candidates().length, target: pick?.id ?? null, region: pick?.region ?? null };
  }

  // forget candidates and the pick
  function dispose() {
    registered.clear();
    pick = null;
  }

  const api = {
    id: options.id ?? "targeting",                     // system id
    phase: "update",                                   // runs in the update phase
    order: options.order ?? 26,                        // after the camera and triggers
    add,                                               // register a candidate
    update,                                            // pick for a viewer
    tick,                                              // pick for options.viewer()
    get target() { return pick; },                     // the current pick or null
    get region() { return pick?.region ?? null; },     // the aimed region or null
    get distance() { return pick?.distance ?? null; }, // ground distance to the pick or null
    candidates,                                        // every live candidate
    stats,                                             // registry and pick report
    dispose,                                           // forget everything
  };

  return finishApi(api, options.signal);

}

defineFactory(createTargeting, {
  name:    "target",
  tier:    "system",
  summary: "picks the faced candidate within reach and the region the aim points at",
  options: {
    id: {
      kind: "value",
      type: "string",
      default: "targeting",
      doc: "system id"
    },
    scene: {
      kind: "capability",
      of: "scene",
      doc: "resolves entity positions and tagged candidates"
    },
    collision: {
      kind: "capability",
      of: "collidr",
      doc: "blocks candidates behind colliders"
    },
    viewer: {
      kind: "hook",
      doc: "() -> { position, forward, body? } read by tick"
    },
    reach: {
      kind: "value",
      type: "number",
      default: 4,
      doc: "ground distance limit"
    },
    cone: {
      kind: "value",
      type: "number",
      default: 60,
      doc: "full horizontal cone in degrees"
    },
    tag: {
      kind: "value",
      type: "string",
      doc: "scene tag that makes entities candidates"
    },
    regions: {
      kind: "value",
      type: "array",
      doc: "default [{ name, height }] for a 1.8 tall candidate; null for none"
    },
    order: {
      kind: "value",
      type: "number",
      default: 26,
      doc: "order within the update phase"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "add",
    "update",
    "tick",
    "candidates",
    "stats",
    "dispose"
  ],
  values: [
    "id",
    "phase",
    "order",
    "target",
    "region",
    "distance",
    "disposed"
  ],
  system: {
    phase: "update",
    order: 26
  },
});