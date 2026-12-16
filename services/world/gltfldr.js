// gltfldr is the glTF 2.0 / GLB loader; parses scenes, meshes, materials, textures into renderer handles
// owns parsing, buffer views, accessor decoding, and scene-graph assembly

// CONTRACT: createGltf(options) -> { load }

// INVARIANTS
// tearing down a failed or disposed load removes its pieces one by one; one already gone throws: expected, silent
// load returns a handle with dispose(); dispose cascades to meshes, materials, textures, entities
// the loader is refcounted through assets.load when an assets service is supplied
// reads .gltf (JSON and external files) and .glb (one binary); the binary option overrides the guess from the url
// JOINTS_0 and WEIGHTS_0 make skinned meshes; a node's skin sets entity.skin = { joints, inverseBind }
// the scene turns entity.skin into joint matrices (services/render/skinmat.js)
// handle.animations are clips aimed at node entities (STEP keeps, CUBICSPLINE plays linearly); morphs are not supported
// load(url, { scene, animation }) registers clips as handle.clips; dispose removes them
// cubic-spline keys keep their values and play linearly; morph-target weights are not animated
// an accessor without a bufferView reads as zeros; sparse accessors are applied over their base values
// reads what exporters write: sparse, interleaved and quantized accessors, strips and fans, webp and avif textures
// point and line primitives are skipped
// a texture's image comes from source or an EXT_texture_webp or EXT_texture_avif source; else it stays untextured
// decoded image bitmaps go to renderer.createTexture, which owns and closes them
// a file whose extensionsRequired names something unsupported is refused with an error naming it
// KHR_materials_emissive_strength scales emissive; texture transforms aren't applied, so files requiring them are refused
//
// returns the public control surface for the glTF loader
import { defineFactory, finishApi } from "../../control/factory.js";

// nodes lists each node's entity and cpu geometry with its extras, what the level builder turns into colliders
// a required extension it lacks (Draco, meshopt, texture transforms) is refused with an error naming it
// a truncated or corrupt file rejects with an Error and leaves nothing behind

