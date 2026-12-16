// collidr is the spatial query service over scene entity boxes and static triangle meshes
// owns ray, box, sphere and triangle tests, bvh mesh colliders, swept sphere and capsule moves, line-of-sight

// CONTRACT: createCollision(options) -> { addMesh, removeCollider, colliders, raycast, raycastAll, sweepSphere,
//   overlapSphere, moveCharacter, moveCapsule, lineOfSight, lastMove, grounded, stats, dispose }

// RETURNS: addMesh({ positions, indices?, matrix?, entity?, tags?, id? }) -> { id, bvh, entity, tags, setMatrix, remove }
// RETURNS: moveCapsule(feet, velocity, delta, { radius, height, stepHeight?, slopeLimit?, snapDistance?, grounded?,
//   filter? }) -> { position, velocity, grounded, groundNormal, stepped, hits }

// INVARIANTS
// operates on sim world (entity.world), not renderWorld
// entities without mesh.bounds are skipped
// skyboxes, collidable === false, and collider "mesh" or "none" entities are skipped as boxes
// mesh colliders ignore visibility (collider-only geometry is invisible) but honour their entity's collidable===false
// raycast returns the nearest hit as { entity, distance, point, normal } or null
// raycastAll returns hits sorted by distance
// sweepSphere reports the earliest swept contact in [0, 1] or null
// moveCharacter never tunnels through a collidable AABB at any speed
// moveCharacter depenetrates before sweeping and slides along contact planes
// moveCharacter mutates only the supplied position and velocity arrays
// grounded is true only when the last contact normal points upward
// lineOfSight is blocked by any collidable surface between the two points
// mesh colliders are baked into world space; setMatrix rebuilds the bvh
// filters receive the collider's entity when it has one, else the collider itself
// moveCapsule takes the feet position and moves at most 0.45 radius per substep, so it never tunnels
// moveCapsule pushes off walkable ground vertically, so standing on a slope never slides
// moveCapsule steps up ledges up to stepHeight while grounded and snaps down within snapDistance unless rising
// moves substep at most 0.45 radius with closest-point depenetration, so nothing tunnels, even through zero-thickness walls
// a contact is ground when its face is within slopeLimit (default 50 degrees) and its point lies under the bottom hemisphere
// ground lifts the capsule straight up onto that point, so slopes never slide and tread edges hold
// steep or edge contacts push sideways only; ceilings stop upward motion
// a ground lift that would push the head into a ceiling is refused, so a capsule never wedges into a low gap
// a contact that can only push straight up is skipped, so it never stops the others resolving
// grounded, a wall triggers a step (rise stepHeight, default 0.35; move; settle), kept only if it gets further
// ledges lower than the radius roll under the hemisphere without a step
// a grounded move not going up snaps down within snapDistance (default 0.2), so stairs and slopes are walked, not hopped
// grounded and lastMove expose the most recent move for callers that cannot use the return value

import { defineFactory, finishApi, vec3Arg } from "../../control/factory.js";
import { buildBVH } from "./bvhtree.js";
import { closestPointTriangle, closestSegmentTriangle, sweepSphereTriangle, triangleNormal } from "./trimath.js";

const TA = [0, 0, 0], TB = [0, 0, 0], TC = [0, 0, 0], SEG = [0, 0, 0], TRI = [0, 0, 0];

