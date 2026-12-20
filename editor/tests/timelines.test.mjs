// what the editor knows about timeline files: the default, the check, snapping, values, and the edits the tool makes

import test from "node:test";
import assert from "node:assert/strict";
import * as engine from "inercia";
import { TIMELINE, checkTimeline, snapTime, valueOf, textOf, addClip, addKey, endOf, ticksOf } from "../client/timelines.js";
import { renames } from "../client/rename.js";
import { suggestions } from "../client/behaviours.js";

test("a new timeline passes inercia's own check; a broken one is reported in its words", () => {
  assert.deepEqual(checkTimeline("timelines/a.json", TIMELINE, engine), []);
  const bad = checkTimeline("timelines/b.json", { kind: "clip", length: 0, tracks: [{ id: "x", target: "nodot", clips: [] }] }, engine);
  assert.equal(bad[0].level, "warning");
  assert.ok(bad.some((p) => /length/.test(p.text)) && bad.some((p) => /target/.test(p.text)));
});

test("times snap to a tenth unless free, and values read as json or bare text", () => {
  assert.equal(snapTime(1.234), 1.2);
  assert.equal(snapTime(1.2345, true), 1.235);
  assert.equal(snapTime(-3), 0);
  assert.deepEqual([valueOf("0.5"), valueOf("[1, 2, 3]"), valueOf("true"), valueOf("warm"), valueOf("")], [0.5, [1, 2, 3], true, "warm", 0]);
  for (const v of [0.5, [1, 2], true, "warm", "12", { a: 1 }]) assert.deepEqual(valueOf(textOf(v)), v);
});

test("a new clip holds what the track held before it; a new key what the key before it holds, so nothing plays differently", () => {
  const track = { id: "fog", target: "store.fog", clips: [{ at: 0, length: 1, keys: [{ t: 0, value: 0 }, { t: 1, value: 0.8 }] }] };
  const clip = addClip(track, 2.04, 10);
  assert.deepEqual(clip, { at: 2, length: 1, keys: [{ t: 0, value: 0.8 }] });
  assert.equal(addClip(track, 9.6, 10).length, 0.4, "a clip never runs past the view");

  const key = addKey(track.clips[0], 0.52);
  assert.deepEqual(key, { t: 0.5, value: 0 });
  assert.deepEqual(track.clips[0].keys.map((k) => k.t), [0, 0.5, 1]);
  assert.equal(endOf({ tracks: [track, { id: "e", cues: [{ at: 12, event: "x" }] }] }), 12);
  assert.deepEqual(ticksOf(4), [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4]);
});

test("renaming a timeline rewrites the timeline nodes that play it; suggestions list timelines, their cues and keys", () => {
  const files = new Map([
    ["behaviours/door.json", { kind: "behaviour", nodes: [{ id: "t", type: "timeline", values: { timeline: "dusk" } }], wires: [] }],
    ["timelines/dusk.json", { kind: "timeline", length: 1, needs: [{ key: "act", op: "==", to: 2 }],
      tracks: [{ id: "c", cues: [{ at: 0, event: "bell" }] }, { id: "f", target: "store.fog", clips: [] }] }],
  ]);
  const out = renames("timelines", "dusk", "night", files);
  assert.deepEqual(out.map((o) => o.path), ["behaviours/door.json"]);
  assert.equal(out[0].data.nodes[0].values.timeline, "night");

  const names = suggestions(files);
  assert.deepEqual(names.timeline, ["dusk"]);
  assert.ok(names.event.includes("bell"));
  assert.deepEqual(names["store key"], ["act", "fog"]);
});