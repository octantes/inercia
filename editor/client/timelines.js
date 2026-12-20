// timelines is what the editor knows about timeline files, the data inercia's timeln system plays
// owns checking a timeline file, its default, snapping times, reading typed values and the edits the timeline tool makes

// CONTRACT: checkTimeline(path, data, engine) -> [{ level, from, text }]; TIMELINE -> a new timeline's data;
//   snapTime(t, free?) -> seconds; valueOf(text) -> value; textOf(value) -> string; addClip(track, at, view) -> clip;
//   addKey(clip, t) -> key; endOf(data) -> seconds; ticksOf(view) -> [seconds]; EASES -> [ease]

// INVARIANTS
// a file is project/timelines/<id>.json: { version, kind: "timeline", length, loop, needs, tracks }, judged by timeln
// times are seconds, snapped to a tenth unless free; a clip never starts before 0
// a new clip lasts a second, or what is left of the view, and holds the value its track held before it
// a new key takes the value of the key before it, else the one after, so adding a key never changes what plays
// a value reads as json when it parses, else as the bare text
// nothing here writes; the tool writes the file whole

export const EASES = ["linear", "step", "in", "out", "inout"];

export const TIMELINE = Object.freeze({ version: 1, kind: "timeline", length: 4, loop: false, needs: [], tracks: [] });

// the problems of a timeline file, by inercia's own check -> [{ level, from, text }]
export function checkTimeline(path, data, engine) {
  const out = [];
  if (data?.kind !== "timeline") out.push({ level: "warning", from: path, text: 'kind is not "timeline"' });

  const t = engine.createTimelines();
  for (const p of t.check(data)) out.push({ level: "error", from: path, text: p.message });
  t.dispose();

  return out;
}

// a time in seconds, on the tenth unless free, never below 0 -> seconds
export function snapTime(t, free = false) {
  const s = Math.max(0, t);
  return free ? Math.round(s * 1000) / 1000 : Math.round(s * 10) / 10;
}

// a typed value from a field's text: json when it reads, else the text -> value
export function valueOf(text) {
  const s = String(text ?? "").trim();
  if (s === "") return 0;

  try { return JSON.parse(s); } catch { return s; }
}

// a value as a field's text -> string
export function textOf(value) {
  return typeof value === "string" && !/^(-?\d|true$|false$|null$|\[|\{|")/.test(value) ? value : JSON.stringify(value);
}

// the last value a track holds before a time, or 0 -> value
function heldBefore(track, at) {
  let best = null;

  for (const clip of track.clips ?? []) {
    if (clip.at + clip.length <= at && (!best || clip.at + clip.length > best.at + best.length)) best = clip;
  }

  const keys = best?.keys ?? track.clips?.[0]?.keys ?? [];
  return keys.length ? structuredClone(keys[keys.length - 1].value) : 0;
}

// a new clip on a value track at a time, added to it -> clip
export function addClip(track, at, view) {
  const start = snapTime(at);
  const clip = { at: start, length: Math.max(0.1, Math.min(1, snapTime(view - start))), keys: [{ t: 0, value: heldBefore(track, start) }] };
  track.clips = [...(track.clips ?? []), clip];

  return clip;
}

// a new key in a clip at a local time, in order -> key
export function addKey(clip, t) {
  const time = Math.min(clip.length, snapTime(t));
  const before = clip.keys.filter((k) => k.t <= time).at(-1), after = clip.keys.find((k) => k.t > time);
  const key = { t: time, value: structuredClone((before ?? after)?.value ?? 0) };
  clip.keys = [...clip.keys, key].sort((a, b) => a.t - b.t);

  return key;
}

// where the last clip or cue of a timeline ends -> seconds
export function endOf(data) {
  return Math.max(0, ...(data?.tracks ?? []).flatMap((tr) => [...(tr.clips ?? []).map((c) => c.at + c.length), ...(tr.cues ?? []).map((c) => c.at)]));
}

// the ruler's labelled seconds for a view: about eight of them, on a round step -> [seconds]
export function ticksOf(view) {
  const step = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60].find((s) => view / s <= 10) ?? 120;
  const out = [];
  for (let t = 0; t <= view + 1e-9; t += step) out.push(Math.round(t * 100) / 100);

  return out;
}