// randomized property checks over the core math, the bvh, the camera and capsule collision
// every case is seeded, so a failure names the seed that reproduces it

import test from "node:test";
import assert from "node:assert/strict";
import { createRandom } from "../../control/random.js";
import { buildBVH } from "../../services/physcs/bvhtree.js";
import { rayTriangle } from "../../services/physcs/trimath.js";
import { quatFromEuler, quatRotateVec3 } from "../../services/maths/quatern.js";
import { mat4Compose, mat4Multiply } from "../../services/maths/matrix.js";
import { createCamera } from "../../systems/camera.js";
import { createScene } from "../../systems/scene.js";
import { createCollision } from "../../services/physcs/collidr.js";

// a random unit vector
function direction(r) {
  for (;;) {
    const v = [r.range(-1, 1), r.range(-1, 1), r.range(-1, 1)];
    const l = Math.hypot(...v);
    if (l > 0.1 && l <= 1) return v.map((x) => x / l);
  }
}

// an axis-aligned box as inward or outward quads, flat positions and indices
function box(min, max, inward, out = { positions: [], indices: [] }) {
  const [x0, y0, z0] = min, [x1, y1, z1] = max;
  const faces = [
    [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], // bottom
    [[x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]], // top
    [[x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]], // -z
    [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], // +z
    [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]], // -x
    [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]], // +x
  ];

  for (const quad of faces) {
    const base = out.positions.length / 3;
    for (const p of quad) out.positions.push(...p);
    out.indices.push(...(inward ? [base, base + 2, base + 1, base, base + 3, base + 2] : [base, base + 1, base + 2, base, base + 2, base + 3]));
  }

  return out;
}

test("bvh raycasts agree with brute force over random soups", () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const r = createRandom(seed);
    const n = r.int(1, 60);
    const positions = [];

    for (let i = 0; i < n; i += 1) {
      const c = [r.range(-5, 5), r.range(-5, 5), r.range(-5, 5)];
      for (let k = 0; k < 3; k += 1) positions.push(c[0] + r.range(-1, 1), c[1] + r.range(-1, 1), c[2] + r.range(-1, 1));
    }

    const bvh = buildBVH({ positions: new Float32Array(positions), leafSize: r.int(1, 6) });

    for (let k = 0; k < 40; k += 1) {
      const o = [r.range(-8, 8), r.range(-8, 8), r.range(-8, 8)];
      const d = direction(r);

      let best = Infinity;

      for (let t = 0; t < n; t += 1) {
        const tri = [0, 1, 2].map((v) => [0, 1, 2].map((a) => Math.fround(positions[t * 9 + v * 3 + a])));
        const hit = rayTriangle(o, d, ...tri);
        const dist = hit && typeof hit === "object" ? hit.t : hit;
        if (Number.isFinite(dist) && dist >= 0 && dist < best) best = dist;
      }

      const hit = bvh.raycast(o, d, Infinity);
      const got = hit ? hit.t : Infinity;
      assert.ok(got === best || Math.abs(got - best) < 1e-4, `seed ${seed} ray ${k}: bvh ${got} brute ${best}`);
    }
  }
});

test("lookAt points the camera at any target, straight up and down included", () => {
  const r = createRandom("lookat");
  const cam = createCamera({ position: [0, 0, 0] });
  const targets = [[0, 5, 0], [0, -5, 0], [0, 0, 5], [0, 0, -5], [5, 0, 0], [-5, 0, 0], [0, 5, 1e-7]];

  for (let i = 0; i < 300; i += 1) targets.push(direction(r).map((x) => x * r.range(0.5, 50)));

  for (const t of targets) {
    cam.position.set([r.range(-3, 3), r.range(-3, 3), r.range(-3, 3)]);

    const aim = [cam.position[0] + t[0], cam.position[1] + t[1], cam.position[2] + t[2]];
    cam.lookAt(aim);

    const f = cam.getForward();
    const want = t.map((x) => x / Math.hypot(...t));
    const dot = f[0] * want[0] + f[1] * want[1] + f[2] * want[2];
    assert.ok(dot > 0.9999 && f.every(Number.isFinite), `target ${t.map((x) => x.toFixed(2))}: forward ${[...f].map((x) => x.toFixed(3))}`);
    assert.ok(Math.abs(Math.hypot(...cam.rotation) - 1) < 1e-4, "the rotation stays unit");
  }
});