// create the collision query service
export function createCollision(options) {

  options ??= {};

  const scene = options.scene;
  if (!scene || typeof scene.all !== "function") throw new TypeError("scene with all() is required");
  const skin = options.skin ?? 1e-4;
  const maxSlides = options.maxSlides ?? 4;
  const colliders = new Map();

  let grounded = false;
  let lastMove = null;
  let nextColliderId = 1;

  // bake a triangle mesh into a static collider -> collider
  function addMesh(desc) {
    const { positions, indices = null, matrix = null, entity = null, tags = [], id } = desc ?? {};
    const colliderId = id ?? "mesh_" + nextColliderId++;
    if (colliders.has(colliderId)) throw new Error("collider already exists: " + colliderId);

    const collider = {
      id: colliderId,
      bvh: buildBVH({ positions, indices, matrix }),
      entity,
      tags: [...tags],

      // rebuild the baked triangles under a new matrix
      setMatrix(next) { collider.bvh = buildBVH({ positions, indices, matrix: next }); },

      // remove this collider from the service
      remove() { colliders.delete(colliderId); },
    };
    colliders.set(colliderId, collider);
    return collider;
  }

  // remove a mesh collider by id or handle -> boolean
  function removeCollider(idOrHandle) {
    return colliders.delete(typeof idOrHandle === "string" ? idOrHandle : idOrHandle?.id);
  }

  // report whether a mesh collider participates under a filter
  function meshUsable(collider, filter) {
    const entity = collider.entity;
    if (entity && entity.collidable === false) return false;
    if (typeof filter === "function" && !filter(entity ?? collider)) return false;
    return true;
  }

  // report whether an entity participates in collision
  function isCollidable(entity, filter) {
    if (!entity || !entity.visible) return false;
    if (entity.collidable === false) return false;
    if (entity.collider === "mesh" || entity.collider === "none") return false;
    if (entity.material?.mode === "skybox") return false;
    if (typeof filter === "function" && !filter(entity)) return false;
    return true;
  }

  // transform a mesh-local AABB into world space using the entity matrix
  function worldAABB(entity) {
    const mesh = entity.mesh;
    if (!mesh || !mesh.bounds) return null;

    const b = mesh.bounds;
    const m = entity.world;
    const min = b.min, max = b.max;
    const cx = (min[0] + max[0]) * 0.5;
    const cy = (min[1] + max[1]) * 0.5;
    const cz = (min[2] + max[2]) * 0.5;
    const ex = (max[0] - min[0]) * 0.5;
    const ey = (max[1] - min[1]) * 0.5;
    const ez = (max[2] - min[2]) * 0.5;
    const wcx = m[0]*cx + m[4]*cy + m[8]*cz + m[12];
    const wcy = m[1]*cx + m[5]*cy + m[9]*cz + m[13];
    const wcz = m[2]*cx + m[6]*cy + m[10]*cz + m[14];
    const wex = Math.abs(m[0])*ex + Math.abs(m[4])*ey + Math.abs(m[8])*ez;
    const wey = Math.abs(m[1])*ex + Math.abs(m[5])*ey + Math.abs(m[9])*ez;
    const wez = Math.abs(m[2])*ex + Math.abs(m[6])*ey + Math.abs(m[10])*ez;

    return { min: [wcx-wex, wcy-wey, wcz-wez], max: [wcx+wex, wcy+wey, wcz+wez] };
  }

  // expand a box by a sphere radius on every axis
  function expandBox(box, radius) {
    return {
      min: [box.min[0]-radius, box.min[1]-radius, box.min[2]-radius],
      max: [box.max[0]+radius, box.max[1]+radius, box.max[2]+radius],
    };
  }

  // slab ray test against an AABB; returns t and the entry normal or null
  function rayAABB(origin, dir, box) {
    // slab test, axis by axis, keeping the entry normal
    let tmin = 0;
    let tmax = Infinity;
    let nx = 0, ny = 0, nz = 0;

    for (let i = 0; i < 3; i++) {
      if (Math.abs(dir[i]) < 1e-9) {
        if (origin[i] < box.min[i] || origin[i] > box.max[i]) return null;
        continue;
      }

      const inv = 1 / dir[i];

      let t1, t2, n;

      if (inv > 0) {
        t1 = (box.min[i] - origin[i]) * inv;
        t2 = (box.max[i] - origin[i]) * inv;
        n = -1;
      } else {
        t1 = (box.max[i] - origin[i]) * inv;
        t2 = (box.min[i] - origin[i]) * inv;
        n = 1;
      }

      if (t1 > tmin) {
        tmin = t1;
        nx = i === 0 ? n : 0;
        ny = i === 1 ? n : 0;
        nz = i === 2 ? n : 0;
      }

      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return null;
    }

    // behind the origin is a miss; starting inside hits at 0
    if (tmax < 0) return null;
    if (tmin === 0) return { distance: 0, normal: [nx, ny, nz] };

    return { distance: tmin, normal: [nx, ny, nz] };
  }

  // test a sphere against an AABB
  function sphereIntersectsAABB(center, radius, box) {
    let sq = 0;

    for (let i = 0; i < 3; i++) {
      const v = Math.max(box.min[i], Math.min(center[i], box.max[i]));
      const d = center[i] - v;
      sq += d * d;
    }

    return sq <= radius * radius;
  }

  // cast one ray and return the nearest hit or null -> hit | null
  function raycast(origin, direction, maxDistance = Infinity, filter) {
    vec3Arg(origin, "origin"); vec3Arg(direction, "direction");

    // unit direction
    const len = Math.hypot(direction[0], direction[1], direction[2]) || 1;
    const nd = [direction[0]/len, direction[1]/len, direction[2]/len];

    // the nearest entity box
    let best = null;
    let bestT = maxDistance;

    for (const entity of scene.all()) {
      if (!isCollidable(entity, filter)) continue;
      const box = worldAABB(entity);

      if (!box) continue;

      const hit = rayAABB(origin, nd, box);

      if (hit && hit.distance >= 0 && hit.distance < bestT) {
        bestT = hit.distance;
        best = {
          entity,
          distance: hit.distance,
          point: [origin[0] + nd[0]*hit.distance, origin[1] + nd[1]*hit.distance, origin[2] + nd[2]*hit.distance],
          normal: hit.normal,
        };
      }
    }

    // then mesh colliders, only nearer than that
    for (const collider of colliders.values()) {
      if (!meshUsable(collider, filter)) continue;
      const hit = collider.bvh.raycast(origin, nd, bestT);

      if (hit && hit.t < bestT) {
        bestT = hit.t;
        best = { entity: collider.entity, collider, triangle: hit.tri, distance: hit.t,
          point: [origin[0] + nd[0]*hit.t, origin[1] + nd[1]*hit.t, origin[2] + nd[2]*hit.t], normal: hit.normal };
      }
    }

    return best;
  }

  // cast one ray and return every hit sorted by distance -> hit[]
  function raycastAll(origin, direction, maxDistance = Infinity, filter) {
    vec3Arg(origin, "origin"); vec3Arg(direction, "direction");

    // unit direction
    const len = Math.hypot(direction[0], direction[1], direction[2]) || 1;
    const nd = [direction[0]/len, direction[1]/len, direction[2]/len];
    const out = [];

    // every entity box and mesh collider hit, nearest first
    for (const entity of scene.all()) {
      if (!isCollidable(entity, filter)) continue;
      const box = worldAABB(entity);

      if (!box) continue;

      const hit = rayAABB(origin, nd, box);

      if (hit && hit.distance >= 0 && hit.distance <= maxDistance) {
        out.push({
          entity,
          distance: hit.distance,
          point: [origin[0] + nd[0]*hit.distance, origin[1] + nd[1]*hit.distance, origin[2] + nd[2]*hit.distance],
          normal: hit.normal,
        });
      }
    }

    for (const collider of colliders.values()) {
      if (!meshUsable(collider, filter)) continue;
      const hit = collider.bvh.raycast(origin, nd, maxDistance);
      if (hit) out.push({ entity: collider.entity, collider, triangle: hit.tri, distance: hit.t,
        point: [origin[0] + nd[0]*hit.t, origin[1] + nd[1]*hit.t, origin[2] + nd[2]*hit.t], normal: hit.normal });
    }

    out.sort((a, b) => a.distance - b.distance);

    return out;
  }

  // return every entity whose expanded AABB overlaps the sphere -> entity[]
  function overlapSphere(center, radius, filter) {
    const out = [];

    for (const entity of scene.all()) {
      if (!isCollidable(entity, filter)) continue;
      const box = worldAABB(entity);
      if (!box) continue;
      if (sphereIntersectsAABB(center, radius, box)) out.push(entity);
    }

    for (const collider of colliders.values()) {
      if (!meshUsable(collider, filter)) continue;
      if (meshNearest(collider, center, radius)) out.push(collider.entity ?? collider);
    }

    return out;
  }

  // nearest triangle contact of a sphere against one mesh collider, or null when apart
  function meshNearest(collider, center, radius) {
    let best = null;

    const min = [center[0] - radius, center[1] - radius, center[2] - radius];
    const max = [center[0] + radius, center[1] + radius, center[2] + radius];
    collider.bvh.queryBox(min, max, (t) => {
      collider.bvh.triangle(t, TA, TB, TC);
      closestPointTriangle(center, TA, TB, TC, TRI);

      const dx = center[0] - TRI[0], dy = center[1] - TRI[1], dz = center[2] - TRI[2];
      const dist = Math.hypot(dx, dy, dz);

      if (dist < radius && (!best || dist < best.distance)) {
        const normal = dist > 1e-9 ? [dx / dist, dy / dist, dz / dist] : triangleNormal(TA, TB, TC, [0, 0, 0]);
        best = { distance: dist, normal, triangle: t };
      }
    });

    return best;
  }

  // sweep a point through an AABB, returning entry time and normal
  function sweepPointAABB(origin, displacement, box) {
    // slab test over the displacement, keeping the entry normal
    let tmin = 0;
    let tmax = 1;
    let nx = 0, ny = 0, nz = 0;

    for (let i = 0; i < 3; i++) {
      const d = displacement[i];

      if (Math.abs(d) < 1e-12) {
        if (origin[i] < box.min[i] || origin[i] > box.max[i]) return null;
        continue;
      }

      const inv = 1 / d;

      let t1, t2, n;

      if (inv > 0) {
        t1 = (box.min[i] - origin[i]) * inv;
        t2 = (box.max[i] - origin[i]) * inv;
        n = -1;
      } else {
        t1 = (box.max[i] - origin[i]) * inv;
        t2 = (box.min[i] - origin[i]) * inv;
        n = 1;
      }

      if (t1 > tmin) {
        tmin = t1;
        nx = i === 0 ? n : 0;
        ny = i === 1 ? n : 0;
        nz = i === 2 ? n : 0;
      }

      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return null;
    }

    // a hit outside the move is a miss
    if (tmax < 0 || tmin > 1) return null;
    if (tmin === 0) return { distance: 0, normal: [nx, ny, nz] };

    return { distance: tmin, normal: [nx, ny, nz] };
  }

  // sweep a sphere through expanded AABBs and return the earliest contact -> contact | null
  function sweepSphere(center, radius, displacement, filter) {
    vec3Arg(center, "center"); vec3Arg(displacement, "displacement");
    let best = null;

    // entity boxes, grown by the radius
    const origin = [center[0], center[1], center[2]];

    for (const entity of scene.all()) {
      if (!isCollidable(entity, filter)) continue;
      const box = worldAABB(entity);

      if (!box) continue;

      const hit = sweepPointAABB(origin, displacement, expandBox(box, radius));

      if (hit && (!best || hit.distance < best.t)) {
        best = {
          entity,
          t: hit.distance,
          point: [origin[0] + displacement[0]*hit.distance, origin[1] + displacement[1]*hit.distance, origin[2] + displacement[2]*hit.distance],
          normal: hit.normal,
        };
      }
    }

    // mesh triangles inside the swept box
    const min = [0, 0, 0], max = [0, 0, 0];

    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(origin[i], origin[i] + displacement[i]) - radius;
      max[i] = Math.max(origin[i], origin[i] + displacement[i]) + radius;
    }

    for (const collider of colliders.values()) {
      if (!meshUsable(collider, filter)) continue;

      collider.bvh.queryBox(min, max, (t) => {
        collider.bvh.triangle(t, TA, TB, TC);
        const hit = sweepSphereTriangle(origin, radius, displacement, TA, TB, TC);

        if (hit && (!best || hit.t < best.t)) {
          best = { entity: collider.entity, collider, triangle: t, t: hit.t,
            point: [origin[0] + displacement[0]*hit.t, origin[1] + displacement[1]*hit.t, origin[2] + displacement[2]*hit.t], normal: hit.normal };
        }
      });
    }

    return best;
  }

  // push the sphere out of every overlapping expanded AABB along the shortest axis
  function depenetrate(position, radius, filter) {
    const contacts = [];

    for (let iter = 0; iter < maxSlides; iter++) {
      let moved = false;

      for (const entity of scene.all()) {
        if (!isCollidable(entity, filter)) continue;

        const box = worldAABB(entity);
        if (!box) continue;

        // inside a grown box: out along the shallowest axis
        const ebox = expandBox(box, radius);
        const inside = position[0] > ebox.min[0] + skin && position[0] < ebox.max[0] - skin &&
                       position[1] > ebox.min[1] + skin && position[1] < ebox.max[1] - skin &&
                       position[2] > ebox.min[2] + skin && position[2] < ebox.max[2] - skin;
        if (!inside) continue;
        const dxMin = position[0] - ebox.min[0];
        const dxMax = ebox.max[0] - position[0];
        const dyMin = position[1] - ebox.min[1];
        const dyMax = ebox.max[1] - position[1];
        const dzMin = position[2] - ebox.min[2];
        const dzMax = ebox.max[2] - position[2];

        let axis = 0;
        let amount = dxMin;
        let dir = -1;

        if (dxMax < amount) { amount = dxMax; dir = 1; }
        if (dyMin < amount) { amount = dyMin; axis = 1; dir = -1; }
        if (dyMax < amount) { amount = dyMax; axis = 1; dir = 1; }
        if (dzMin < amount) { amount = dzMin; axis = 2; dir = -1; }
        if (dzMax < amount) { amount = dzMax; axis = 2; dir = 1; }

        position[axis] += dir * (amount + skin);

        const normal = [0, 0, 0];
        normal[axis] = dir;
        contacts.push({ entity, normal, depth: amount });

        moved = true;

        break;
      }

      // no box: out of the deepest mesh contact
      if (!moved) {
        let deepest = null;

        for (const collider of colliders.values()) {
          if (!meshUsable(collider, filter)) continue;
          const hit = meshNearest(collider, position, radius);
          if (hit && (!deepest || hit.distance < deepest.hit.distance)) deepest = { collider, hit };
        }

        if (deepest) {
          const amount = radius - deepest.hit.distance;
          const n = deepest.hit.normal;
          position[0] += n[0] * (amount + skin);
          position[1] += n[1] * (amount + skin);
          position[2] += n[2] * (amount + skin);
          contacts.push({ entity: deepest.collider.entity, collider: deepest.collider, normal: n, depth: amount });

          moved = true;
        }
      }

      if (!moved) break;
    }

    return contacts;
  }

  // move a sphere with continuous collision and slide response -> move
  function moveCharacter(position, velocity, radius, delta, filter, moveOptions = {}) {
    vec3Arg(position, "position"); if (velocity != null) vec3Arg(velocity, "velocity");

    moveOptions ??= {};

    // this frame's displacement, starting out of any overlap
    const disp = [
      (velocity?.[0] ?? 0) * delta,
      (velocity?.[1] ?? 0) * delta,
      (velocity?.[2] ?? 0) * delta,
    ];
    const hits = depenetrate(position, radius, filter);
    grounded = hits.some((h) => h.normal[1] > 0.5);

    const remaining = [disp[0], disp[1], disp[2]];

    // slide along what it hits, up to maxSlides
    for (let slide = 0; slide < maxSlides; slide++) {
      const length = Math.hypot(remaining[0], remaining[1], remaining[2]);
      if (length < 1e-9) break;

      const hit = sweepSphere(position, radius, remaining, filter);

      if (!hit) {
        position[0] += remaining[0];
        position[1] += remaining[1];
        position[2] += remaining[2];
        remaining[0] = 0; remaining[1] = 0; remaining[2] = 0;
        break;
      }

      // move up to the hit, then slide the rest along its normal
      const t = Math.max(0, hit.t);
      const travel = Math.max(0, t - skin / length);
      position[0] += remaining[0] * travel;
      position[1] += remaining[1] * travel;
      position[2] += remaining[2] * travel;

      const left = [
        remaining[0] * (1 - t),
        remaining[1] * (1 - t),
        remaining[2] * (1 - t),
      ];
      const n = hit.normal;
      const dot = left[0]*n[0] + left[1]*n[1] + left[2]*n[2];

      if (dot < 0) {
        left[0] -= n[0] * dot;
        left[1] -= n[1] * dot;
        left[2] -= n[2] * dot;
      }

      position[0] += n[0] * skin;
      position[1] += n[1] * skin;
      position[2] += n[2] * skin;

      if (velocity) {
        const vdot = velocity[0]*n[0] + velocity[1]*n[1] + velocity[2]*n[2];
        if (vdot < 0) {
          velocity[0] -= n[0] * vdot;
          velocity[1] -= n[1] * vdot;
          velocity[2] -= n[2] * vdot;
        }
      }

      if (n[1] > 0.5) grounded = true;

      hits.push({ entity: hit.entity, normal: n, t });

      remaining[0] = left[0];
      remaining[1] = left[1];
      remaining[2] = left[2];
    }

    // the move, kept for stats
    lastMove = {
      position,
      grounded,
      hits,
      hit: hits.length > 0 ? hits[0] : null,
      velocity: velocity ?? null,
    };

    return lastMove;
  }

  // the 12 triangles of a world box, as flat corner triples
  function boxTriangles(box) {
    const [x0, y0, z0] = box.min, [x1, y1, z1] = box.max;
    const v = [[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0],[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]];
    const f = [[0,1,2],[0,2,3],[4,6,5],[4,7,6],[0,4,5],[0,5,1],[3,2,6],[3,6,7],[0,3,7],[0,7,4],[1,5,6],[1,6,2]];
    return f.map(([a, b, c]) => [v[a], v[b], v[c]]);
  }

  // every penetrating contact of a capsule standing at feet, as { normal, face, point, depth, entity, collider }
  function capsuleContacts(feet, radius, height, filter) {
    const p = [feet[0], feet[1] + radius, feet[2]];
    const q = [feet[0], feet[1] + Math.max(radius, height - radius), feet[2]];
    const margin = skin * 4;
    const min = [feet[0] - radius - margin, feet[1] - margin, feet[2] - radius - margin];
    const max = [feet[0] + radius + margin, feet[1] + height + margin, feet[2] + radius + margin];
    const mid = [feet[0], feet[1] + height * 0.5, feet[2]];
    const out = [];

    // test one triangle and record a contact when it cuts into the capsule
    const test = (a, b, c, entity, collider) => {
      const sq = closestSegmentTriangle(p, q, a, b, c, SEG, TRI);
      if (sq >= radius * radius) return;

      const dist = Math.sqrt(sq);
      const face = triangleNormal(a, b, c, [0, 0, 0]);

      let normal;

      if (dist > 1e-7) normal = [(SEG[0] - TRI[0]) / dist, (SEG[1] - TRI[1]) / dist, (SEG[2] - TRI[2]) / dist];
      else {
        normal = [face[0], face[1], face[2]];
        if ((mid[0] - a[0]) * normal[0] + (mid[1] - a[1]) * normal[1]
          + (mid[2] - a[2]) * normal[2] < 0) { normal[0] = -normal[0]; normal[1] = -normal[1]; normal[2] = -normal[2]; }
      }
      if (face[0] * normal[0] + face[1] * normal[1] + face[2] * normal[2] < 0) { face[0] = -face[0]; face[1] = -face[1]; face[2] = -face[2]; }

      out.push({ normal, face, point: [TRI[0], TRI[1], TRI[2]], depth: radius - dist, entity, collider });
    };

    for (const entity of scene.all()) {
      if (!isCollidable(entity, filter)) continue;
      const box = worldAABB(entity);
      if (!box) continue;
      if (box.min[0] > max[0] || box.max[0] < min[0] || box.min[1] > max[1] || box.max[1] < min[1] || box.min[2] > max[2] || box.max[2] < min[2]) continue;
      for (const [a, b, c] of boxTriangles(box)) test(a, b, c, entity, null);
    }

    for (const collider of colliders.values()) {
      if (!meshUsable(collider, filter)) continue;
      collider.bvh.queryBox(min, max, (t) => {
        collider.bvh.triangle(t, TA, TB, TC);
        test(TA, TB, TC, collider.entity, collider);
      });
    }

    return out;
  }

  // whether a contact is walkable ground under the bottom hemisphere
  function isGround(contact, feet, shape) {
    return contact.face[1] >= shape.walkable && contact.point[1] <= feet[1] + shape.radius + 1e-6;
  }

  // how far feet must rise so the bottom hemisphere rests on a ground contact's point
  function groundLift(contact, feet, radius) {
    const h = Math.hypot(contact.point[0] - feet[0], contact.point[2] - feet[2]);
    if (h >= radius) return 0;
    return Math.max(0, contact.point[1] + Math.sqrt(radius * radius - h * h) - radius - feet[1]);
  }

  // move a capsule's feet out of everything it overlaps, clipping velocity; reports what it touched
  function resolveCapsule(feet, velocity, shape, hits) {
    let wall = false, ground = null;

    for (let iter = 0; iter < 8; iter++) {
      const contacts = capsuleContacts(feet, shape.radius, shape.height, shape.filter);

      // the deepest ground lift and the deepest side push
      let lift = 0, under = null, side = null;

      for (const c of contacts) {
        if (c.depth <= skin * 0.5) continue;
        const up = isGround(c, feet, shape) ? groundLift(c, feet, shape.radius) : 0;
        if (up > skin * 0.5) { if (up > lift) { lift = up; under = c; } }
        else if (pushesSideways(c) && (!side || c.depth > side.depth)) side = c;
      }

      // a lift that would push the head into something above is no ledge: push off it sideways instead
      if (under && headBlocked([feet[0], feet[1] + lift + skin, feet[2]], shape)) {
        if (pushesSideways(under) && (!side || under.depth > side.depth)) side = under;
        under = null;
      }

      // ground: lift onto it
      if (under) {
        feet[1] += lift + skin;
        if (velocity && velocity[1] < 0) velocity[1] = 0;
        if (!ground || under.face[1] > ground[1]) ground = under.face;
        hits.push({ entity: under.entity, collider: under.collider, normal: under.face, depth: lift });
        continue;
      }

      if (!side) break;

      // a side: push off it, and stop velocity into it
      let n = side.normal;
      let amount = side.depth + skin;

      if (n[1] > 0) {
        // steep or edge contacts push sideways only, so they never lift the capsule
        const h = Math.hypot(n[0], n[2]);
        amount = side.depth / h + skin;
        n = [n[0] / h, 0, n[2] / h];
      }

      feet[0] += n[0] * amount;
      feet[1] += n[1] * amount;
      feet[2] += n[2] * amount;

      if (velocity) {
        const vn = velocity[0] * n[0] + velocity[1] * n[1] + velocity[2] * n[2];
        if (vn < 0) { velocity[0] -= n[0] * vn; velocity[1] -= n[1] * vn; velocity[2] -= n[2] * vn; }
      }

      if (n[1] > -0.3) wall = true;

      hits.push({ entity: side.entity, collider: side.collider, normal: n, depth: side.depth });
    }

    return { wall, ground };
  }

  // whether a contact can be resolved by the push it gets: anything but an upward normal with no sideways part
  function pushesSideways(c) {
    return !(c.normal[1] > 0 && Math.hypot(c.normal[0], c.normal[2]) < 1e-3);
  }

  // whether a capsule at feet presses into a downward-facing surface
  function headBlocked(feet, shape) {
    return capsuleContacts(feet, shape.radius, shape.height, shape.filter).some((c) => c.depth > skin && c.face[1] < -0.3);
  }

  // whether a capsule at feet overlaps anything beyond the skin
  function capsuleBlocked(feet, shape) {
    return capsuleContacts(feet, shape.radius, shape.height, shape.filter).some((c) => c.depth > skin * 2);
  }

  // probe straight down up to distance for walkable ground; resting feet height and normal, or null
  function probeGround(feet, distance, shape) {
    // probe down in steps shorter than the radius
    const step = shape.radius * 0.45;
    const count = Math.max(1, Math.ceil(distance / step));
    const test = [feet[0], feet[1], feet[2]];

    for (let i = 1; i <= count; i++) {
      test[1] = feet[1] - (distance * i) / count;

      const contacts = capsuleContacts(test, shape.radius, shape.height, shape.filter).filter((c) => c.depth > skin * 0.5);
      if (contacts.length === 0) continue;

      // the highest ground among the contacts
      let lift = 0, normal = null;

      for (const c of contacts) {
        if (!isGround(c, test, shape)) continue;
        const up = groundLift(c, test, shape.radius);
        if (!normal || up > lift) { lift = up; normal = c.face; }
      }

      if (!normal) return null;

      return { y: test[1] + lift + skin, normal };
    }

    return null;
  }

  // try to climb a ledge: rise, move, settle; the new feet or null
  function tryStep(start, horizontal, shape) {
    const up = [start[0], start[1] + shape.stepHeight + skin, start[2]];
    if (capsuleBlocked(up, shape)) return null;

    const ahead = [up[0] + horizontal[0], up[1], up[2] + horizontal[2]];
    if (capsuleBlocked(ahead, shape)) return null;

    const land = probeGround(ahead, shape.stepHeight + skin * 2, shape);
    if (!land) return null;

    return [ahead[0], land.y, ahead[2]];
  }

  // move a capsule by velocity * delta with substeps, slope limit, step-up and ground snap -> move
  function moveCapsule(feet, velocity, delta, moveOptions = {}) {
    vec3Arg(feet, "feet"); vec3Arg(velocity, "velocity");

    moveOptions ??= {};

    // the capsule's shape
    const radius = moveOptions.radius ?? 0.3;
    const height = Math.max(radius * 2, moveOptions.height ?? 1.8);
    const shape = {
      radius,
      height,
      filter: moveOptions.filter,
      stepHeight: moveOptions.stepHeight ?? 0.35,
      walkable: Math.cos(((moveOptions.slopeLimit ?? 50) * Math.PI) / 180),
    };
    const snapDistance = moveOptions.snapDistance ?? 0.2;
    const hits = [];

    // ground state, starting out of any overlap
    let onGround = !!moveOptions.grounded;
    let groundNormal = null;
    let stepped = false;

    const start = resolveCapsule(feet, velocity, shape, hits);

    if (start.ground) { onGround = true; groundNormal = start.ground; }

    // substeps short enough not to tunnel
    const speed = Math.hypot(velocity[0], velocity[1], velocity[2]) * delta;
    const steps = Math.min(256, Math.max(1, Math.ceil(speed / (radius * 0.45))));
    const dt = delta / steps;

    for (let i = 0; i < steps; i++) {
      const prev = [feet[0], feet[1], feet[2]];
      const before = [velocity[0], velocity[1], velocity[2]];
      const move = [velocity[0] * dt, velocity[1] * dt, velocity[2] * dt];
      feet[0] += move[0]; feet[1] += move[1]; feet[2] += move[2];

      const touched = resolveCapsule(feet, velocity, shape, hits);

      if (touched.ground) { onGround = true; groundNormal = touched.ground; }

      // blocked on the ground: try stepping up
      const horizontal = [move[0], 0, move[2]];
      const hlen = Math.hypot(horizontal[0], horizontal[2]);

      if (touched.wall && onGround && shape.stepHeight > 0 && hlen > 1e-9 && before[1] <= 1e-6) {
        const landed = tryStep(prev, horizontal, shape);
        if (landed) {
          const progress = ((landed[0] - prev[0]) * horizontal[0] + (landed[2] - prev[2]) * horizontal[2]) / hlen;
          const blocked = ((feet[0] - prev[0]) * horizontal[0] + (feet[2] - prev[2]) * horizontal[2]) / hlen;

          if (progress > blocked + 1e-6) {
            feet[0] = landed[0]; feet[1] = landed[1]; feet[2] = landed[2];
            velocity[0] = before[0]; velocity[2] = before[2];
            if (velocity[1] < 0) velocity[1] = 0;
            stepped = true;
          }
        }
      }
    }

    // snap to the ground when moving down or level
    let isGrounded = false;

    if (velocity[1] <= 1e-6) {
      const land = probeGround(feet, onGround ? snapDistance : skin * 4 + 0.02, shape);
      if (land) {
        feet[1] = land.y;
        if (velocity[1] < 0) velocity[1] = 0;
        isGrounded = true;
        groundNormal = land.normal;
      }
    }

    grounded = isGrounded;
    lastMove = { position: feet, velocity, grounded: isGrounded, groundNormal: isGrounded ? groundNormal : null, stepped, hits, hit: hits[0] ?? null };

    return lastMove;
  }

  // report whether a straight line between two points is unobstructed -> boolean
  function lineOfSight(from, to, filter) {
    vec3Arg(from, "from"); vec3Arg(to, "to");

    const dx = to[0] - from[0];
    const dy = to[1] - from[1];
    const dz = to[2] - from[2];
    const distance = Math.hypot(dx, dy, dz);
    if (distance < 1e-9) return true;

    const hit = raycast(from, [dx, dy, dz], distance, filter);

    return !hit || hit.distance >= distance - 1e-4;
  }

  const api = {
    addMesh,                                             // add a static triangle mesh collider
    removeCollider,                                      // remove a mesh collider
    get colliders() { return [...colliders.values()]; }, // live mesh colliders
    raycast,                                             // nearest ray hit
    raycastAll,                                          // every ray hit, sorted
    sweepSphere,                                         // earliest swept sphere contact
    overlapSphere,                                       // entities overlapping a sphere
    moveCharacter,                                       // continuous slide movement
    moveCapsule,                                         // capsule character move with steps, slopes and snap
    lineOfSight,                                         // unobstructed straight line test
    get grounded() { return grounded; },                 // last movement ground state
    get lastMove() { return lastMove; },                 // last movement detail
    dispose: () => colliders.clear(),                    // drop every mesh collider

    stats: () => ({
      grounded,
      hits: lastMove?.hits?.length ?? 0,
      colliders: colliders.size,
      triangles: [...colliders.values()].reduce((n, c) => n + c.bvh.count, 0)
    }),                                                  // last movement readout and mesh load
  };

  return finishApi(api, options.signal);

}

defineFactory(createCollision, {
  name:    "collidr",
  tier:    "service",
  summary: "spatial queries, mesh colliders and continuous character movement over scene entities",
  options: {
    scene: {
      kind: "capability",
      of: "scene",
      doc: "entities to test against"
    },
    skin: {
      kind: "value",
      type: "number",
      doc: "contact offset",
      default: 0.0001
    },
    maxSlides: {
      kind: "value",
      type: "number",
      doc: "slide passes per move",
      default: 4
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "addMesh",
    "removeCollider",
    "raycast",
    "raycastAll",
    "sweepSphere",
    "overlapSphere",
    "moveCharacter",
    "moveCapsule",
    "lineOfSight",
    "dispose",
    "stats"
  ],
  values: [
    "colliders",
    "grounded",
    "lastMove",
    "disposed"
  ]
});