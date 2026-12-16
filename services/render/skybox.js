// skybox is the environment/sky service; provides a skybox mesh/material for the renderer
// owns skybox geometry and material

// CONTRACT: createSky(options) -> { createSkybox, update, dispose, stats, mesh, material }

// INVARIANTS
// requires renderer.createMesh and renderer.createMaterial
// owns exactly one skybox mesh and one skybox-mode material
// createSkybox returns { mesh, material, modelMatrix: null }
// dispose() releases both the mesh and the material
// stats reports skybox presence

import { defineFactory, finishApi } from "../../control/factory.js";

// create the skybox service
export function createSky(options) {

  options ??= {};

  const renderer = options.renderer;
  if (!renderer || typeof renderer.createMesh !== "function" || typeof renderer.createMaterial !== "function") throw new TypeError("renderer is required");

  // simple cube mesh for skybox
  const size = 100;
  const positions = new Float32Array([
    -size, -size, -size,  size, -size, -size,  size,  size, -size, -size,  size, -size,
    -size, -size,  size, -size,  size,  size,  size,  size,  size,  size, -size,  size,
  ]);

  // indices for a box (12 triangles)
  const indices = new Uint16Array([
    0,1,2, 0,2,3,
    4,5,6, 4,6,7,
    0,3,5, 0,5,4,
    1,7,6, 1,6,2,
    3,2,6, 3,6,5,
    0,4,7, 0,7,1,
  ]);
  const mesh = renderer.createMesh({ positions, indices });
  const material = renderer.createMaterial({ mode: "skybox", color: [0.4, 0.6, 0.9, 1] });

  // return the shared skybox draw entry -> drawItem
  function createSkybox() {
    return { mesh, material, modelMatrix: null };
  }

  // skybox has no per-step state
  function update() {}

  // release the skybox mesh and material
  function dispose() {
    mesh.dispose();
    material.dispose();
  }

  // report skybox presence
  function stats() {
    return { skybox: !api.disposed };
  }

  const api = { createSkybox, update, dispose, stats, mesh, material };
  return finishApi(api, options.signal);

}

defineFactory(createSky, {
  name:    "skybox",
  tier:    "service",
  summary: "one cube skybox mesh and material",
  options: {
    renderer: {
      kind: "capability",
      of: "render",
      doc: "creates the mesh and material"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "createSkybox",
    "update",
    "dispose",
    "stats"
  ],
  values: [
    "mesh",
    "material",
    "disposed"
  ]
});