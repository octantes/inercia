// behaviour boards in a real browser: a behaviour file is a card, opens as a board drawn from the file, and every edit on
// the board (a value, a move, a new node, a wire, a removal) lands in the file and in the running game, without a reload;
// a change on disk redraws the board

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "inercia/testing/driver.mjs";
import { startEditor } from "../../server/server.mjs";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixture-game");

// a game just big enough to run behaviours: the ones the level lists, the ones they use known, a monitor the probe
// finds, an enter event and a tick every 50 ms, and live behaviour files followed
const GAME = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>behaviours</title>
<script type="importmap">{ "imports": { "inercia": "/inercia/index.js" } }</script></head>
<body><script type="module">
import { createEvents, createStore, createBehaviours, createMonitor } from "inercia";
const read = (p) => fetch("./project/" + p, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null));
const level = await read("levels/main.json");
const graphs = {};
for (const id of level.behaviours) graphs[id] = await read("behaviours/" + id + ".json");
const library = { tally: await read("behaviours/tally.json") };
const events = createEvents(), store = createStore();
const behaviours = createBehaviours({ events, store, lighting: { getLight: () => ({}) }, graphs, library });
// a character's behaviours run as its copies
for (const id of (await read("characters/ana.json"))?.behaviours ?? []) {
  behaviours.setGraph(id, await read("behaviours/" + id + ".json"), { run: false });
  behaviours.attach(id, "ana");
}
const monitor = createMonitor();
monitor.add("behaviours", behaviours);
setInterval(() => { events.emit("trigger:enter", { name: "spawn" }); behaviours.tick({}); }, 50);
addEventListener("message", (e) => {
  const m = /^behaviours\\/([\\w-]+)\\.json$/.exec(e.data?.path ?? "");
  if (e.data?.editor === "live" && m) behaviours.setGraph(m[1], e.data.data, { run: behaviours.graphs().includes(m[1]) });
});
globalThis.game = { behaviours, store };
</script></body></html>`;

// wait for a node-side condition
async function until(fn, what, limit = 15000) {
  const start = Date.now();
  for (;;) {
    let v;
    try { v = await fn(); } catch {}
    if (v) return v;
    if (Date.now() - start > limit) throw new Error("timed out waiting for " + what);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("a behaviour file is a board: drawn from the file, every edit written back, a change on disk redrawn", { timeout: 120000 }, async () => {
  const game = fs.mkdtempSync(path.join(os.tmpdir(), "editor-behaviour-"));
  fs.cpSync(FIXTURE, game, { recursive: true });

  const file = path.join(game, "project", "behaviours", "room.json"), level = path.join(game, "project", "levels", "main.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    version: 1, kind: "behaviour",
    nodes: [
      { id: "enter", type: "on", values: { event: "trigger:enter" }, at: [40, 60] },
      { id: "lamp", type: "light", values: { light: "lamp" }, at: [300, 60] },
    ],
    wires: [{ from: ["enter", "out"], to: ["lamp", "off"] }],
  }, null, 2) + "\n");
  fs.mkdirSync(path.dirname(level), { recursive: true });
  fs.writeFileSync(path.join(game, "project", "levels", "main.lights.json"), JSON.stringify({ version: 1, lights: [{ id: "lamp" }, { id: "porch" }] }));
  fs.writeFileSync(level, JSON.stringify({ version: 1, rooms: [], behaviours: ["room"] }));
  fs.writeFileSync(path.join(game, "index.html"), GAME);
  fs.mkdirSync(path.join(game, "project", "characters"), { recursive: true });
  fs.writeFileSync(path.join(game, "project", "characters", "ana.json"), JSON.stringify({ version: 1, kind: "character", controller: {}, behaviours: ["bell"] }));
  fs.writeFileSync(path.join(game, "project", "behaviours", "bell.json"),
    JSON.stringify({ version: 1, kind: "behaviour", nodes: [{ id: "ring", type: "on", values: { event: "trigger:enter" }, at: [0, 0] }], wires: [] }));
  fs.writeFileSync(path.join(game, "project", "behaviours", "tally.json"), JSON.stringify({
    version: 1, kind: "behaviour",
    nodes: [
      { id: "i", type: "input", values: { name: "in" }, at: [0, 0] },
      { id: "c", type: "counter", values: { step: 1 }, at: [200, 0] },
      { id: "o", type: "output", values: { name: "out" }, at: [400, 0] },
    ],
    wires: [{ from: ["i", "out"], to: ["c", "add"] }, { from: ["c", "out"], to: ["o", "in"] }],
  }));

  const studio = await startEditor({ game });
  const browser = await launchBrowser();

  try {
    const page = await browser.newPage({ width: 1600, height: 1000 });
    const F = `document.getElementById('board-frame').contentDocument`;
    const B = `${F}?.querySelector('scv-inercia-behaviour')?.shadowRoot`;
    const PB = `${F}.querySelector('scv-patchbay')`;
    const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
    const node = (id) => `${PB}.querySelector('scv-logic[data-x-node="${id}"]')`;

    // an edit made by code running in the board's own frame, as the board's own edits are: a mutation made from the
    // test's page is never delivered to the frame's observers
    const edit = (code) => page.evaluate(`document.getElementById('board-frame').contentWindow.eval(${JSON.stringify(
      "(() => { const PB = document.querySelector('scv-patchbay'); const node = (id) => PB.querySelector('scv-logic[data-x-node=\"' + id + '\"]'); "
      + code + "; return 1; })()")})`);

    // its board, naming what runs it
    await page.goto(studio.url + "/#board/instance/behaviours/room");
    await page.waitFor(`${B}?.querySelector('[data-x-users]')?.textContent === 'run by level main'
      && ${F}.querySelectorAll('scv-patchbay > scv-logic').length === 2`, { timeout: 20000 });
    assert.equal(await page.evaluate(`${node("enter")}.getAttribute('value')`), "trigger:enter");
    assert.match(await page.evaluate(`${node("lamp")}.getAttribute('data-scv-receives')`), /@off$/, "the wire lands on its port");

    // the game beside the board, catching what it is told
    const P = `${F}.querySelector('scv-inercia-play').shadowRoot`;
    await page.evaluate(`${P}.querySelector('[data-x-toggle]').click()`);
    await page.waitFor(`/[?]editor/.test(${P}.querySelector('iframe')?.contentWindow?.location.href)
      && ${P}.querySelector('iframe').contentDocument.readyState === 'complete' && /running/.test(${P}.querySelector('[data-x-note]').textContent)`);

    const loads = await page.evaluate(`${P}.querySelector('[data-x-note]').textContent`);

    await page.evaluate(`(() => {
      const w = ${P}.querySelector('iframe').contentWindow;
      w.__live = [];
      w.addEventListener('message', (e) => { if (e.data?.editor === 'live') w.__live.push(e.data); });
      return 1;
    })()`);

    // the game's trace reaches the board: the nodes that fire glow
    await page.waitFor(`${node("enter")}.hasAttribute('data-x-fired') && ${node("lamp")}.hasAttribute('data-x-fired')`);

    // the project's other behaviours are use nodes, their ports their input and output nodes
    assert.deepEqual(await page.evaluate(`(() => {
      const t = ${PB}.nodeType('bh-use--tally');
      return { i: t.inputs.map((p) => p.name), o: t.outputs.map((p) => p.name) };
    })()`), { i: ["in"], o: ["out"] });
    assert.equal(await page.evaluate(`!!${PB}.nodeType('bh-use--room')`), false, "never itself");

    // a value typed, a node moved: the file follows
    await edit(`node('lamp').setAttribute('value', 'hall')`);
    await until(() => read().nodes[1].values.light === "hall", "the new light in the file");
    await edit(`node('enter').style.left = '120px'`);
    await until(() => read().nodes[0].at[0] === 120, "the move in the file");

    // the inspector: the selected node's values as fields, the project's lights offered, its ports explained
    const I = `${F}.querySelector('scv-inercia-inspect').shadowRoot`;

    await edit(`node('lamp').states.add('selected')`);
    await page.waitFor(`${I}.querySelector('[data-x-what]')?.textContent === 'lamp · light' && !!${I}.querySelector('datalist option[value="porch"]')`);
    assert.deepEqual(JSON.parse(await page.evaluate(`JSON.stringify([...${I}.querySelectorAll('li[data-x-port]')].map((l) => l.dataset.xSide + ' '
      + l.dataset.xPort))`)), ["in on", "in off", "in toggle", "in intensity"]);
    assert.match(await page.evaluate(`${I}.querySelector('li[data-x-port="intensity"] small').textContent`), /intensity/);
    await page.evaluate(`(() => { const i = ${I}.querySelector('[data-x-key="light"]'); i.value = 'porch'; i.dispatchEvent(new Event('change')); return 1; })()`);
    await until(() => read().nodes[1].values.light === "porch", "the picked light in the file");
    await edit(`node('lamp').states.delete('selected'); node('enter').states.add('selected')`);
    await page.waitFor(`${I}.querySelector('[data-x-what]')?.textContent === 'enter · on' && !!${I}.querySelector('datalist option[value="trigger:exit"]')`);
    await edit(`node('enter').states.delete('selected')`);

    // a new node gets an id, then a wire to it from the trigger
    await edit(`PB.wire(node('enter'), PB.spawn('bh-counter', 300, 220))`);
    await until(() => read().nodes.some((n) => n.id === "counter-1" && n.type === "counter"), "the new node in the file");
    await until(() => read().wires.some((w) => w.from[0] === "enter" && w.to[0] === "counter-1" && w.to[1] === "add"), "the new wire, on the counter's first input");
    assert.equal(await page.evaluate(`!!${node("counter-1")}`), true, "the new id is written on the node");
    assert.deepEqual(read().wires.filter((w) => w.from[0] === "enter").length, 2, "one output, fanned out, two wires");

    // a use node placed and wired: it lands in the file, runs in the game, and glows when what is inside it fires
    await edit(`const u = PB.spawn('bh-use--tally', 300, 400); PB.wire(node('enter'), u); PB.wire(u, PB.spawn('bh-set', 520, 400))`);
    await page.waitFor(`/set-1.*needs/.test(${B}.querySelector('[data-x-problems]').textContent)`);
    await edit(`node('set-1').setAttribute('value', 'tally')`);
    await until(() => read().nodes.some((n) => n.id === "tally-1" && n.type === "use" && n.values.graph === "tally"), "the use node in the file");
    await until(() => read().wires.some((w) => w.from[0] === "enter" && w.to.join() === "tally-1,in") && read().wires.some((w) => w.from.join() === "tally-1,out"),
      "its wires on its ports");
    await page.waitFor(`${P}.querySelector('iframe').contentWindow.game.store.get('tally') > 3`);
    await page.waitFor(`${node("tally-1")}.hasAttribute('data-x-fired')`);

    // text that does not read blocks the save and says why; fixing it saves again
    await edit(`node('counter-1').setAttribute('value', 'lots')`);
    await page.waitFor(`/counter-1.*lots/.test(${B}.querySelector('[data-x-problems]').textContent)`);
    assert.equal(read().nodes.find((n) => n.id === "counter-1").values.step, 1, "the file keeps the last good graph");
    await edit(`node('counter-1').setAttribute('value', '2 from 10')`);
    await until(() => JSON.stringify(read().nodes.find((n) => n.id === "counter-1").values) === '{"step":2,"start":10}', "the fixed counter");
    await page.waitFor(`${B}.querySelector('[data-x-problems]').children.length === 0`);

    // the running game was told each saved graph, and never reloaded
    await page.waitFor(`${P}.querySelector('iframe').contentWindow.__live.some((m) => m.path === 'behaviours/room.json'
      && m.data.nodes.some((n) => n.id === 'counter-1' && n.values.start === 10))`);
    assert.equal(await page.evaluate(`${P}.querySelector('[data-x-note]').textContent`), loads, "a behaviour edit swaps the graph live, no reload");

    // a node removed takes its wires with it
    await edit(`node('lamp').remove()`);
    await until(() => !read().nodes.some((n) => n.id === "lamp") && !read().wires.some((w) => w.to[0] === "lamp"), "the lamp gone with its wire");

    // double-clicking a use node opens the behaviour it runs
    await edit(`node('tally-1').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
    await page.waitFor(`location.hash === '#board/instance/behaviours/tally'`);
    await page.waitFor(`${F}?.querySelector('scv-inercia-behaviour')?.dataset.xName === 'tally' && ${F}.querySelectorAll('scv-patchbay > scv-logic').length === 3`,
      { timeout: 20000 });
    await page.evaluate(`history.back()`);
    await page.waitFor(`${F}?.querySelector('scv-inercia-behaviour')?.dataset.xName === 'room' && !!${node("tally-1")}`, { timeout: 20000 });

    // someone else changes the file: the board redraws (once this page's event stream is up)
    await page.waitFor(`document.getElementById('board-frame').contentWindow.editor?.session.status().online === true`);
    const outside = read();
    outside.nodes.push({ id: "later", type: "wait", values: { ticks: 30 }, at: [500, 300] });
    fs.writeFileSync(file, JSON.stringify(outside, null, 2) + "\n");
    await page.waitFor(`!!${node("later")} && ${node("later")}.getAttribute('value') === '30'`, { timeout: 15000 });

    // the menu offers behaviour nodes only
    const kept = await page.evaluate(`(() => {
      const items = [{ id: 'node:bh-on' }, { id: 'node:clock' }, { id: 'comp:scv-inercia-lights' }, { id: 'mode' }, { id: 'save:quine' }];
      ${PB}.dispatchEvent(new CustomEvent('scv-menu', { detail: { items } }));
      return items.map((i) => i.id).join(' ');
    })()`);
    assert.equal(kept, "node:bh-on mode save:quine");

    // renaming from the board's title: the file moves, the level and every behaviour using it follow, the board reopens
    const renameFrom = async (from, to) => {
      await page.evaluate(`location.hash = '#board/instance/behaviours/${from}'`);
      await page.waitFor(`(() => {
        if (${F}?.querySelector('scv-inercia-behaviour')?.dataset.xName !== '${from}') return false;
        const t = ${B}?.querySelector('[data-x-title]');
        if (!t) return false;
        t.click();
        const i = t.querySelector('input');
        i.value = '${to}';
        i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
        return true;
      })()`, { timeout: 20000 });
      await page.waitFor(`location.hash === '#board/instance/behaviours/${to}' && ${F}?.querySelector('scv-inercia-behaviour')?.dataset.xName === '${to}'`,
        { timeout: 20000 });
    };
    await renameFrom("tally", "counting");
    assert.equal(read().nodes.find((n) => n.id === "tally-1").values.graph, "counting", "the use node names the new name");
    assert.ok(!fs.existsSync(path.join(game, "project", "behaviours", "tally.json")));
    await renameFrom("room", "lobby");
    assert.deepEqual(JSON.parse(fs.readFileSync(level, "utf8")).behaviours, ["lobby"], "the level runs it by its new name");
    await page.waitFor(`${B}?.querySelector('[data-x-users]')?.textContent === 'run by level main'`);

    // a behaviour a character runs glows on its board through its copy, "bell@ana"
    await page.evaluate(`location.hash = '#board/instance/behaviours/bell'`);
    await page.waitFor(`${F}?.querySelector('scv-inercia-behaviour')?.dataset.xName === 'bell'
      && !!${F}.querySelector('scv-inercia-play')?.shadowRoot?.querySelector('[data-x-toggle]')`, { timeout: 20000 });
    await page.waitFor(`${B}?.querySelector('[data-x-users]')?.textContent === 'run by ana'`);
    await page.evaluate(`${P}.querySelector('[data-x-toggle]').click()`);
    await page.waitFor(`${F}.querySelector('scv-patchbay > scv-logic[data-x-node="ring"]')?.hasAttribute('data-x-fired')`, { timeout: 20000 });
  } finally {
    await browser.close();
    await studio.close();
    fs.rmSync(game, { recursive: true, force: true });
  }
});