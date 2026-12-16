// shared helpers for browser cases: a unit cube and a camera aimed at a point

import { createCamera } from "../../systems/camera.js";

// positions, normals and indices of an axis-aligned cube of half-size s
export function cubeData(s = 1) {
  const p = [], n = [], idx = [];
  const faces = [
    [[0, 0, 1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]],
    [[0, 0, -1], [1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]],
    [[0, 1, 0], [-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]],
    [[0, -1, 0], [-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]],
    [[1, 0, 0], [1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]],
    [[-1, 0, 0], [-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]],
  ];

  for (const [normal, ...corners] of faces) {
    const base = p.length / 3;
    for (const c of corners) { p.push(c[0] * s, c[1] * s, c[2] * s); n.push(...normal); }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  return { positions: new Float32Array(p), normals: new Float32Array(n), indices: new Uint16Array(idx) };
}

// a camera at `from` looking at `to`, sized to the canvas
export function aimedCamera(canvas, from = [0, 0, 5], to = [0, 0, 0], fov = 60) {
  const aspect = (canvas.clientWidth || 1280) / (canvas.clientHeight || 720);
  const camera = createCamera({ position: from, fov, aspect, near: 0.1, far: 100 });
  camera.lookAt(to);
  camera.update();
  return camera;
}

// wait for n animation frames so the compositor presents what was drawn
export function frames(n = 2) {
  return new Promise((resolve) => {
    const step = (left) => (left <= 0 ? resolve() : requestAnimationFrame(() => step(left - 1)));
    step(n);
  });
}

// fraction of a frame's central quarter that is strongly red, plus the centre pixel
export function sample(frame) {
  if (!frame) return null;

  const { width, height, pixels } = frame;

  let red = 0, total = 0;

  for (let y = Math.floor(height * 0.375); y < height * 0.625; y += 4) {
    for (let x = Math.floor(width * 0.375); x < width * 0.625; x += 4) {
      const o = (y * width + x) * 4;
      total += 1;
      if (pixels[o] > 200 && pixels[o + 1] < 40 && pixels[o + 2] < 40) red += 1;
    }
  }

  const c = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;

  return { red: total ? red / total : 0, pixel: Array.from(pixels.subarray(c, c + 4)), width, height };
}