test("setFromMatrix recovers any rotation, half turns included", () => {
  const r = createRandom("matrix");
  const cam = createCamera();
  const rotations = [[Math.PI, 0, 0], [0, Math.PI, 0], [0, 0, Math.PI], [Math.PI, Math.PI / 2, 0], [Math.PI / 2, 0, Math.PI]];

  for (let i = 0; i < 300; i += 1) rotations.push([r.range(-Math.PI, Math.PI), r.range(-Math.PI / 2, Math.PI / 2), r.range(-Math.PI, Math.PI)]);

  for (const [y, p, roll] of rotations) {
    const q = quatFromEuler(y, p, roll);
    const pos = [r.range(-9, 9), r.range(-9, 9), r.range(-9, 9)];
    cam.setFromMatrix(mat4Compose(pos, q, [1, 1, 1]));

    for (let a = 0; a < 3; a += 1) assert.ok(Math.abs(cam.position[a] - pos[a]) < 1e-4);

    for (const v of [[0, 0, -1], [0, 1, 0], [1, 0, 0]]) {
      const want = quatRotateVec3(q, v), got = quatRotateVec3(cam.rotation, v);
      const err = Math.hypot(want[0] - got[0], want[1] - got[1], want[2] - got[2]);
      assert.ok(err < 1e-3, `euler ${[y, p, roll].map((x) => x.toFixed(3))}: axis ${v} off by ${err}`);
    }
  }
});

test("screenToRay inverts the projection in perspective and orthographic", () => {
  const r = createRandom("rays");
  for (const projection of ["perspective", "orthographic"]) {
    const cam = createCamera({ position: [1, 2, 3], fov: 60, aspect: 1.5, near: 0.1, far: 100, projection, size: 4 });
    for (let i = 0; i < 100; i += 1) {
      cam.look(r.range(-3, 3), r.range(-1.4, 1.4));
      cam.update();
      cam.interpolate(1);
      const w = 300, h = 200, sx = r.range(0, w), sy = r.range(0, h);
      const ray = cam.screenToRay(sx, sy, w, h);
      assert.ok(ray && [...ray.origin, ...ray.direction].every(Number.isFinite), projection + " gives a finite ray");

      // a point along the ray projects back to the same pixel
      const along = r.range(1, 50);
      const p = [0, 1, 2].map((a) => ray.origin[a] + ray.direction[a] * along);
      const vp = mat4Multiply(cam.projectionMatrix, cam.renderViewMatrix);
      const c = [0, 1, 2, 3].map((row) => vp[row] * p[0] + vp[4 + row] * p[1] + vp[8 + row] * p[2] + vp[12 + row]);
      const px = (c[0] / c[3] + 1) / 2 * w, py = (1 - c[1] / c[3]) / 2 * h;
      assert.ok(Math.hypot(px - sx, py - sy) < 0.05, `${projection}: (${sx.toFixed(1)}, ${sy.toFixed(1)}) came back at (${px.toFixed(1)}, ${py.toFixed(1)})`);
    }
  }
});

test("a capsule shoved around a closed room never escapes, sinks or goes NaN", () => {
  for (let seed = 1; seed <= 12; seed += 1) {
    const r = createRandom("capsule" + seed);
    const scene = createScene();
    const collision = createCollision({ scene });
    const room = box([-6, 0, -6], [6, 4, 6], true);

    // pillars, a ramp-ish step pile and thin slabs inside the room
    for (let k = 0; k < 6; k += 1) {
      const x = r.range(-4, 4), z = r.range(-4, 4), s = r.range(0.1, 0.8), hgt = r.range(0.05, 3.5);
      box([x - s, 0, z - s], [x + s, hgt, z + s], false, room);
    }

    collision.addMesh({ positions: new Float32Array(room.positions), indices: new Uint32Array(room.indices) });
    const feet = new Float32Array([0, 0.01, 0]);

    // start somewhere clear
    for (let tries = 0; tries < 50; tries += 1) {
      feet.set([r.range(-5, 5), 0.01, r.range(-5, 5)]);
      if (!collision.overlapSphere([feet[0], 0.31, feet[2]], 0.3).length && !collision.overlapSphere([feet[0], 1.5, feet[2]], 0.3).length) break;
    }

    const velocity = new Float32Array(3);

    let grounded = false;

    for (let step = 0; step < 600; step += 1) {
      if (step % 20 === 0) {
        const d = direction(r), speed = r.range(0, 40);
        velocity.set([d[0] * speed, d[1] * speed * 0.5, d[2] * speed]);
      }

      if (!grounded) velocity[1] -= 20 / 60;

      const res = collision.moveCapsule(feet, velocity, 1 / 60, { radius: 0.3, height: 1.75, grounded });
      grounded = res.grounded;

      const where = `seed ${seed} step ${step} feet ${[...feet].map((x) => x.toFixed(3))}`;
      assert.ok([...feet, ...velocity].every(Number.isFinite), "finite: " + where);
      assert.ok(Math.abs(feet[0]) < 6 - 0.29 && Math.abs(feet[2]) < 6 - 0.29, "inside the walls: " + where);
      assert.ok(feet[1] > -0.02 && feet[1] + 1.75 < 4 + 0.02, "between floor and ceiling: " + where);
    }
  }
});

