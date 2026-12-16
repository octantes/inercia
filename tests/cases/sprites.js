// draws a text label, an atlas sprite, particles, and a post chain on the requested backend, reading back each

import { createRendererFor } from "../../services/render/startup.js";
import { createCamera } from "../../systems/camera.js";
import { createAtlas } from "../../services/render/atlas.js";
import { createSprites } from "../../services/render/sprites.js";
import { createText } from "../../services/render/labels.js";
import { createParticles } from "../../systems/prtcls.js";
import { createPost } from "../../services/render/postfx.js";

// fraction of pixels in a frame matching a predicate
function share(frame, predicate) {
  let hits = 0, total = 0;

  for (let i = 0; i < frame.pixels.length; i += 16) {
    total += 1;
    if (predicate(frame.pixels[i], frame.pixels[i + 1], frame.pixels[i + 2])) hits += 1;
  }

  return hits / total;
}

// the rgba at the frame centre
function centre(frame) {
  const o = (Math.floor(frame.height / 2) * frame.width + Math.floor(frame.width / 2)) * 4;
  return Array.from(frame.pixels.subarray(o, o + 4));
}

// run every stage on the requested backend
export default async function ({ canvas, params }) {
  const preferred = params.get("backend") ?? "webgl2";

  if (preferred === "webgpu") {
    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    if (!adapter) return { skipped: "no webgpu adapter" };
  }

  const { renderer, backend } = await createRendererFor({ canvas, preferred, strict: true, allowFallbackAdapter: true, timeout: 8000 });
  await renderer.ready;

  const camera = createCamera({ position: [0, 0, 5], aspect: canvas.width / canvas.height, near: 0.1, far: 50 });
  camera.lookAt([0, 0, 0]);
  camera.update();

  const out = { backend };

  const text = createText({ renderer, font: "bold 48px sans-serif" });
  text.label("INERCIA", { position: [0, 0, 0], height: 1, color: [1, 1, 1, 1] });
  renderer.render(text.drawItems(camera), camera, null);
  let frame = await renderer.readPixels();
  out.textWhite = share(frame, (r, g, b) => r > 200 && g > 200 && b > 200);
  out.textGlyphs = text.stats().glyphs;

  const atlas = createAtlas({ renderer, size: 64 });
  const red = new Uint8Array(8 * 8 * 4);

  for (let i = 0; i < red.length; i += 4) red.set([255, 0, 0, 255], i);

  atlas.add("red", { data: red, width: 8, height: 8 });

  const sprites = createSprites({ renderer, atlas, alphaMode: "mask" });
  sprites.add({ position: [0, 0, 0], size: 2, frame: "red" });
  renderer.render(sprites.drawItems(camera), camera, null);
  frame = await renderer.readPixels();
  out.spriteCentre = centre(frame);

  const particles = createParticles({ renderer, seed: 3 });
  const emitter = particles.createEmitter({ rate: 0, spread: 1.5, lifetime: 5, size: 0.3, color: [0, 1, 0, 1] });
  emitter.burst(200);
  particles.tick({ stepTime: 0.5 });
  renderer.render(particles.drawItems(camera), camera, null);
  frame = await renderer.readPixels();
  out.particleGreen = share(frame, (r, g, b) => g > 150 && r < 80);

  const post = createPost({ renderer, passes: [{ effect: "grayscale", params: [1, 0, 0, 0] }, "vignette"] });
  post.render(sprites.drawItems(camera), camera, null);
  frame = await renderer.readPixels();
  out.postCentre = centre(frame);
  return out;
}