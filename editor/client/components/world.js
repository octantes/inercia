// world is the logic of the world component: the light every level shares, kept in world.json
// owns the world defaults, the form binding and the sun direction from azimuth and elevation

// CONTRACT: mount({ root, host, emit, signal }) -> void; worldOf(json) -> world; sunDirection(sun) -> [x, y, z];
//   WORLD -> the default world

// INVARIANTS
// world.json is { version: 1, sun, ambient: { intensity, color }, background }
// sun is { azimuth, elevation, intensity, color, shadows }
// azimuth is in degrees from -z (north on the plan) toward +x; elevation is degrees above the horizon
// a slider shows its value while dragged and writes the file once, when released
// a change from anywhere else refills the form

import { session } from "editor/session.js";

export const WORLD = {
  version: 1,
  sun: { azimuth: 210, elevation: 55, intensity: 0.9, color: "#fff2d9", shadows: true },
  ambient: { intensity: 0.6, color: "#8c91a6" },
  background: "#100f0f",
};

// a world from parsed json, filling what is missing -> world
export function worldOf(json) {
  const w = json && typeof json === "object" ? json : {};
  return { ...WORLD, ...w, sun: { ...WORLD.sun, ...w.sun }, ambient: { ...WORLD.ambient, ...w.ambient } };
}

// the direction sunlight travels, from where the sun stands -> [x, y, z]
export function sunDirection({ azimuth, elevation }) {
  const a = (azimuth * Math.PI) / 180, e = (elevation * Math.PI) / 180;
  return [-Math.sin(a) * Math.cos(e), -Math.sin(e), Math.cos(a) * Math.cos(e)];
}

// read a dotted path
const getAt = (o, path) => path.split(".").reduce((v, k) => v?.[k], o);

// write a dotted path in place
const setAt = (o, path, value) => { const keys = path.split("."), last = keys.pop(); keys.reduce((v, k) => v[k], o)[last] = value; };

// wire the component's shadow
export function mount({ root, host, emit, signal }) {
  const file = session.file("world.json");
  const inputs = [...root.querySelectorAll("[data-x-k]")];

  let world = worldOf(null), written = null;

  // put the world into the form
  const fill = () => {
    for (const input of inputs) {
      const v = getAt(world, input.dataset.xK);
      if (input.type === "checkbox") input.checked = !!v; else input.value = v;
      const out = input.parentElement.querySelector("output");
      if (out) out.textContent = String(v);
    }
  };

  // write the form's world
  const save = () => {
    written = JSON.stringify(world, null, 2) + "\n";
    file.write(world);
    emit(world);
  };

  for (const input of inputs) {
    const k = input.dataset.xK;

    input.addEventListener("keydown", (e) => e.stopPropagation(), { signal });
    input.addEventListener("pointerdown", (e) => e.stopPropagation(), { signal });
    input.addEventListener("input", () => {
      const out = input.parentElement.querySelector("output");
      if (out) out.textContent = input.value;
    }, { signal });
    input.addEventListener("change", () => {
      setAt(world, k, input.type === "checkbox" ? input.checked : input.type === "range" ? Number(input.value) : input.value);
      save();
    }, { signal });
  }

  const off = file.subscribe((text) => {
    if (text === written) return;
    try { world = worldOf(text == null ? null : JSON.parse(text)); } catch { root.querySelector("[data-x-note]").textContent = "world.json is not json"; return; }
    fill();
  });
  signal.addEventListener("abort", off);
  fill();
}