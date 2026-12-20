// errors is the logic of the errors component: one list of what is wrong, whoever found it
// owns gathering game reports, project checks and studio conflicts, deduplicating and showing them

// CONTRACT: mount({ root, host, emit, signal }) -> void;
//   checkProject(files, read, validateRooms, engine?) -> Promise<[{ level, from, text }]>

// INVARIANTS
// three sources: "game" (the probe in any play frame), "project" (checks over the files), "studio" (refused writes)
// a game report from another origin is ignored
// a game's "boot" starts a new run and drops the previous run's reports
// identical reports fold into one line with a count
// the engine's diagnostics are listed by source, like console errors; its metrics show as one health line
// project checks rerun on every project change
// every .json must parse, level rooms pass validateRooms, placed things have unique ids and finite positions
// every instance file resolves its extends chain and fits its factory's manifest
// every behaviour file passes inercia's behavr check, and every timeline file its timeln check
// the component emits the number of errors, warnings left out, whenever it changes

import { KINDS, resolve, checkInstance } from "editor/kinds.js";
import { checkBehaviour } from "editor/behaviours.js";
import { checkTimeline } from "editor/timelines.js";
import { session } from "editor/session.js";

// the problems in a project's files -> Promise<[{ level, from, text }]>
export async function checkProject(files, read, validateRooms, engine) {
  const out = [];

  for (const kind of engine ? KINDS : []) {
    const manifest = engine[kind.factory]?.manifest;
    for (const f of files.filter((f) => f.path.startsWith(kind.id + "/") && f.path.endsWith(".json"))) {
      const name = f.path.slice(kind.id.length + 1, -5);

      let own;
      try { own = JSON.parse(await read(f.path)); } catch { continue; } // not json is reported below
      out.push(...checkInstance(kind, f.path, own, manifest, (other, n) => files.some((g) => g.path === `${other}/${n}.json`)));
      for (const text of (await resolve(kind, name, read)).problems) out.push({ level: "error", from: "project", text });
    }
  }

  const lights = new Set();
  const behaviours = [];
  const timelines = [];

  for (const f of files.filter((f) => f.path.endsWith(".json"))) {
    let json;

    try { json = JSON.parse(await read(f.path)); } catch (e) { out.push({ level: "error", from: "project", text: `${f.path}: not json (${e.message})` }); continue; }

    if (Array.isArray(json?.rooms) && validateRooms) {
      for (const err of validateRooms(json.rooms).errors) out.push({ level: "error", from: "project", text: `${f.path}: ${err}` });
    }

    if (f.path.startsWith("behaviours/")) behaviours.push([f.path, json]);
    if (/^timelines\/[\w-]+\.json$/.test(f.path)) timelines.push([f.path, json]);
    if (Array.isArray(json?.lights)) for (const l of json.lights) if (typeof l?.id === "string") lights.add(l.id);

    for (const key of ["lights", "cameras", "props", "triggers"]) {
      if (!Array.isArray(json?.[key])) continue;

      const seen = new Set();

      json[key].forEach((e, i) => {
        if (!e?.id) out.push({ level: "warning", from: "project", text: `${f.path}: ${key}[${i}] has no id` });
        else if (seen.has(e.id)) out.push({ level: "error", from: "project", text: `${f.path}: ${key} id "${e.id}" is used twice` });
        seen.add(e?.id);
        if (!Array.isArray(e?.position) || e.position.length !== 3
          || !e.position.every(Number.isFinite)) out.push({ level: "error", from: "project",
          text: `${f.path}: ${e?.id ?? key + "[" + i + "]"} has no usable position` });
      });
    }
  }

  const library = new Map(behaviours.map(([path, json]) => [path.slice(11, -5), json]));

  const names = new Set(timelines.map(([path]) => path.slice(10, -5)));

  for (const [path, json] of engine ? behaviours : []) out.push(...checkBehaviour(path, json, engine, { lights, behaviours: library, timelines: names }));
  for (const [path, json] of engine?.createTimelines ? timelines : []) out.push(...checkTimeline(path, json, engine));

  return out;
}

