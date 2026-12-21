// skeletn is the kinematic skeleton system: joint hierarchies posed directly or by ik, solved each step into parameters
// owns skeletons, their joints' local rotations, chain targets, and the parameters each solve produces for the art

// CONTRACT: createSkeletons(options) -> { id, phase, order, tick, add, get, skeletons, snapshot, restore, onReport, reports,
//   stats, dispose, disposed }

// RETURNS: skeleton handle -> { id, joints, chains, set(patch), rotate(joint, rotation), reach(chain, target, opts?),
//   release(chain), pose(), params(), remove(), removed }

// INVARIANTS
// a skeleton is { id, position, yaw, joints: [{ name, parent?, offset, limit? }], chains: [{ name, joints, pole? }] }
// a joint's offset is its rest place in its parent's frame; a root joint's is in the skeleton's frame
// a joint's local rotation turns everything under it; world rotations and positions follow from the root down
// the skeleton's frame is its position turned by yaw about +y; yaw 0 faces -z, the engine's forward
// a chain names joints from its root to its tip, each the parent of the next; three joints solve analytically
// a longer chain solves by fabrik, its root fixed, at most options.iterations passes or until within tolerance
// a two-bone chain bends toward its pole, a world point or a function returning one, else the way it is bent now
// a target is a world point or a function returning one, read once per solve; weight blends from the authored pose
// a limit is the most degrees a joint may turn from rest; ik and rotate clamp to it, and a clamped chain reports its error
// every solve runs in tick from ctx.stepTime order alone: no clock, no randomness, so the same inputs pose the same
// params() is plain data from the last solve: per joint its world position, bend, and where the camera sits for it
// the camera is read from options.camera, else ctx's world.camera; with none, the view parameters are null
// a view is { azimuth, elevation, distance, direction }: azimuth 0 is the camera straight ahead of the joint
// azimuth is positive toward the joint's right; direction is the azimuth's sector of options.directions, 0 ahead
// a target or pole function that throws or returns no finite point is reported as target, and that chain rests
// add refuses a malformed skeleton whole: unknown or later parents, duplicate names, non-finite numbers, broken chains
// snapshot() is plain data: every skeleton's position, yaw and local rotations; targets given as points come back too

import { defineFactory, finishApi, reporter } from "../control/factory.js";
import { quatMultiply, quatNormalize, quatFromEuler, quatRotateVec3, quatSlerp } from "../services/maths/quatern.js";

const TAU = Math.PI * 2;

// whether a value is a finite number
const finite = (v) => typeof v === "number" && Number.isFinite(v);

// whether a value is three finite numbers
const point = (v) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === 3 && [...v].every(finite);

// a - b
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

// a + b * s
const add = (a, b, s = 1) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];

// a . b
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// a x b
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

// the length of a
const len = (a) => Math.hypot(a[0], a[1], a[2]);

// a scaled to length 1, or the fallback when it has none
const unit = (a, fallback = [0, 0, -1]) => { const l = len(a); return l > 1e-9 ? [a[0] / l, a[1] / l, a[2] / l] : [...fallback]; };

// the inverse of a unit quaternion
const conj = (q) => [-q[0], -q[1], -q[2], q[3]];

// q * r as a plain array
const mul = (q, r) => [...quatMultiply(q, r, [0, 0, 0, 1])];

// v turned by q as a plain array
const turn = (q, v) => [...quatRotateVec3(q, v, [0, 0, 0])];

// the shortest rotation taking unit a onto unit b
function arc(a, b) {
  const d = dot(a, b);

  if (d < -0.999999) {
    const axis = unit(Math.abs(a[0]) < 0.9 ? cross(a, [1, 0, 0]) : cross(a, [0, 1, 0]));
    return [axis[0], axis[1], axis[2], 0];
  }

  const c = cross(a, b);
  return [...quatNormalize([c[0], c[1], c[2], 1 + d], [0, 0, 0, 1])];
}

// the angle of a rotation, in radians
const angleOf = (q) => 2 * Math.acos(Math.min(1, Math.abs(q[3])));

// a rotation clamped to at most max radians from identity
function clampTurn(q, max) {
  const a = angleOf(q);
  if (!(max >= 0) || a <= max + 1e-9) return q;

  return [...quatSlerp([0, 0, 0, 1], q, max / a, [0, 0, 0, 1])];
}

