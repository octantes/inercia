import test from "node:test";
import assert from "node:assert/strict";
import { createRenderer } from "../../services/render/render.js";
import { createScene } from "../../systems/scene.js";
import { createGltf } from "../../services/world/gltfldr.js";
import { makeGlb } from "./helpers.mjs";

function makeCanvas() {
  return { width: 0, height: 0, style: {},
    getContext: (t) => t === "2d" ? { fillStyle: "", fillRect: () => {}, clearRect: () => {}, setTransform: () => {} } : null };
}

test("gltf loads a minimal glb", async () => {
  // build a minimal GLB in memory
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const buf = positions.buffer;
  const gltf = { asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }], buffers: [{ byteLength: 36 }] };
  const total = makeGlb(gltf, new Uint8Array(buf));

  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => total.buffer });
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "2d" });
  const scene = createScene();
  const loader = createGltf({ renderer, fetch: fetchImpl });
  const handle = await loader.load("/test.glb", { scene });
  assert.equal(handle.entities.length, 1);
  assert.equal(handle.meshes.length, 1);
  assert.equal(scene.stats().entities, 1);
  handle.dispose();
  assert.equal(scene.stats().entities, 0);
  renderer.dispose();
});

test("gltf handles mid-load abort", async () => {
  const fetchImpl = async (url, opts) => {
    throw new DOMException("Aborted", "AbortError");
  };
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "2d" });
  const scene = createScene();
  const loader = createGltf({ renderer, fetch: fetchImpl });
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(() => loader.load("/x.glb", { scene, signal: ctrl.signal }), /abort/i);
  renderer.dispose();
});
test("gltf skins and animations reach the scene draw list as joint matrices", async () => {
  const { createAnimation } = await import("../../systems/animate.js");
  const bin = new ArrayBuffer(256);
  const f = new Float32Array(bin);
  f.set([0, 0, 0, 1, 0, 0, 0, 1, 0], 0);                                 // positions at 0
  new Uint8Array(bin, 36, 12).set([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]); // joints at 36
  f.set([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 12);                       // weights at 48
  f.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 24);           // ibm joint 0 at 96
  f.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1, 0, 0, 1], 40);          // ibm joint 1 at 160
  f.set([0, 1], 56);                                                     // times at 224
  f.set([1, 0, 0, 1, 2, 0], 58);                                         // translations at 232

  const gltf = {
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0, 1] }],
    nodes: [{ mesh: 0, skin: 0 }, { name: "root", children: [2] }, { name: "tip", translation: [1, 0, 0] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 } }] }],
    skins: [{ joints: [1, 2], inverseBindMatrices: 3 }],
    animations: [{ name: "lift", channels: [{ sampler: 0, target: { node: 2, path: "translation" } }], samplers: [{ input: 4, output: 5, interpolation: "STEP" }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5121, count: 3, type: "VEC4" },
      { bufferView: 2, componentType: 5126, count: 3, type: "VEC4" },
      { bufferView: 3, componentType: 5126, count: 2, type: "MAT4" },
      { bufferView: 4, componentType: 5126, count: 2, type: "SCALAR" },
      { bufferView: 5, componentType: 5126, count: 2, type: "VEC3" },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 12 }, { buffer: 0, byteOffset: 48, byteLength: 48 },
      { buffer: 0, byteOffset: 96, byteLength: 128 }, { buffer: 0, byteOffset: 224, byteLength: 8 }, { buffer: 0, byteOffset: 232, byteLength: 24 },
    ],
    buffers: [{ byteLength: 256 }],
  };
  const glb = makeGlb(gltf, new Uint8Array(bin));
  const renderer = createRenderer({ canvas: makeCanvas(), backend: "2d" });
  const scene = createScene();
  const animation = createAnimation({ scene });
  const loader = createGltf({ renderer, fetch: async () => ({ ok: true, arrayBuffer: async () => glb.buffer }) });
  const handle = await loader.load("/skin.glb", { scene, animation });
  const dropped = await loader.load("blob:http://x/0b1c", { binary: true });
  assert.equal(dropped.meshes.length, 1, "binary true reads an extensionless url as glb");
  dropped.dispose();
  assert.equal(handle.skins.length, 1);
  assert.equal(handle.meshes[0].skinned, true);
  assert.equal(handle.animations[0].name, "lift");
  assert.equal(handle.animations[0].duration, 1);
  assert.equal(handle.clips.length, 1);

  // the skinned entry and joint 1's translation column
  const joint1 = () => {
    scene.update(0);
    const entry = scene.buildDrawList(null).find((e) => e.skin);
    return Array.from(entry.skin.subarray(28, 31));
  };
  assert.deepEqual(joint1(), [0, 0, 0], "bind pose");
  animation.play(handle.clips[0]);
  animation.tick({ stepTime: 0.5 });
  assert.deepEqual(joint1(), [0, 0, 0], "step holds the first key");
  animation.tick({ stepTime: 0.49 });
  animation.update(0.01);
  assert.deepEqual(joint1(), [0, 2, 0], "the tip joint lifts by two");
  handle.dispose();
  assert.equal(animation.stats().clips, 0);
  renderer.dispose();
});