// wire the component's shadow
export function mount({ root, host, emit, signal }) {
  const list = root.querySelector("[data-x-list]"), count = root.querySelector("[data-x-count]");

  let game = [], project = [], studio = [], last = -1, checking = 0, validateRooms = null, engine = null, metrics = null;

  // one line of the running game's health from its monitor: frame times, overruns, errors by source
  const paintMetrics = () => {
    const line = root.querySelector("[data-x-health]");
    if (!line) return;
    const k = metrics?.kernel;
    line.hidden = !k;
    if (!k) return;

    // one phase's average, in ms
    const ms = (p) => (k.phases?.[p]?.averageMs ?? 0).toFixed(2);
    line.textContent = `update ${ms("update")} ms · render ${ms("render")} ms · overruns ${k.overruns ?? 0} · system errors ${k.errors
      ?? 0} · ${Object.keys(metrics).length} sources`;
  };

  // fold identical reports into one with a count
  const fold = (reports) => {
    const byKey = new Map();
    for (const r of reports) { const k = r.level + r.from + r.text; const had = byKey.get(k); if (had) had.n++; else byKey.set(k, { ...r, n: 1 }); }
    return [...byKey.values()];
  };

  // draw the list
  const paint = () => {
    const all = fold([...studio, ...project, ...game]).sort((a, b) => (a.level === b.level ? 0 : a.level === "error" ? -1 : 1));
    const errors = all.filter((r) => r.level === "error").length, warnings = all.length - errors;
    count.textContent = all.length ? `${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"}` : "all clear";
    list.replaceChildren(...(all.length ? all.map((r) => {
      const li = document.createElement("li");
      li.className = r.level;
      li.append(Object.assign(document.createElement("span"), { className: "from", textContent: r.from }),
        Object.assign(document.createElement("span"), { className: "text", textContent: r.text, title: r.source ?? "" }),
        Object.assign(document.createElement("span"), { className: "n", textContent: r.n > 1 ? "×" + r.n : "" }));
      return li;
    }) : [Object.assign(document.createElement("li"), { className: "none", textContent: "nothing wrong that the editor can see" })]));

    if (errors !== last) { last = errors; emit(errors); }
  };

  // rerun the project checks, at most every 300 ms
  const recheck = () => {
    clearTimeout(checking);
    checking = setTimeout(async () => {
      try {
        const { files } = await session.files();
        project = await checkProject(files, (p) => session.file(p).text(), validateRooms, engine);
      } catch (e) {
        project = [{ level: "warning", from: "studio", text: "project checks failed: " + e.message }];
      }
      paint();
    }, 300);
  };

  addEventListener("message", (e) => {
    const m = e.data;
    if (!m || m.editorProbe !== 1 || e.origin !== new URL(document.baseURI).origin) return;
    if (m.kind === "metrics") { metrics = m.data; return paintMetrics(); }
    if (m.kind === "trace") return;
    if (m.kind === "boot") { game = []; metrics = null; paintMetrics(); }
    else game.push({ level: m.level, from: m.kind === "diagnostic" ? m.record?.source ?? "engine" : "game", text: m.kind === "diagnostic" ? m.record.code + ": "
      + m.record.message : m.text, source: m.source });

    paint();
  }, { signal });
  root.querySelector("[data-x-clear]").addEventListener("click", () => { game = []; paint(); }, { signal });

  const offs = [
    session.on("change", recheck),
    session.on("hello", recheck),
    session.onStatus((s) => {
      studio = s.conflicts.map((c) => ({ level: "error", from: "studio", text: c.error ? `${c.path}: refused (${c.error})`
        : `${c.path}: changed elsewhere, your copy is in ${c.savedAs}` }));
      paint();
    }),
  ];
  signal.addEventListener("abort", () => { offs.forEach((off) => off()); clearTimeout(checking); });

  import("inercia").then((m) => { validateRooms = m.validateRooms; engine = m; recheck(); }, () => recheck());

  paint();
}