// a rotation from a quaternion [x, y, z, w] or yaw, pitch, roll in radians [y, p, r] -> quaternion | null
function rotationOf(v) {
  if ((Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === 4 && [...v].every(finite)) return [...quatNormalize(v, [0, 0, 0, 1])];
  if (point(v)) return [...quatFromEuler(v[0], v[1], v[2], [0, 0, 0, 1])];

  return null;
}

// check and copy a skeleton definition, throwing on the first problem -> definition
function definitionOf(def) {
  if (!def || typeof def !== "object") throw new TypeError("a skeleton must be an object");
  if (typeof def.id !== "string" || def.id === "") throw new TypeError("a skeleton needs a string id");
  if (def.position !== undefined && !point(def.position)) throw new TypeError(`skeleton "${def.id}" position must be three finite numbers`);
  if (def.yaw !== undefined && !finite(def.yaw)) throw new TypeError(`skeleton "${def.id}" yaw must be a finite number`);
  if (!Array.isArray(def.joints) || def.joints.length === 0) throw new TypeError(`skeleton "${def.id}" needs joints`);

  // the joints, each after its parent
  const index = new Map();
  const joints = def.joints.map((j, i) => {
    if (typeof j?.name !== "string" || j.name === "") throw new TypeError(`skeleton "${def.id}" joint ${i} needs a name`);
    if (index.has(j.name)) throw new TypeError(`skeleton "${def.id}" has two joints named "${j.name}"`);
    if (j.parent != null && !index.has(j.parent)) throw new TypeError(`joint "${j.name}" names parent "${j.parent}", which is not a joint before it`);
    if (!point(j.offset ?? [0, 0, 0])) throw new TypeError(`joint "${j.name}" offset must be three finite numbers`);
    if (j.limit !== undefined && !(finite(j.limit) && j.limit >= 0)) throw new TypeError(`joint "${j.name}" limit must be degrees from 0`);

    index.set(j.name, i);
    return { name: j.name, parent: j.parent == null ? -1 : index.get(j.parent), offset: [...(j.offset ?? [0, 0, 0])],
      limit: j.limit === undefined ? Infinity : (j.limit * Math.PI) / 180 };
  });

  // the chains, each a run of parent and child
  const chains = (def.chains ?? []).map((c, i) => {
    if (typeof c?.name !== "string" || c.name === "") throw new TypeError(`skeleton "${def.id}" chain ${i} needs a name`);
    if (!Array.isArray(c.joints) || c.joints.length < 2) throw new TypeError(`chain "${c.name}" needs at least two joints`);

    const ids = c.joints.map((n) => {
      if (!index.has(n)) throw new TypeError(`chain "${c.name}" names joint "${n}", which does not exist`);
      return index.get(n);
    });

    for (let k = 1; k < ids.length; k++) {
      if (joints[ids[k]].parent !== ids[k - 1]) throw new TypeError(`chain "${c.name}": "${c.joints[k]}" is not a child of "${c.joints[k - 1]}"`);
    }

    if (c.pole !== undefined && !point(c.pole) && typeof c.pole !== "function") throw new TypeError(`chain "${c.name}" pole must be a point or a function`);
    return { name: c.name, ids, pole: c.pole ?? null };
  });

  if (new Set(chains.map((c) => c.name)).size !== chains.length) throw new TypeError(`skeleton "${def.id}" has two chains with one name`);

  return { id: def.id, position: [...(def.position ?? [0, 0, 0])], yaw: def.yaw ?? 0, joints, chains };
}

// create the skeleton system
export function createSkeletons(options) {

  options ??= {};

  const report = reporter("skeletn");
  const directions = options.directions ?? 8;
  const iterations = options.iterations ?? 12;
  const tolerance = options.tolerance ?? 1e-4;
  const records = new Map();                   // id -> record

  if (!(Number.isInteger(directions) && directions >= 1)) throw new TypeError("directions must be a whole number from 1");
  if (!(Number.isInteger(iterations) && iterations >= 1)) throw new TypeError("iterations must be a whole number from 1");
  if (!(finite(tolerance) && tolerance > 0)) throw new TypeError("tolerance must be a number above 0");

  let camera = options.camera ?? null;
  let solves = 0;
  let disposed = false;

  // world rotations and positions of every joint, from the root down, into the record
  function forward(r) {
    const frame = [...quatFromEuler(r.yaw, 0, 0, [0, 0, 0, 1])];

    r.def.joints.forEach((j, i) => {
      const parentRot = j.parent < 0 ? frame : r.world[j.parent];
      const parentPos = j.parent < 0 ? r.position : r.at[j.parent];
      r.at[i] = add(parentPos, turn(parentRot, j.offset));
      r.world[i] = mul(parentRot, r.local[i]);
    });
  }

  // turn joint i so its child's bone points along a new world direction, clamped to its limit, children following
  function aim(r, i, child, want) {
    const now = unit(sub(r.at[child], r.at[i]));
    const parentRot = r.def.joints[i].parent < 0 ? [...quatFromEuler(r.yaw, 0, 0, [0, 0, 0, 1])] : r.world[r.def.joints[i].parent];
    const worldRot = mul(arc(now, unit(want, now)), r.world[i]);
    r.local[i] = clampTurn([...quatNormalize(mul(conj(parentRot), worldRot), [0, 0, 0, 1])], r.def.joints[i].limit);
    forward(r);
  }

  // read a target or pole: a point, or a function returning one -> point | null
  function read(r, chain, value, what) {
    if (value == null) return null;

    let p;

    try { p = typeof value === "function" ? value() : value; } catch (error) {
      report.error("target", error, { skeleton: r.def.id, chain: chain.name, what });
      return null;
    }

    if (point(p)) return [...p];

    report.warning("target", `${what} of chain "${chain.name}" is not a point`, { skeleton: r.def.id, chain: chain.name, what });
    return null;
  }

  // solve one chain toward its target, then blend from the authored pose by weight
  function solve(r, chain, goal) {
    const ids = chain.ids;
    const before = ids.map((i) => [...r.local[i]]);
    const lengths = ids.slice(1).map((id, k) => len(sub(r.at[id], r.at[ids[k]])));
    const total = lengths.reduce((s, l) => s + l, 0);
    const target = goal.point;

    // two bones: the middle joint placed by the law of cosines, in the plane of the pole
    if (ids.length === 3) {
      const [a, b, c] = ids, [l1, l2] = lengths;
      const root = r.at[a], toward = sub(target, root);
      const dist = Math.min(Math.max(len(toward), Math.abs(l1 - l2) + 1e-6), l1 + l2 - 1e-6);
      const dir = unit(toward);
      const pole = read(r, chain, goal.pole ?? chain.pole, "pole") ?? r.at[b];
      const side = unit(sub(sub(pole, root), [dir[0] * dot(sub(pole, root), dir), dir[1] * dot(sub(pole, root), dir), dir[2] * dot(sub(pole, root), dir)]),
        unit(cross(dir, [0, 1, 0]), [1, 0, 0]));
      const along = (dist * dist + l1 * l1 - l2 * l2) / (2 * dist);
      const up = Math.sqrt(Math.max(0, l1 * l1 - along * along));
      const mid = add(add(root, dir, along), side, up);

      aim(r, a, b, sub(mid, r.at[a]));
      aim(r, b, c, sub(add(root, dir, dist), r.at[b]));
    } else {
      // fabrik: tip to target, root back to its place, until close or out of passes
      const p = ids.map((i) => [...r.at[i]]), base = [...p[0]];

      for (let pass = 0; pass < iterations && len(sub(p.at(-1), target)) > tolerance; pass++) {
        p[p.length - 1] = [...target];
        for (let k = p.length - 2; k >= 0; k--) p[k] = add(p[k + 1], unit(sub(p[k], p[k + 1])), lengths[k]);
        p[0] = [...base];
        for (let k = 1; k < p.length; k++) p[k] = add(p[k - 1], unit(sub(p[k], p[k - 1])), lengths[k - 1]);
      }

      for (let k = 0; k < ids.length - 1; k++) aim(r, ids[k], ids[k + 1], sub(p[k + 1], r.at[ids[k]]));
    }

    // the authored pose, blended toward the solve by weight
    if (goal.weight < 1) {
      ids.forEach((i, k) => { r.local[i] = [...quatSlerp(before[k], r.local[i], goal.weight, [0, 0, 0, 1])]; });
      forward(r);
    }

    const error = len(sub(r.at[ids.at(-1)], target));
    r.chainParams[chain.name] = { reach: total > 0 ? len(sub(target, r.at[ids[0]])) / total : 0, error, reached: error <= Math.max(tolerance, total * 1e-3) };
  }

  // where the camera sits for one joint: { azimuth, elevation, distance, direction } | null
  function viewOf(at, rot, eye) {
    if (!eye) return null;

    const v = turn(conj(rot), sub(eye, at));
    const distance = len(v);
    const azimuth = Math.atan2(v[0], -v[2]);
    const elevation = distance > 1e-9 ? Math.asin(Math.max(-1, Math.min(1, v[1] / distance))) : 0;
    const direction = ((Math.round(azimuth / (TAU / directions)) % directions) + directions) % directions;

    return { azimuth, elevation, distance, direction };
  }

  // the camera's eye, from the option or the world -> point | null
  function eyeOf() {
    const p = camera?.renderPosition ?? camera?.position;
    return point(p) ? [...p] : null;
  }

  // one skeleton's parameters from its posed joints
  function measure(r) {
    const eye = eyeOf();
    const joints = {};

    r.def.joints.forEach((j, i) => {
      const children = r.def.joints.map((c, k) => (c.parent === i ? k : -1)).filter((k) => k >= 0);
      const bend = j.parent >= 0 && children.length === 1
        ? Math.acos(Math.max(-1, Math.min(1, dot(unit(sub(r.at[i], r.at[j.parent])), unit(sub(r.at[children[0]], r.at[i]))))))
        : 0;
      joints[j.name] = { position: [...r.at[i]], rotation: [...r.world[i]], bend, turn: angleOf(r.local[i]), view: viewOf(r.at[i], r.world[i], eye) };
    });

    r.params = { view: viewOf(r.position, [...quatFromEuler(r.yaw, 0, 0, [0, 0, 0, 1])], eye), joints, chains: { ...r.chainParams } };
  }

  // pose one skeleton: authored rotations, then every chain with a target, then its parameters
  function pose(r) {
    forward(r);
    r.chainParams = {};

    for (const chain of r.def.chains) {
      const goal = r.goals.get(chain.name);
      if (!goal) continue;

      const target = read(r, chain, goal.target, "target");
      if (target) solve(r, chain, { ...goal, point: target });
    }

    measure(r);
  }

  // the handle a game keeps for one skeleton
  function handleOf(r) {
    return {
      get id() { return r.def.id; },           // its id
      joints: r.def.joints.map((j) => j.name), // its joint names, root first
      chains: r.def.chains.map((c) => c.name), // its chain names
      get removed() { return r.removed; },     // whether it was removed

      // move or turn the whole skeleton: { position?, yaw? }
      set(patch) {
        patch ??= {};

        if (patch.position !== undefined && !point(patch.position)) throw new TypeError("position must be three finite numbers");
        if (patch.yaw !== undefined && !finite(patch.yaw)) throw new TypeError("yaw must be a finite number");
        if (patch.position !== undefined) r.position = [...patch.position];
        if (patch.yaw !== undefined) r.yaw = patch.yaw;
      },

      // set one joint's local rotation, a quaternion or [yaw, pitch, roll] in radians, clamped to its limit
      rotate(name, rotation) {
        const i = r.def.joints.findIndex((j) => j.name === name);
        if (i < 0) throw new TypeError(`no joint "${name}"`);

        const q = rotationOf(rotation);
        if (!q) throw new TypeError("a rotation is a quaternion [x, y, z, w] or [yaw, pitch, roll] in radians");

        r.local[i] = clampTurn(q, r.def.joints[i].limit);
      },

      // reach a chain's tip for a world point or a function returning one: { weight = 1, pole? }
      reach(name, target, opts) {
        opts ??= {};

        if (!r.def.chains.some((c) => c.name === name)) throw new TypeError(`no chain "${name}"`);
        if (!point(target) && typeof target !== "function") throw new TypeError("a target is a world point or a function returning one");

        const weight = opts.weight ?? 1;
        if (!(finite(weight) && weight >= 0 && weight <= 1)) throw new TypeError("weight must be from 0 to 1");
        if (opts.pole !== undefined && !point(opts.pole) && typeof opts.pole !== "function") throw new TypeError("a pole is a world point or a function");

        r.goals.set(name, { target: typeof target === "function" ? target : [...target], weight, pole: opts.pole ?? null });
      },

      // let a chain go back to its authored pose -> boolean
      release(name) {
        return r.goals.delete(name);
      },

      // every joint's world position and rotation, posed now -> { [joint]: { position, rotation } }
      pose() {
        forward(r);
        return Object.fromEntries(r.def.joints.map((j, i) => [j.name, { position: [...r.at[i]], rotation: [...r.world[i]] }]));
      },

      // the last solve's parameters -> { view, joints, chains } | null
      params() {
        return r.params ? structuredClone(r.params) : null;
      },

      // take it out of the system
      remove() {
        if (r.removed) return;
        r.removed = true;
        if (records.get(r.def.id) === r) records.delete(r.def.id);
      },
    };
  }

  // add a skeleton from its definition -> handle
  function addSkeleton(def) {
    if (disposed) throw new TypeError("the skeleton system is disposed");

    const d = definitionOf(def);
    if (records.has(d.id)) throw new TypeError(`a skeleton "${d.id}" already exists`);

    const n = d.joints.length;
    const r = { def: d, position: d.position, yaw: d.yaw, local: Array.from({ length: n }, () => [0, 0, 0, 1]), world: new Array(n), at: new Array(n),
      goals: new Map(), chainParams: {}, params: null, removed: false };
    r.handle = handleOf(r);
    records.set(d.id, r);
    forward(r);

    return r.handle;
  }

  // a skeleton's handle by id -> handle | null
  function get(id) {
    return records.get(id)?.handle ?? null;
  }

  // the ids of every skeleton -> [id]
  function skeletons() {
    return [...records.keys()];
  }

  // solve every skeleton for this step
  function tick(ctx, world) {
    if (disposed) return;
    if (!options.camera) camera = world?.camera ?? ctx?.world?.camera ?? camera;

    for (const r of records.values()) { pose(r); solves++; }
  }

  // every skeleton's pose and point targets as plain data -> { skeletons }
  function snapshot() {
    return { skeletons: [...records.values()].map((r) => ({ id: r.def.id, position: [...r.position], yaw: r.yaw, local: r.local.map((q) => [...q]),
      goals: [...r.goals].filter(([, g]) => Array.isArray(g.target)).map(([chain, g]) => ({ chain, target: [...g.target], weight: g.weight,
        pole: Array.isArray(g.pole) ? [...g.pole] : null })) })) };
  }

  // put poses and point targets back on the skeletons still here
  function restore(snap) {
    if (!snap || !Array.isArray(snap.skeletons)) throw new TypeError("restore needs a skeleton snapshot");

    for (const s of snap.skeletons) {
      const r = records.get(s?.id);
      if (!r || !point(s.position) || !finite(s.yaw) || !Array.isArray(s.local) || s.local.length !== r.local.length) continue;

      r.position = [...s.position];
      r.yaw = s.yaw;

      // copied bit for bit, so a restored run poses exactly as the one it came from
      r.local = s.local.map((q) => (Array.isArray(q) && q.length === 4 && q.every(finite) ? [...q] : [0, 0, 0, 1]));
      r.goals = new Map((s.goals ?? []).filter((g) => point(g?.target)).map((g) => [g.chain, { target: [...g.target], weight: g.weight ?? 1, pole: g.pole }]));
      forward(r);
    }
  }

  // counts for inspection -> { skeletons, joints, solves, unreached }
  function stats() {
    let joints = 0, unreached = 0;

    for (const r of records.values()) {
      joints += r.def.joints.length;
      unreached += Object.values(r.params?.chains ?? {}).filter((c) => !c.reached).length;
    }

    return { skeletons: records.size, joints, solves, unreached };
  }

  // drop every skeleton
  function dispose() {
    disposed = true;
    for (const r of records.values()) r.removed = true;
    records.clear();
  }

  const api = {
    id: options.id ?? "skeletn", // kernel system id
    phase: "update",             // update phase
    order: options.order ?? 9,   // after physics moves bodies, before the scene composes
    tick,                        // solve every skeleton
    add: addSkeleton,            // add a skeleton
    get,                         // a skeleton by id
    skeletons,                   // every id
    snapshot,                    // poses as data
    restore,                     // put poses back
    stats,                       // counts
    dispose,                     // drop everything
  };

  return finishApi(api, options.signal, () => disposed, report);

}

defineFactory(createSkeletons, {
  name:    "skeletn",
  tier:    "system",
  summary: "kinematic skeletons posed directly or by ik each fixed step, solved into parameters for the art",
  options: {
    camera: {
      kind: "capability",
      of: "camera",
      doc: "the camera the view parameters are measured from; else the world's"
    },
    directions: {
      kind: "value",
      type: "number",
      default: 8,
      doc: "how many direction sectors a view is cut into"
    },
    iterations: {
      kind: "value",
      type: "number",
      default: 12,
      doc: "the most fabrik passes per chain per solve"
    },
    tolerance: {
      kind: "value",
      type: "number",
      default: 0.0001,
      unit: "m",
      doc: "how close a chain's tip counts as reached"
    },
    id: {
      kind: "value",
      type: "string",
      default: "skeletn",
      doc: "the system id"
    },
    order: {
      kind: "value",
      type: "number",
      default: 9,
      doc: "order within the update phase"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "onReport",
    "tick",
    "add",
    "get",
    "skeletons",
    "snapshot",
    "restore",
    "stats",
    "dispose"
  ],
  values: [
    "id",
    "phase",
    "order",
    "reports",
    "disposed"
  ],
  reports: [
    "target"
  ],
  system: {
    phase: "update",
    order: 9
  }
})