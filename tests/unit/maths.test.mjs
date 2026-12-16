import test from "node:test";
import assert from "node:assert/strict";
import { quatFromEuler, quatRotateVec3, quatSlerp } from "../../services/maths/quatern.js";
import { mat4LookAt, mat4Perspective, mat4Translation, mat4RotateY, mat4RotateX, mat4Multiply, mat4Invert
} from "../../services/maths/matrix.js";
import { vec3Add, vec3Sub, vec3Normalize, vec3Lerp, vec3Cross, vec3Reflect, vec3Refract } from "../../services/maths/vector.js";

test("quatFromEuler yaw rotates around Y", () => {
  const q = quatFromEuler(Math.PI / 2, 0, 0);
  const v = quatRotateVec3(q, [0, 0, -1]);

  // yaw 90 deg should turn forward into +X or -X depending convention; just check it moved
  assert.ok(Math.abs(v[0]) > 0.9);
  assert.ok(Math.abs(v[2]) < 1e-6);
});

test("quatFromEuler pitch rotates around X", () => {
  const q = quatFromEuler(0, Math.PI / 2, 0);
  const v = quatRotateVec3(q, [0, 0, -1]);
  assert.ok(Math.abs(v[1]) > 0.9);
  assert.ok(Math.abs(v[2]) < 1e-6);
});

test("quatFromEuler zero roll with yaw and pitch", () => {
  const q = quatFromEuler(Math.PI / 4, Math.PI / 6, 0);
  const len = Math.sqrt(q[0]**2 + q[1]**2 + q[2]**2 + q[3]**2);
  assert.ok(Math.abs(len - 1) < 1e-6);
});

test("quatRotateVec3 cardinal rotations", () => {
  const qy = quatFromEuler(Math.PI / 2, 0, 0);
  const vx = quatRotateVec3(qy, [0, 0, -1]);
  assert.ok(Math.abs(vx[0]) > 0.9);

  const qx = quatFromEuler(0, Math.PI / 2, 0);
  const vy = quatRotateVec3(qx, [0, 0, -1]);
  assert.ok(Math.abs(vy[1]) > 0.9);

  const qz = quatFromEuler(0, 0, Math.PI / 2);
  const vz = quatRotateVec3(qz, [1, 0, 0]);
  assert.ok(Math.abs(vz[1]) > 0.9);
});

test("quatSlerp antipodal shortest path", () => {
  const a = new Float32Array([0, 0, 0, 1]);                                                 // 0 deg
  const b = new Float32Array([0, Math.sin(3 * Math.PI / 4), 0, Math.cos(3 * Math.PI / 4)]); // 270 deg around Y
  const out = quatSlerp(a, b, 0.5);
  const len = Math.sqrt(out[0]**2 + out[1]**2 + out[2]**2 + out[3]**2);
  assert.ok(Math.abs(len - 1) < 1e-6);
  assert.ok(Math.abs(out[3] - Math.cos(Math.PI / 8)) < 1e-6);
});

test("mat4LookAt orthonormal axes", () => {
  const eye = [0, 0, 5];
  const target = [0, 0, 0];
  const up = [0, 1, 0];
  const m = mat4LookAt(eye, target, up);

  // check columns are orthonormal-ish
  const x = [m[0], m[1], m[2]];
  const y = [m[4], m[5], m[6]];
  const z = [m[8], m[9], m[10]];
  const dotXY = x[0]*y[0] + x[1]*y[1] + x[2]*y[2];
  assert.ok(Math.abs(dotXY) < 1e-6);

  // translation in last column
  assert.ok(Math.abs(m[14] + 5) < 1e-6 && Math.abs(m[12]) < 1e-6);
});

test("mat4Perspective near far mapping", () => {
  const m = mat4Perspective(Math.PI / 2, 1, 0.1, 100);

  // after perspective, z mapping should be valid
  assert.ok(Number.isFinite(m[10]));
  assert.ok(Number.isFinite(m[14]));
  assert.ok(m[11] === -1);
});