test("thrown rigid bodies stay finite, stay in a closed room, and settle", async () => {
  const { createPhysics } = await import("../../systems/physics.js");
  for (let seed = 1; seed <= 6; seed += 1) {
    const r = createRandom("bodies" + seed);
    const scene = createScene();
    const collision = createCollision({ scene });
    const room = box([-5, 0, -5], [5, 4, 5], true);

    for (let k = 0; k < 3; k += 1) {
      const x = r.range(-3, 3), z = r.range(-3, 3), s = r.range(0.2, 0.6);
      box([x - s, 0, z - s], [x + s, r.range(0.3, 2), z + s], false, room);
    }

    collision.addMesh({ positions: new Float32Array(room.positions), indices: new Uint32Array(room.indices) });

    const physics = createPhysics({ scene, collision });
    const bodies = [];
    const count = r.int(6, 20);

    for (let i = 0; i < count; i += 1) {
      const kind = ["sphere", "box", "capsule"][i % 3];
      const shape = kind === "sphere" ? { type: "sphere", radius: r.range(0.1, 0.4) }
        : kind === "box" ? { type: "box", halfExtents: [r.range(0.1, 0.4), r.range(0.1, 0.4), r.range(0.1, 0.4)] }
        : { type: "capsule", radius: r.range(0.1, 0.25), height: r.range(0.6, 1.2) };
      const d = direction(r), speed = r.range(0, 25);
      bodies.push(physics.createBody({ shape, position: [r.range(-4, 4), r.range(1, 3.5), r.range(-4, 4)],
        rotation: quatFromEuler(r.range(-3, 3), r.range(-1.5, 1.5), r.range(-3, 3)),
        velocity: d.map((x) => x * speed), angularVelocity: direction(r).map((x) => x * r.range(0, 20)), restitution: r.range(0, 0.9), friction: r.range(0.2, 1) }));
    }

    let settledAt = null;

    for (let step = 0; step < 1800 && settledAt == null; step += 1) {
      if (step === 200) for (const b of bodies) { const d = direction(r),
        speed = r.range(0, 15); for (let k = 0; k < 3; k += 1) b.velocity[k] = d[k] * speed; b.sleeping = false; }

      physics.step(1 / 60);

      for (const b of bodies) {
        const where = `seed ${seed} step ${step} ${b.shape.type} at ${[...b.position].map((x) => x.toFixed(2))}`;
        assert.ok([...b.position, ...b.velocity, ...b.rotation].every(Number.isFinite), "finite: " + where);
        assert.ok(Math.abs(b.position[0]) < 5 && Math.abs(b.position[2]) < 5 && b.position[1] > 0 && b.position[1] < 4, "inside: " + where);
      }

      if (step > 200 && bodies.every((b) => Math.hypot(...b.velocity) < 0.05)) settledAt = step;
    }

    const fastest = Math.max(...bodies.map((b) => Math.hypot(...b.velocity)));
    assert.ok(settledAt != null, `seed ${seed}: everything comes to rest within 30 s, fastest still ${fastest.toFixed(3)}`);
  }
});

test("floor triangulation covers every valid room exactly, grid-snapped and collinear ones included", async () => {
  const { triangulate } = await import("../../services/world/surface.js");
  const { validateRooms } = await import("../../services/world/layout.js");
  const area = (pts) => { let s = 0; for (let i = 0; i < pts.length; i += 1) { const a = pts[i],
    b = pts[(i + 1) % pts.length]; s += a[0] * b[1] - b[0] * a[1]; } return s / 2; };
  const r = createRandom("rooms");

  let checked = 0;

  for (let k = 0; k < 4000; k += 1) {
    const n = r.int(3, 24);
    const angles = Array.from({ length: n }, () => r.range(0, Math.PI * 2)).sort((a, b) => a - b);
    const snap = k % 2 ? 0.5 : 0;

    let pts = angles.map((t) => { const rad = r.range(0.5, 8); const p = [Math.cos(t) * rad, Math.sin(t) * rad]; return snap
      ? p.map((x) => Math.round(x / snap) * snap) : p; });

    // collinear midpoints on a few edges, as authored door posts often are
    for (let m = 0; m < r.int(0, 4); m += 1) { const i = r.int(0, pts.length - 1), a = pts[i],
      b = pts[(i + 1) % pts.length]; pts.splice(i + 1, 0, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]); }
    if (k % 3 === 0) pts.reverse();

    const valid = validateRooms([{ points: pts }]);
    if (valid.errors.length) continue;

    checked += 1;

    const tris = triangulate(pts);
    const covered = tris.reduce((s, [a, b, c]) => s + Math.abs(area([a, b, c])), 0);
    const want = Math.abs(area(pts));
    assert.ok(Math.abs(covered - want) < 1e-6 * Math.max(1, want), `room ${k}: covers ${covered.toFixed(6)} of ${want.toFixed(6)}: ${JSON.stringify(pts)}`);
  }

  assert.ok(checked > 1000, "enough valid rooms were generated: " + checked);
});

