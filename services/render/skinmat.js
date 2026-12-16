// skinmat is the joint-matrix math for skinned meshes; turns joint world transforms into the matrices a skinned draw uploads
// owns no state; pure matrix composition

// CONTRACT: skinMatrices(meshWorld, jointWorlds, inverseBind, out?) -> Float32Array(joints * 16)

// INVARIANTS
// joint i's matrix is inverse(meshWorld) * jointWorlds[i] * inverseBind[i], to draw with modelMatrix = meshWorld
// a missing inverse bind matrix is identity; a singular meshWorld falls back to identity
// out is reused when it is large enough, so a per-frame call allocates nothing

import { mat4Multiply, mat4Invert } from "../maths/matrix.js";

const INV = new Float32Array(16);
const TMP = new Float32Array(16);
const IBM = new Float32Array(16);
const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

// compose joint matrices for one skinned mesh
export function skinMatrices(meshWorld, jointWorlds, inverseBind = null, out = null) {
  const count = jointWorlds.length;
  const target = out && out.length >= count * 16 ? out : new Float32Array(count * 16);

  mat4Invert(meshWorld, INV);

  for (let i = 0; i < count; i += 1) {
    if (inverseBind
      && inverseBind.length >= (i + 1) * 16) IBM.set(ArrayBuffer.isView(inverseBind)
      ? inverseBind.subarray(i * 16, i * 16 + 16) : inverseBind.slice(i * 16, i * 16 + 16));
    else IBM.set(IDENTITY);

    mat4Multiply(jointWorlds[i] ?? IDENTITY, IBM, TMP);
    mat4Multiply(INV, TMP, TMP);
    target.set(TMP, i * 16);
  }

  return target;
}