test("vec3Cross in-place aliasing", () => {
  const a = new Float32Array([1, 2, 3]);
  const b = new Float32Array([4, 5, 6]);
  const expected = [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
  vec3Cross(a, b, a);
  for (let i = 0; i < 3; i++) assert.ok(Math.abs(a[i] - expected[i]) < 1e-6);
});

test("mat4Multiply in-place aliasing", () => {
  const a = new Float32Array(16);
  a[0] = 2; a[5] = 2; a[10] = 2; a[15] = 1;
  const expected = new Float32Array(16);
  expected[0] = 4; expected[5] = 4; expected[10] = 4; expected[15] = 1;
  mat4Multiply(a, a, a);
  for (let i = 0; i < 16; i++) assert.ok(Math.abs(a[i] - expected[i]) < 1e-6);
});

test("vec3 helpers", () => {
  const a = new Float32Array([1, 2, 3]);
  const b = new Float32Array([4, 5, 6]);
  const add = vec3Add(a, b);

  assert.deepEqual([...add], [5, 7, 9]);

  const sub = vec3Sub(b, a);

  assert.deepEqual([...sub], [3, 3, 3]);

  const n = vec3Normalize(new Float32Array([3, 0, 0]));

  assert.deepEqual([...n], [1, 0, 0]);

  const l = vec3Lerp(a, b, 0.5);

  assert.deepEqual([...l], [2.5, 3.5, 4.5]);
});

test("mat4Translation", () => {
  const m = mat4Translation(1, 2, 3);
  assert.equal(m[12], 1);
  assert.equal(m[13], 2);
  assert.equal(m[14], 3);
});

test("mat4RotateY", () => {
  const m = mat4RotateY(Math.PI / 2);
  assert.ok(Math.abs(m[0] - 0) < 1e-6);
  assert.ok(Math.abs(m[2] + 1) < 1e-6);
  assert.ok(Math.abs(m[8] - 1) < 1e-6);
  assert.ok(Math.abs(m[10] - 0) < 1e-6);
});

test("mat4RotateX", () => {
  const m = mat4RotateX(Math.PI / 2);
  assert.ok(Math.abs(m[5] - 0) < 1e-6);
  assert.ok(Math.abs(m[6] - 1) < 1e-6);
  assert.ok(Math.abs(m[9] + 1) < 1e-6);
  assert.ok(Math.abs(m[10] - 0) < 1e-6);
});

test("mat4Invert identity", () => {
  const id = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
  const inv = mat4Invert(id);
  for (let i = 0; i < 16; i++) assert.ok(Math.abs(inv[i] - id[i]) < 1e-6);
});

test("mat4Invert translation", () => {
  const t = mat4Translation(3, 4, 5);
  const inv = mat4Invert(t);

  // inv should translate by -3, -4, -5
  assert.ok(Math.abs(inv[12] + 3) < 1e-6);
  assert.ok(Math.abs(inv[13] + 4) < 1e-6);
  assert.ok(Math.abs(inv[14] + 5) < 1e-6);
});

test("mat4Invert roundtrip", () => {
  const m = mat4Multiply(mat4Translation(1, 2, 3), mat4RotateY(Math.PI / 3));
  const inv = mat4Invert(m);
  const product = mat4Multiply(m, inv);

  // should be identity
  for (let i = 0; i < 16; i++) {
    const expected = (i % 5 === 0) ? 1 : 0;           // diagonal = 1, off-diagonal = 0
    if (i === 0 || i === 5 || i === 10 || i === 15) {
      assert.ok(Math.abs(product[i] - 1) < 1e-5);
    } else {
      assert.ok(Math.abs(product[i]) < 1e-5);
    }
  }
});

test("vec3Reflect mirrors a direction about the normal", () => {
  const r = vec3Reflect(vec3Normalize([1, -1, 0]), [0, 1, 0]);
  assert.ok(Math.abs(r[0] - Math.SQRT1_2) < 1e-6 && Math.abs(r[1] - Math.SQRT1_2) < 1e-6 && r[2] === 0);
});

test("vec3Refract follows snell's law, passes straight at normal incidence, and gives null past the critical angle", () => {
  const d = vec3Normalize([Math.sin(Math.PI / 4), -Math.cos(Math.PI / 4), 0]);
  const t = vec3Refract(d, [0, 1, 0], 1 / 1.5);
  assert.ok(Math.abs(Math.sin(Math.PI / 4) - 1.5 * t[0]) < 1e-6, "n1 sin(i) = n2 sin(t)");
  assert.ok(Math.abs(Math.hypot(t[0], t[1], t[2]) - 1) < 1e-6, "a unit direction stays unit");

  const straight = vec3Refract([0, -1, 0], [0, 1, 0], 1 / 1.5);
  assert.ok(Math.abs(straight[0]) < 1e-6 && Math.abs(straight[1] + 1) < 1e-6);

  const out = new Float32Array([7, 7, 7]);
  assert.equal(vec3Refract(vec3Normalize([1, -0.2, 0]), [0, 1, 0], 1.5, out), null, "glass to air at a grazing angle reflects");
  assert.deepEqual([...out], [7, 7, 7], "out is left untouched");
});