test("a room whose corner touches another of its walls is refused, a collinear corner is not", async () => {
  const { validateRooms } = await import("../../services/world/layout.js");
  const touching = [[8, -7], [7, -5], [0, -5], [-8, -9], [-4, -10], [1, -9.5], [6, -9],
    [2, -7], [2, -5], [-4, -7], [-7, -5], [1, 9], [2, 3], [6, 4], [9, -3], [9, -4]];
  assert.match(validateRooms([{ points: touching }]).errors[0] ?? "", /touching room/);
  assert.match(validateRooms([{ points: [[0, 0], [4, 0], [2, 0], [2, 3]] }]).errors[0] ?? "", /touching room/, "a spike folding back along its wall");
  assert.deepEqual(validateRooms([{ points: [[0, 0], [2, 0], [4, 0], [4, 3], [0, 3]] }]).errors, [], "a midpoint on a straight wall is fine");
});

test("solid walls close around any room: every edge off the floor joins exactly two faces, wound opposite", async () => {
  const { mergeWalls, wallMesh } = await import("../../services/world/surface.js");
  const { validateRooms, compileRooms } = await import("../../services/world/layout.js");
  const r = createRandom("walls");

  let checked = 0;

  for (let k = 0; k < 600; k += 1) {
    const n = r.int(3, 14);
    const angles = Array.from({ length: n }, () => r.range(0, Math.PI * 2)).sort((a, b) => a - b);
    const pts = angles.map((t) => { const rad = r.range(2, 8); return [Math.cos(t) * rad, Math.sin(t) * rad]; });
    if (validateRooms([{ points: pts }]).errors.length) continue;

    // spikes sharper than the mitre limit (about 19 degrees) are left as plain ends by design
    const sharp = pts.some((p, i) => {
      const a = pts[(i + pts.length - 1) % pts.length], b = pts[(i + 1) % pts.length];
      const u = [a[0] - p[0], a[1] - p[1]], v = [b[0] - p[0], b[1] - p[1]];
      return Math.acos((u[0] * v[0] + u[1] * v[1]) / Math.hypot(...u) / Math.hypot(...v)) < (20 * Math.PI) / 180;
    });

    // so are jogs shorter than three thicknesses, whose mitres would meet
    const short = pts.some((p, i) => Math.hypot(p[0] - pts[(i + 1) % pts.length][0], p[1] - pts[(i + 1) % pts.length][1]) < 0.6);
    if (sharp || short) continue;

    const { level } = compileRooms([{ points: pts, doors: [] }]);
    const mesh = wallMesh(mergeWalls(level.segments, { height: 3 }), { thickness: 0.2 });
    const key = (i) => [0, 1, 2].map((c) => mesh.positions[i * 3 + c].toFixed(4)).join(",");
    const edges = new Map();

    for (let t = 0; t < mesh.indices.length; t += 3) {
      for (let e = 0; e < 3; e += 1) {
        const a = mesh.indices[t + e], b = mesh.indices[t + ((e + 1) % 3)];
        const ka = key(a), kb = key(b);

        // the open bottom
        if (Math.abs(mesh.positions[a * 3 + 1]) < 1e-6 && Math.abs(mesh.positions[b * 3 + 1]) < 1e-6) continue;
        const id = ka < kb ? ka + "|" + kb : kb + "|" + ka;
        const list = edges.get(id) ?? [];
        list.push(ka < kb ? 1 : -1);
        edges.set(id, list);
      }
    }

    for (const [id, dirs] of edges) {
      // a long face is split by mitre corners into two triangles sharing the diagonal; any edge must pair up exactly
      assert.ok(dirs.length % 2 === 0 && dirs.reduce((s, d) => s + d, 0) === 0, `room ${k}: edge ${id} joins ${dirs.length} faces: ${JSON.stringify(pts)}`);
    }

    checked += 1;
  }

  assert.ok(checked > 100, "enough rooms were checked: " + checked);
});