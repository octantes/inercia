import test from "node:test";
import assert from "node:assert/strict";
import { createSky } from "../../services/render/skybox.js";

function makeRenderer() {
  const meshes = [];
  const materials = [];

  return {
    meshes,
    materials,
    createMesh(desc) {
      const mesh = { desc, disposed: false, dispose() { this.disposed = true; } };
      meshes.push(mesh);
      return mesh;
    },
    createMaterial(desc) {
      const material = { desc, disposed: false, dispose() { this.disposed = true; } };
      materials.push(material);
      return material;
    },
  };
}

test("requires a renderer with createMesh", () => {
  assert.throws(() => createSky({}), TypeError);
});

test("builds one skybox mesh and material", () => {
  const renderer = makeRenderer();
  const sky = createSky({ renderer });
  assert.equal(renderer.meshes.length, 1);
  assert.equal(renderer.materials.length, 1);
  assert.equal(renderer.materials[0].desc.mode, "skybox");
  assert.ok(renderer.meshes[0].desc.positions.length > 0);
  assert.ok(renderer.meshes[0].desc.indices.length > 0);

  const skybox = sky.createSkybox();
  assert.equal(skybox.mesh, sky.mesh);
  assert.equal(skybox.material, sky.material);
  assert.equal(skybox.modelMatrix, null);
  assert.deepEqual(sky.stats(), { skybox: true });
});

test("dispose releases mesh and material once", () => {
  const renderer = makeRenderer();
  const sky = createSky({ renderer });
  sky.dispose();
  assert.equal(renderer.meshes[0].disposed, true);
  assert.equal(renderer.materials[0].disposed, true);
});