test("gltf reads what exporters really write: sparse and empty accessors, strips, interleaving, quantized uvs, webp sources", async () => {
  const bin = new ArrayBuffer(256);
  const f = new Float32Array(bin);

  // interleaved position + uv-as-float at 0: 4 vertices, stride 20 bytes
  const view = new DataView(bin);
  [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0]].forEach((p, i) => p.forEach((v, c) => view.setFloat32(i * 20 + c * 4, v, true)));
  new Uint16Array(bin, 80, 8).set([0, 0, 65535, 0, 0, 65535, 65535, 65535]); // quantized uvs at 80
  new Uint16Array(bin, 96, 1).set([2]);                                      // sparse index at 96
  f.set([5, 6, 7], 26);                                                      // sparse value at 104
  new Uint8Array(bin, 120, 4).set([1, 2, 3, 4]);                             // fake webp bytes at 120

  const gltf = {
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0, 1, 2] }],
    nodes: [{ mesh: 0 }, { mesh: 1, matrix: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 3, 4, 5, 1] }, { mesh: 2 }],
    meshes: [
      { primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, mode: 5, material: 0 }, { attributes: { POSITION: 0 }, mode: 1 }] },
      { primitives: [{ attributes: { POSITION: 2 } }] },
      { primitives: [{ attributes: { POSITION: 0 }, mode: 6 }] },
    ],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ extensions: { EXT_texture_webp: { source: 0 } } }, { }],
    images: [{ bufferView: 3, mimeType: "image/webp" }],
    extensionsUsed: ["EXT_texture_webp"],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: "VEC3" },
      { bufferView: 1, componentType: 5123, normalized: true, count: 4, type: "VEC2" },
      { componentType: 5126, count: 3, type: "VEC3",
        sparse: { count: 1, indices: { bufferView: 2, componentType: 5123 }, values: { bufferView: 2, byteOffset: 8 } } },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 80, byteStride: 20 }, { buffer: 0, byteOffset: 80, byteLength: 16 },
      { buffer: 0, byteOffset: 96, byteLength: 20 }, { buffer: 0, byteOffset: 120, byteLength: 4 },
    ],
    buffers: [{ byteLength: 256 }],
  };
  const meshes = [], textures = [], materials = [];
  const renderer = {
    createMesh: (d) => { meshes.push(d); return { dispose() {} }; },
    createTexture: (d) => { textures.push(d); return { dispose() {} }; },
    createMaterial: (d) => { materials.push(d); return { dispose() {} }; },
  };
  const scene = createScene();
  const glb = makeGlb(gltf, new Uint8Array(bin));
  const loader = createGltf({ renderer, fetch: async () => ({ ok: true, arrayBuffer: async () => glb.buffer }),
    createImageBitmap: async (blob) => ({ width: 1, height: 1, type: blob.type }) });
  const handle = await loader.load("thing.glb", { scene });
  assert.equal(meshes.length, 3, "the line primitive is skipped");
  assert.deepEqual([...meshes[0].positions], [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0], "interleaved positions deinterleave");
  assert.deepEqual([...meshes[0].indices], [0, 1, 2, 2, 1, 3], "the strip unrolls with alternating winding");
  assert.deepEqual([...meshes[0].uvs], [0, 0, 1, 0, 0, 1, 1, 1], "quantized uvs scale to 0..1");
  assert.deepEqual([...meshes[1].positions], [0, 0, 0, 0, 0, 0, 5, 6, 7], "a sparse accessor patches zeros");
  assert.deepEqual([...meshes[2].indices], [0, 1, 2, 0, 2, 3], "the fan unrolls around vertex 0");
  assert.equal(textures.length, 1);
  assert.equal(textures[0].data.type, "image/webp", "the webp source feeds the texture");
  assert.ok(materials[0].texture, "the material gets it");

  const node1 = scene.getEntity(handle.nodes[1].entity);

  assert.deepEqual([...node1.local.position], [3, 4, 5]);
  assert.deepEqual([...node1.local.scale].map((x) => +x.toFixed(5)), [2, 2, 2]);
  handle.dispose();

  const draco = makeGlb({ ...gltf, extensionsRequired: ["KHR_draco_mesh_compression"] }, new Uint8Array(bin));
  const refusing = createGltf({ renderer, fetch: async () => ({ ok: true, arrayBuffer: async () => draco.buffer }) });
  await assert.rejects(refusing.load("draco.glb", { scene }), /unsupported extensions: KHR_draco_mesh_compression/);
});