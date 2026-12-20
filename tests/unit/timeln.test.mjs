import test from "node:test";
import assert from "node:assert/strict";
import { createTimelines } from "../../systems/timeln.js";
import { createEvents } from "../../services/state/events.js";
import { createStore } from "../../services/state/store.js";

// a timeline system over a real bus and store, ticked by hand in tenths of a second
function rig(extra = {}) {
  const events = createEvents();
  const store = createStore();
  const heard = [];
  const t = createTimelines({ events, store, ...extra });
  const tick = (n = 1) => { for (let i = 0; i < n; i++) t.tick({ stepTime: 0.1 }); };

  for (const type of ["timeline:start", "timeline:end", "timeline:refused", "door:open", "bell"]) events.on(type, (p) => heard.push([type, p]));

  return { t, events, store, heard, tick };
}

const dusk = {
  version: 1,
  kind: "timeline",
  length: 2,
  tracks: [
    { id: "fog", target: "store.fog", clips: [{ at: 0, length: 1, keys: [{ t: 0, value: 0 }, { t: 1, value: 1 }] }] },
    { id: "cues", cues: [{ at: 0.5, event: "door:open", payload: { door: "front" } }, { at: 2, event: "bell" }] },
  ],
};

test("a timeline eases its values in seconds and fires its cues once, in order, then ends", () => {
  const { t, store, heard, tick } = rig();

  assert.deepEqual(t.setTimeline("dusk", dusk), []);
  assert.equal(t.play("dusk"), true);
  assert.equal(store.get("fog"), 0);
  tick(5);
  assert.ok(Math.abs(store.get("fog") - 0.5) < 1e-9, "linear by default, half way at half a second");
  assert.deepEqual(heard.map(([type]) => type), ["timeline:start", "door:open"]);
  tick(15);
  assert.equal(store.get("fog"), 1, "past its clip a track holds the clip's last value");
  assert.deepEqual(heard.map(([type]) => type), ["timeline:start", "door:open", "bell", "timeline:end"]);
  assert.equal(t.playing("dusk"), null);
});

test("needs refuse a timeline until they hold; prepare meets them and plays", () => {
  const { t, store, heard } = rig();

  t.setTimeline("night", { ...dusk, needs: [{ key: "act", op: ">=", to: 2 }, { key: "door", op: "==", to: "open" }, { key: "lit", op: "!=", to: true }] });
  store.set("lit", true);
  assert.equal(t.ready("night"), false);
  assert.equal(t.play("night"), false);
  assert.equal(heard[0][0], "timeline:refused");
  assert.equal(heard[0][1].unmet.length, 3);
  assert.equal(t.prepare("night"), true);
  assert.deepEqual([store.get("act"), store.get("door"), store.get("lit")], [2, "open", false]);
  assert.equal(t.ready("night"), true);
});

test("seek writes the values at a time and fires nothing; play from starts part way", () => {
  const { t, store, heard, tick } = rig();

  t.setTimeline("dusk", dusk);
  t.seek("dusk", 0.25);
  assert.equal(store.get("fog"), 0.25);
  assert.deepEqual(heard, []);
  t.play("dusk", { from: 1 });
  tick(9);
  assert.deepEqual(heard.map(([type]) => type), ["timeline:start"], "no cue before from fires");
  tick(1);
  assert.deepEqual(heard.map(([type]) => type), ["timeline:start", "bell", "timeline:end"]);
});

test("eases shape the stretch to a key, arrays ease per component, other values step", () => {
  const sky = { set: () => {} };
  const lamp = { color: [0, 0, 0], label: "a", intensity: 0 };
  const { t, tick } = rig({ sources: { lamp, sky } });

  t.setTimeline("x", { length: 1, tracks: [
    { id: "c", target: "lamp.color", clips: [{ at: 0, length: 1, keys: [{ t: 0, value: [0, 0, 0] }, { t: 1, value: [1, 2, 4] }] }] },
    { id: "l", target: "lamp.label", clips: [{ at: 0, length: 1, keys: [{ t: 0, value: "a" }, { t: 0.5, value: "b" }] }] },
    { id: "i", target: "lamp.intensity", clips: [{ at: 0, length: 1, keys: [{ t: 0, value: 0 }, { t: 1, value: 1, ease: "in" }] }] },
  ] });
  t.play("x");
  tick(5);
  assert.deepEqual(lamp.color.map((v) => Math.round(v * 100) / 100), [0.5, 1, 2]);
  assert.equal(lamp.label, "b");
  assert.ok(Math.abs(lamp.intensity - 0.25) < 1e-9);
  assert.ok(t.sources().find((s) => s.name === "lamp").paths.includes("color"));
});

test("a loop wraps and fires the cues it passes; a source with set is asked", () => {
  const seen = [];
  const { t, heard, tick } = rig({ sources: { rig: { set: (path, v) => seen.push([path, v]) } } });

  t.setTimeline("spin", { length: 1, loop: true, tracks: [
    { id: "yaw", target: "rig.yaw", clips: [{ at: 0, length: 1, keys: [{ t: 0, value: 0 }, { t: 1, value: 360 }] }] },
    { id: "c", cues: [{ at: 0.95, event: "bell" }] },
  ] });
  t.play("spin");
  tick(25);
  assert.equal(heard.filter(([type]) => type === "bell").length, 2);
  assert.equal(heard.some(([type]) => type === "timeline:end"), false);
  assert.equal(seen.at(-1)[0], "yaw");
  assert.ok(t.playing("spin").time < 1);
});

test("bad data is reported and refused, a taken version stays, and a missing source reports once", () => {
  const { t, tick } = rig();
  const reports = [];
  t.onReport((r) => reports.push(r));

  assert.ok(t.setTimeline("bad", { length: -1, tracks: [{ id: "a" }] }).length >= 2);
  assert.deepEqual(t.timelines(), []);
  t.setTimeline("ok", { length: 1, tracks: [{ id: "a", target: "nowhere.x", clips: [{ at: 0, length: 1, keys: [{ t: 0, value: 1 }] }] }] });
  assert.ok(t.setTimeline("ok", { tracks: 3 }).length);
  assert.deepEqual(t.timelines(), ["ok"]);
  t.play("ok");
  tick(3);
  assert.deepEqual(reports.map((r) => r.code), ["timeline", "timeline", "target"]);
  assert.throws(() => t.play("missing"), TypeError);
});

test("snapshot and restore resume every playhead", () => {
  const a = rig(), b = rig();

  a.t.setTimeline("dusk", dusk);
  b.t.setTimeline("dusk", dusk);
  a.t.play("dusk");
  a.tick(3);
  b.t.restore(JSON.parse(JSON.stringify(a.t.snapshot())));
  a.tick(4);
  b.tick(4);
  assert.equal(b.store.get("fog"), a.store.get("fog"));
  assert.deepEqual(b.t.playing("dusk"), a.t.playing("dusk"));
});