// create the gltf loader
export function createGltf(options) {

  options ??= {};

  const renderer = options.renderer;
  if (!renderer || typeof renderer.createMesh !== "function") throw new TypeError("renderer is required");

  const assets = options.assets ?? null;
  const fetchImpl = options.fetch ?? (typeof globalThis !== "undefined" ? globalThis.fetch : undefined);
  const createBitmapImpl = options.createImageBitmap ?? (typeof globalThis !== "undefined" ? globalThis.createImageBitmap : undefined);
  const live = new Set();                // handles returned and not yet disposed
  const TextDecoderImpl = (typeof globalThis !== "undefined" && globalThis.TextDecoder) ? globalThis.TextDecoder : null;

  let gone = false;                      // disposed: loads in flight clean up when they land
  let loads = 0;                         // load calls started, also the deterministic id component

  // decode a data: URI into an ArrayBuffer (base64 or raw)
  function decodeDataUri(uri) {
    const comma = uri.indexOf(",");
    if (comma < 0) throw new Error("invalid data uri");

    const meta = uri.slice(0, comma);
    const payload = uri.slice(comma + 1);
    const isBase64 = /;base64/i.test(meta);

    if (isBase64) {
      const binary = (typeof atob === "function") ? atob(payload) : Buffer.from(payload, "base64").toString("binary");
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes.buffer;
    }

    return new TextEncoder().encode(decodeURIComponent(payload)).buffer;
  }

  // throw when the file requires an extension this loader cannot honor
  function refuseRequired(gltf) {
    const supported = new Set(["KHR_materials_emissive_strength", "KHR_mesh_quantization", "EXT_texture_webp", "EXT_texture_avif"]);
    const missing = (gltf.extensionsRequired ?? []).filter((name) => !supported.has(name));
    if (missing.length) throw new Error("gltf requires unsupported extensions: " + missing.join(", "));
  }

  // fetch a URL into an ArrayBuffer
  async function fetchArrayBuffer(url, signal) {
    if (url.startsWith("data:")) return decodeDataUri(url);
    if (typeof fetchImpl !== "function") throw new Error("fetch is unavailable");
    const res = await fetchImpl(url, { signal });
    if (!res || !res.ok) throw new Error("fetch failed: " + (res ? res.status : "no response"));
    return res.arrayBuffer();
  }

  // fetch a URL into JSON
  async function fetchJson(url, signal) {
    if (url.startsWith("data:")) {
      const buf = await fetchArrayBuffer(url, signal);
      const text = new TextDecoder().decode(buf);
      return JSON.parse(text);
    }

    if (typeof fetchImpl !== "function") throw new Error("fetch is unavailable");

    const res = await fetchImpl(url, { signal });
    if (!res || !res.ok) throw new Error("fetch failed: " + (res ? res.status : "no response"));

    return res.json();
  }

  // resolve a relative URL against a base
  function resolveUrl(base, relative) {
    if (!relative) return relative;
    if (/^[a-z]+:/i.test(relative) || relative.startsWith("data:")) return relative;

    try {
      return new URL(relative, base).href;
    } catch {
      // fallback: simple join
      const idx = base.lastIndexOf("/");
      return (idx >= 0 ? base.slice(0, idx + 1) : "") + relative;
    }
  }

  // read an accessor into a typed array, deinterleaving if needed
  function readAccessor(gltf, buffers, accessorIndex) {
    const acc = gltf.accessors?.[accessorIndex];
    if (!acc) throw new Error("accessor not found: " + accessorIndex);

    const values = readDense(gltf, buffers, acc);

    if (acc.sparse?.count > 0) {
      const sp = acc.sparse;
      const width = values.length / Math.max(1, acc.count);
      const at = readDense(gltf, buffers,
        { bufferView: sp.indices.bufferView, byteOffset: sp.indices.byteOffset, componentType: sp.indices.componentType, count: sp.count, type: "SCALAR" });
      const patch = readDense(gltf, buffers,
        { bufferView: sp.values.bufferView, byteOffset: sp.values.byteOffset, componentType: acc.componentType, count: sp.count, type: acc.type });
      for (let i = 0; i < sp.count; i++) for (let c = 0; c < width; c++) values[at[i] * width + c] = patch[i * width + c];
    }

    if (acc.normalized) values.normalized = true;

    return values;
  }

  // read an accessor's own bufferView, or zeros when it has none
  function readDense(gltf, buffers, acc) {
    const components = acc.type === "SCALAR" ? 1 : acc.type === "VEC2" ? 2 : acc.type === "VEC3"
      ? 3 : acc.type === "VEC4" ? 4 : acc.type === "MAT2" ? 4 : acc.type === "MAT3" ? 9 : acc.type === "MAT4" ? 16 : 1;

    if (acc.bufferView === undefined) {
      const Zero = acc.componentType === 5126
        || acc.componentType === undefined ? Float32Array : acc.componentType === 5125 ? Uint32Array : acc.componentType === 5123
        ? Uint16Array : acc.componentType === 5122 ? Int16Array : acc.componentType === 5120 ? Int8Array : Uint8Array;
      return new Zero(acc.count * components);
    }

    const bv = gltf.bufferViews?.[acc.bufferView];
    if (!bv) throw new Error("bufferView not found: " + acc.bufferView);

    const buffer = buffers[bv.buffer];
    const byteOffset = (bv.byteOffset || 0) + (acc.byteOffset || 0);
    const count = acc.count;
    const compSize = acc.componentType === 5126 ? 4 : (acc.componentType === 5123 || acc.componentType === 5122)
      ? 2 : (acc.componentType === 5121 || acc.componentType === 5120) ? 1 : 4;
    const stride = bv.byteStride || (compSize * components);
    const Ctor = acc.componentType === 5126 ? Float32Array
      : acc.componentType === 5123 ? Uint16Array
      : acc.componentType === 5125 ? Uint32Array
      : acc.componentType === 5121 ? Uint8Array
      : acc.componentType === 5122 ? Int16Array
      : acc.componentType === 5120 ? Int8Array
      : Float32Array;
    if (stride === compSize * components) {
      if (byteOffset % compSize === 0) {
        const arr = new Ctor(buffer, byteOffset, count * components);
        return new Ctor(arr);
      }

      const slice = buffer.slice(byteOffset, byteOffset + count * components * compSize);
      const arr = new Ctor(slice, 0, count * components);

      return new Ctor(arr);
    }

    // deinterleave
    const out = new Ctor(count * components);

    for (let i = 0; i < count; i++) {
      const srcOff = byteOffset + i * stride;

      // read components
      const view = new DataView(buffer, srcOff, compSize * components);

      for (let c = 0; c < components; c++) {
        if (acc.componentType === 5126) {
          out[i * components + c] = view.getFloat32(c * 4, true);
        } else if (acc.componentType === 5123) {
          out[i * components + c] = view.getUint16(c * 2, true);
        } else if (acc.componentType === 5125) {
          out[i * components + c] = view.getUint32(c * 4, true);
        } else if (acc.componentType === 5122) {
          out[i * components + c] = view.getInt16(c * 2, true);
        } else if (acc.componentType === 5120) {
          out[i * components + c] = view.getInt8(c);
        } else {
          out[i * components + c] = view.getUint8(c);
        }
      }
    }

    return out;
  }

  // any vertex attribute as floats: normalized integers scale to [0, 1] or [-1, 1], plain integers convert as is
  function floats(values) {
    if (!values || values instanceof Float32Array) return values;
    return values.normalized ? normalizedFloats(values) : Float32Array.from(values);
  }

  // triangle-list indices for a strip (5) or fan (6) over indices, or over vertex order when indices is null
  function unroll(mode, indices, vertexCount) {
    // the i-th vertex in draw order
    const at = (i) => (indices ? indices[i] : i);
    const n = indices ? indices.length : vertexCount;
    const out = [];

    for (let i = 2; i < n; i++) {
      if (mode === 6) out.push(at(0), at(i - 1), at(i));
      else if (i % 2 === 0) out.push(at(i - 2), at(i - 1), at(i));
      else out.push(at(i - 1), at(i - 2), at(i));
    }

    return vertexCount > 65535 ? new Uint32Array(out) : new Uint16Array(out);
  }

  // normalized integer accessors as floats in [0, 1] (or [-1, 1]); floats pass through
  function normalizedFloats(values) {
    if (values instanceof Float32Array) return values;
    const scale = values instanceof Uint8Array ? 255 : values instanceof Uint16Array
      ? 65535 : values instanceof Int8Array ? 127 : values instanceof Int16Array ? 32767 : 1;
    return Float32Array.from(values, (v) => Math.max(-1, v / scale));
  }

  // decompose a 4x4 column-major matrix into TRS
  function decomposeMatrix(m, outPos, outRot, outScale) {
    outPos[0] = m[12]; outPos[1] = m[13]; outPos[2] = m[14];

    // scale = column lengths
    const sx = Math.sqrt(m[0]*m[0] + m[1]*m[1] + m[2]*m[2]);
    const sy = Math.sqrt(m[4]*m[4] + m[5]*m[5] + m[6]*m[6]);
    const sz = Math.sqrt(m[8]*m[8] + m[9]*m[9] + m[10]*m[10]);
    outScale[0] = sx || 1; outScale[1] = sy || 1; outScale[2] = sz || 1;

    // rotation matrix normalized
    const invSx = sx > 0 ? 1 / sx : 0;
    const invSy = sy > 0 ? 1 / sy : 0;
    const invSz = sz > 0 ? 1 / sz : 0;
    const r00 = m[0] * invSx, r01 = m[4] * invSy, r02 = m[8] * invSz;
    const r10 = m[1] * invSx, r11 = m[5] * invSy, r12 = m[9] * invSz;
    const r20 = m[2] * invSx, r21 = m[6] * invSy, r22 = m[10] * invSz;

    // quat from matrix
    const trace = r00 + r11 + r22;

    let x, y, z, w;

    if (trace > 0) {
      const s = Math.sqrt(trace + 1) * 2;
      w = 0.25 * s;
      x = (r21 - r12) / s;
      y = (r02 - r20) / s;
      z = (r10 - r01) / s;
    } else if (r00 > r11 && r00 > r22) {
      const s = Math.sqrt(1 + r00 - r11 - r22) * 2;
      w = (r21 - r12) / s;
      x = 0.25 * s;
      y = (r01 + r10) / s;
      z = (r02 + r20) / s;
    } else if (r11 > r22) {
      const s = Math.sqrt(1 + r11 - r00 - r22) * 2;
      w = (r02 - r20) / s;
      x = (r01 + r10) / s;
      y = 0.25 * s;
      z = (r12 + r21) / s;
    } else {
      const s = Math.sqrt(1 + r22 - r00 - r11) * 2;
      w = (r10 - r01) / s;
      x = (r02 + r20) / s;
      y = (r12 + r21) / s;
      z = 0.25 * s;
    }

    const len = Math.sqrt(x*x + y*y + z*z + w*w) || 1;
    outRot[0] = x / len; outRot[1] = y / len; outRot[2] = z / len; outRot[3] = w / len;
  }

  // map glTF alphaMode string to renderer alphaMode
  function mapAlphaMode(m) {
    if (m === "MASK") return "mask";
    if (m === "BLEND") return "blend";
    return "opaque";
  }

  // load a glTF/GLB from url
  async function load(url, loadOptions = {}) {
    loadOptions ??= {};

    if (typeof url !== "string" || url === "") throw new TypeError("url must be a non-empty string");

    const loadIndex = loads;

    loads += 1;

    const signal = loadOptions.signal;
    const sceneTarget = loadOptions.scene ?? null;
    const baseUrl = url;

    const created = {
      entities: [],    // ids
      meshes: [],
      nodes: [],
      skins: [],
      animations: [],
      clips: [],
      materials: [],
      textures: [],
      textureUrls: [],
    };

    // release everything this load created
    const cleanup = () => {
      if (sceneTarget) for (const id of created.entities) { try { sceneTarget.removeEntity(id); } catch {} }
      for (const m of created.meshes) { try { m.dispose(); } catch {} }
      for (const mat of created.materials) { try { mat.dispose(); } catch {} }
      for (const t of created.textures) { try { t.dispose(); } catch {} }

      if (assets) {
        for (const u of created.textureUrls) {
          try {
            if (typeof assets.releaseTexture === "function") assets.releaseTexture(u.url, { filter: u.filter, wrap: u.wrap });
            else if (typeof assets.release === "function") assets.release(`${u.url}|${u.filter ?? "linear"}|${u.wrap ?? "repeat"}`);
          } catch {}
        }
      }

      created.textureUrls.length = 0;
    };

    try {

    // parse container
    let gltf;
    let buffers = [];

    // whether the url names a binary glb container
    const isGlb = typeof loadOptions.binary === "boolean" ? loadOptions.binary : (() => {
      if (/^data:/i.test(url)) return /^data:[^,;]*gltf-binary/i.test(url);
      try {
        const u = new URL(url);
        return u.pathname.toLowerCase().endsWith(".glb");
      } catch {
        const lower = url.toLowerCase();
        return lower.includes("gltf-binary") || /\.glb(\?|#|$)/.test(lower);
      }
    })();

    if (isGlb) {
      const ab = await fetchArrayBuffer(url, signal);
      if (ab.byteLength < 12) throw new Error("glb is truncated: no header");

      const dv = new DataView(ab);
      const magic = dv.getUint32(0, true);
      if (magic !== 0x46546C67) throw new Error("invalid glb magic");

      const version = dv.getUint32(4, true);
      if (version !== 2) throw new Error("unsupported glb version: " + version);

      const length = dv.getUint32(8, true);

      let offset = 12;
      let jsonText = null;
      let binBuffer = null;

      if (length > ab.byteLength) throw new Error("glb is truncated: header says " + length + " bytes, file has " + ab.byteLength);

      while (offset < length) {
        if (offset + 8 > length) throw new Error("glb chunk header runs past the end of the file");

        const chunkLength = dv.getUint32(offset, true);
        if (offset + 8 + chunkLength > length) throw new Error("glb chunk runs past the end of the file");

        const chunkType = dv.getUint32(offset + 4, true);
        const chunkData = ab.slice(offset + 8, offset + 8 + chunkLength);

        if (chunkType === 0x4E4F534A) {
          jsonText = new TextDecoder().decode(chunkData).replace(/\u0000+$/, "");
        } else if (chunkType === 0x004E4942) {
          binBuffer = chunkData;
        }

        offset += 8 + chunkLength;
      }

      if (!jsonText) throw new Error("glb missing json chunk");

      gltf = JSON.parse(jsonText);
      refuseRequired(gltf);
      buffers = (gltf.buffers || []).map((b, i) => (i === 0 && binBuffer) ? binBuffer : null);

      // load any additional buffers
      for (let i = 0; i < (gltf.buffers || []).length; i++) {
        if (buffers[i]) continue;

        const b = gltf.buffers[i];

        if (b.uri) {
          const buf = await fetchArrayBuffer(resolveUrl(baseUrl, b.uri), signal);
          buffers[i] = buf;
        } else {
          buffers[i] = new ArrayBuffer(b.byteLength || 0);
        }
      }
    } else {
      gltf = await fetchJson(url, signal);
      refuseRequired(gltf);

      buffers = [];

      for (const b of (gltf.buffers || [])) {
        if (b.uri) {
          const buf = await fetchArrayBuffer(resolveUrl(baseUrl, b.uri), signal);
          buffers.push(buf);
        } else {
          buffers.push(new ArrayBuffer(b.byteLength || 0));
        }
      }
    }

    // resolve glTF sampler index to renderer filter/wrap
    function resolveSampler(samplerIndex) {
      const s = (gltf.samplers || [])[samplerIndex];

      let filter = "linear";
      let wrap = "repeat";

      if (s) {
        if (s.magFilter === 9728 || s.minFilter === 9728) filter = "nearest";
        if (s.wrapS === 33071 || s.wrapT === 33071) wrap = "clamp";
      }

      return { filter, wrap };
    }

    // load textures (one handle per gltf.textures entry, honoring its sampler)
    const textureHandles = new Array((gltf.textures || []).length).fill(null);
    const images = gltf.images || [];

    for (let ti = 0; ti < (gltf.textures || []).length; ti++) {
      const gltfTex = (gltf.textures || [])[ti];
      const source = gltfTex?.source ?? gltfTex?.extensions?.EXT_texture_webp?.source ?? gltfTex?.extensions?.EXT_texture_avif?.source;
      const img = source === undefined ? null : images[source];
      if (!img) continue;

      let texHandle = null;

      const samplerOpts = resolveSampler(gltfTex?.sampler);

      if (img.uri) {
        const imgUrl = resolveUrl(baseUrl, img.uri);
        if (assets && typeof assets.loadTexture === "function") {
          texHandle = await assets.loadTexture(imgUrl, { signal, filter: samplerOpts.filter, wrap: samplerOpts.wrap });
          created.textureUrls.push({ url: imgUrl, filter: samplerOpts.filter, wrap: samplerOpts.wrap });
        } else {
          const buf = await fetchArrayBuffer(imgUrl, signal);
          const blob = new Blob([buf], { type: img.mimeType || "image/png" });
          if (typeof createBitmapImpl !== "function") throw new Error("createImageBitmap is unavailable");
          const bitmap = await createBitmapImpl(blob);
          texHandle = renderer.createTexture({ data: bitmap, width: bitmap.width, height: bitmap.height, filter: samplerOpts.filter, wrap: samplerOpts.wrap });
          if (texHandle) created.textures.push(texHandle);
        }
      } else if (img.bufferView != null) {
        const bv = gltf.bufferViews[img.bufferView];
        const buffer = buffers[bv.buffer];
        const off = bv.byteOffset || 0;
        const len = bv.byteLength;
        const slice = buffer.slice(off, off + len);
        const blob = new Blob([slice], { type: img.mimeType || "image/png" });

        if (typeof createBitmapImpl !== "function") throw new Error("createImageBitmap is unavailable");

        const bitmap = await createBitmapImpl(blob);
        texHandle = renderer.createTexture({ data: bitmap, width: bitmap.width, height: bitmap.height, filter: samplerOpts.filter, wrap: samplerOpts.wrap });

        if (texHandle) created.textures.push(texHandle);
      }

      textureHandles[ti] = texHandle;
    }

    // resolve glTF texture index -> renderer texture handle
    function resolveTexture(texInfo) {
      if (!texInfo) return null;
      const t = (gltf.textures || [])[texInfo.index];
      if (!t) return null;
      return textureHandles[texInfo.index] ?? null;
    }

    // create materials
    const materialHandles = [];

    for (const gm of (gltf.materials || [])) {
      const pbr = gm.pbrMetallicRoughness || {};
      const baseColorFactor = pbr.baseColorFactor || [1, 1, 1, 1];
      const baseColorTexture = resolveTexture(pbr.baseColorTexture);
      const metallicFactor = (pbr.metallicFactor !== undefined) ? pbr.metallicFactor : 1;
      const roughnessFactor = (pbr.roughnessFactor !== undefined) ? pbr.roughnessFactor : 1;
      const strength = gm.extensions?.KHR_materials_emissive_strength?.emissiveStrength ?? 1;
      const emissiveFactor = (gm.emissiveFactor || [0, 0, 0]).map((c) => c * strength);
      const alphaMode = mapAlphaMode(gm.alphaMode || "OPAQUE");
      const alphaCutoff = (gm.alphaCutoff !== undefined) ? gm.alphaCutoff : 0.5;
      const doubleSided = !!gm.doubleSided;
      const mat = renderer.createMaterial({
        mode: "lit",
        color: baseColorFactor,
        texture: baseColorTexture,
        metallic: metallicFactor,
        roughness: roughnessFactor,
        emissive: emissiveFactor,
        alphaMode,
        alphaCutoff,
        doubleSided,
      });
      materialHandles.push(mat);
      created.materials.push(mat);
    }

    // create meshes
    const meshHandles = [];

    for (const gm of (gltf.meshes || [])) {
      // one mesh per primitive? renderer mesh is single primitive; store array
      const prims = [];

      for (const prim of (gm.primitives || [])) {
        const attrs = prim.attributes || {};
        const mode = prim.mode ?? 4;
        if (mode < 4 || mode > 6 || attrs.POSITION === undefined) continue;

        let positions = null, normals = null, uvs = null, indices = null;
        positions = floats(readAccessor(gltf, buffers, attrs.POSITION));

        if (attrs.NORMAL !== undefined) normals = floats(readAccessor(gltf, buffers, attrs.NORMAL));
        if (attrs.TEXCOORD_0 !== undefined) uvs = floats(readAccessor(gltf, buffers, attrs.TEXCOORD_0));
        if (prim.indices !== undefined) indices = readAccessor(gltf, buffers, prim.indices);
        if (indices instanceof Uint8Array) indices = Uint16Array.from(indices);
        if (mode !== 4) indices = unroll(mode, indices, positions.length / 3);

        let joints, weights;

        if (attrs.JOINTS_0 !== undefined && attrs.WEIGHTS_0 !== undefined) {
          joints = readAccessor(gltf, buffers, attrs.JOINTS_0);
          weights = normalizedFloats(readAccessor(gltf, buffers, attrs.WEIGHTS_0));
        }

        const mesh = renderer.createMesh({ positions, normals: normals || undefined, uvs: uvs || undefined, indices: indices || undefined, joints, weights });
        created.meshes.push(mesh);
        prims.push({ mesh, materialIndex: prim.material, positions, indices });
      }

      meshHandles.push(prims);
    }

    // scene graph
    const nodeEntities = new Map(); // node index -> entity id

    if (sceneTarget) {
      // determine roots
      const sceneIndex = (gltf.scene !== undefined) ? gltf.scene : 0;
      const rootNodes = (gltf.scenes?.[sceneIndex]?.nodes) || [];

      // create entities depth-first
      const createdNodeSet = new Set();

      // recursively build one node and its descendants
      function createNode(nodeIndex, parentId) {
        if (createdNodeSet.has(nodeIndex)) return nodeEntities.get(nodeIndex);
        createdNodeSet.add(nodeIndex);
        const node = gltf.nodes?.[nodeIndex];
        if (!node) return null;

        // transform
        let position = [0, 0, 0];
        let rotation = [0, 0, 0, 1];
        let scale = [1, 1, 1];

        if (node.matrix) {
          const m = node.matrix;
          const pos = [0, 0, 0], rot = [0, 0, 0, 1], sc = [1, 1, 1];
          decomposeMatrix(m, pos, rot, sc);
          position = pos; rotation = rot; scale = sc;
        } else {
          if (node.translation) position = [node.translation[0] ?? 0, node.translation[1] ?? 0, node.translation[2] ?? 0];
          if (node.rotation) rotation = [node.rotation[0] ?? 0, node.rotation[1] ?? 0, node.rotation[2] ?? 0, node.rotation[3] ?? 1];
          if (node.scale) scale = [node.scale[0] ?? 1, node.scale[1] ?? 1, node.scale[2] ?? 1];
        }

        const id = "gltf_" + url + "_" + loadIndex + "_" + nodeIndex;

        // mesh/material
        let mesh = null;
        let material = null;

        if (node.mesh !== undefined) {
          const prims = meshHandles[node.mesh] || [];

          // use first primitive for the node (multi-primitive nodes would need multiple entities; keep simple)
          const prim = prims[0];

          if (prim) {
            mesh = prim.mesh;
            if (prim.materialIndex !== undefined && prim.materialIndex !== null) {
              material = materialHandles[prim.materialIndex] ?? null;
            }
          }
        }

        const entity = sceneTarget.createEntity({ id, position, rotation, scale, mesh, material, parent: parentId ?? null });

        nodeEntities.set(nodeIndex, id);
        created.entities.push(id);

        const record = { index: nodeIndex, name: node.name ?? null, extras: node.extras ?? null, entity: id, primitives: [] };

        if (node.mesh !== undefined) {
          (meshHandles[node.mesh] || []).forEach((prim, pi) => {
            record.primitives.push({ entity: pi === 0 ? id : id + "_prim" + pi, positions: prim.positions, indices: prim.indices });
          });
        }

        created.nodes.push(record);

        // extra primitives become child entities at identity local transform
        if (node.mesh !== undefined) {
          const prims = meshHandles[node.mesh] || [];
          for (let pi = 1; pi < prims.length; pi++) {
            const prim = prims[pi];
            const childId = id + "_prim" + pi;

            sceneTarget.createEntity({
              id: childId,
              position: [0, 0, 0],
              rotation: [0, 0, 0, 1],
              scale: [1, 1, 1],
              mesh: prim.mesh,
              material: (prim.materialIndex !== undefined && prim.materialIndex !== null) ? (materialHandles[prim.materialIndex] ?? null) : null,
              parent: id,
            });
            created.entities.push(childId);
          }
        }

        // children
        for (const c of (node.children || [])) {
          createNode(c, id);
        }

        return id;
      }
      for (const rn of rootNodes) createNode(rn, null);

      // skins: every primitive entity of a skinned node gets the joint list and inverse bind matrices
      for (const record of created.nodes) {
        const node = gltf.nodes[record.index];
        if (node.skin === undefined) continue;

        const gs = gltf.skins?.[node.skin];
        if (!gs) continue;

        const skin = {
          joints: (gs.joints ?? []).map((j) => nodeEntities.get(j) ?? createNode(j, null)),
          inverseBind: gs.inverseBindMatrices !== undefined ? new Float32Array(readAccessor(gltf, buffers, gs.inverseBindMatrices)) : null,
        };
        created.skins.push(skin);

        for (const prim of record.primitives) {
          const entity = sceneTarget.getEntity(prim.entity);
          if (entity) entity.skin = skin;
        }
      }

      // animations: one clip description per glTF animation
      (gltf.animations ?? []).forEach((ga, ai) => {
        const channels = [];

        let duration = 0;

        for (const ch of ga.channels ?? []) {
          const path = ch.target?.path;
          const target = nodeEntities.get(ch.target?.node);
          const sampler = ga.samplers?.[ch.sampler];
          if (!target || !sampler || !["translation", "rotation", "scale"].includes(path)) continue;

          const times = readAccessor(gltf, buffers, sampler.input);
          const values = normalizedFloats(readAccessor(gltf, buffers, sampler.output));
          const width = path === "rotation" ? 4 : 3;
          const cubic = sampler.interpolation === "CUBICSPLINE";
          const keyframes = Array.from(times, (time, k) => {
            const at = cubic ? (k * 3 + 1) * width : k * width;
            return { time, value: Array.from(values.subarray(at, at + width)) };
          });

          if (keyframes.length) duration = Math.max(duration, keyframes[keyframes.length - 1].time);

          channels.push({ target, path, keyframes, interpolation: sampler.interpolation === "STEP" ? "step" : "linear" });
        }

        created.animations.push({ name: ga.name ?? "animation_" + ai, duration, channels, loop: true });
      });

      if (loadOptions.animation && typeof loadOptions.animation.createClip === "function") {
        for (const desc of created.animations) created.clips.push(loadOptions.animation.createClip(desc));
      }
    }

    } catch (e) { cleanup(); throw e; }
    const handle = {
      url,
      nodes: created.nodes,
      skins: created.skins,
      animations: created.animations,
      clips: created.clips,
      entities: created.entities,
      meshes: created.meshes,
      materials: created.materials,
      textures: created.textures,
      dispose() {
        // remove entities
        if (sceneTarget) {
          for (const id of created.entities) {
            try { sceneTarget.removeEntity(id); } catch {}
          }
        }

        for (const m of created.meshes) { try { m.dispose(); } catch {} }
        for (const mat of created.materials) { try { mat.dispose(); } catch {} }
        for (const t of created.textures) { try { t.dispose(); } catch {} }

        // release assets textures
        if (assets) {
          for (const u of created.textureUrls) {
            try {
              if (typeof assets.releaseTexture === "function") assets.releaseTexture(u.url, { filter: u.filter, wrap: u.wrap });
              else if (typeof assets.release === "function") assets.release(`${u.url}|${u.filter ?? "linear"}|${u.wrap ?? "repeat"}`);
            } catch {}
          }
        }

        created.textureUrls.length = 0;
        created.nodes.length = 0;
        created.skins.length = 0;
        created.animations.length = 0;

        if (loadOptions.animation && typeof loadOptions.animation.removeClip === "function") {
          for (const clip of created.clips) loadOptions.animation.removeClip(clip);
        }

        created.clips.length = 0;
        created.entities.length = 0;
        created.meshes.length = 0;
        created.materials.length = 0;
        created.textures.length = 0;
      },
    };

    return handle;
  }

  // public entry: instantiate per call and track the handle until it is disposed -> Promise<model>
  async function loadPublic(url, loadOptions = {}) {
    loadOptions ??= {};

    if (gone) throw new Error("gltf loader is disposed");
    const handle = await load(url, loadOptions);
    const release = handle.dispose;

    // a load that lands after dispose releases what it made and reports the disposal
    if (gone) {
      release.call(handle);
      throw new Error("gltf loader is disposed");
    }

    live.add(handle);

    handle.dispose = () => {
      live.delete(handle);
      release.call(handle);
    };

    return handle;
  }

  // return load and live handle counts
  function stats() {
    return { loads, live: live.size };
  }

  // dispose every handle still alive
  function dispose() {
    gone = true;
    for (const handle of [...live]) handle.dispose();
  }

  const api = {
    load: loadPublic, // load a gltf or glb into handles and entities
    stats,            // load and live handle counts
    dispose,          // dispose every live handle
  };
  return finishApi(api, options.signal);

}

defineFactory(createGltf, {
  name:    "gltfldr",
  tier:    "service",
  summary: "gltf and glb loader into renderer handles and scene entities",
  options: {
    renderer: {
      kind: "capability",
      of: "render",
      doc: "creates meshes, materials, textures"
    },
    assets: {
      kind: "capability",
      of: "assets",
      doc: "shares and refcounts textures"
    },
    fetch: {
      kind: "hook",
      doc: "fetch implementation"
    },
    createImageBitmap: {
      kind: "hook",
      doc: "image decoder"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "load",
    "stats",
    "dispose"
  ],
  values: [
    "disposed"
  ]
});