import test from "node:test";
import assert from "node:assert/strict";
import { createParticles } from "../../systems/prtcls.js";

const renderer = { createMesh() { return { dispose() {} }; } };

test("requires a renderer with createMesh", () => {
  assert.throws(() => createParticles({}), TypeError);
});

test("emitters spawn at their rate", () => {
  const particles = createParticles({ renderer });
  const emitter = particles.createEmitter({ rate: 10, lifetime: 10, max: 100 });
  particles.update(0.2);
  assert.equal(emitter.particles.length, 2);
  assert.equal(particles.stats().particles, 2);
});

test("particles never exceed the emitter max", () => {
  const particles = createParticles({ renderer });
  const emitter = particles.createEmitter({ rate: 1000, lifetime: 10, max: 3 });
  particles.update(1);
  assert.equal(emitter.particles.length, 3);
});

test("particles move by velocity and die at lifetime", () => {
  const particles = createParticles({ renderer });
  const emitter = particles.createEmitter({ rate: 10, lifetime: 0.5, velocity: [2, 0, 0] });
  particles.update(0.1);
  assert.equal(emitter.particles.length, 1);
  assert.ok(emitter.particles[0].position[0] > 0);
  particles.update(0.5);
  assert.equal(emitter.particles.length, 0);
});

test("getDrawList flattens positions and colors", () => {
  const particles = createParticles({ renderer });
  const emitter = particles.createEmitter({ rate: 10, lifetime: 10, color: [0, 1, 0, 1] });
  particles.update(0.2);

  const list = particles.getDrawList();
  assert.ok(list.positions instanceof Float32Array);
  assert.ok(list.colors instanceof Float32Array);
  assert.equal(list.count, 2);
  assert.equal(list.positions.length, 6);
  assert.equal(list.colors.length, 8);
});

test("dispose drops every emitter", () => {
  const particles = createParticles({ renderer });
  particles.createEmitter();
  particles.createEmitter();
  particles.dispose();
  assert.deepEqual(particles.stats(), { emitters: 0, particles: 0 });
});